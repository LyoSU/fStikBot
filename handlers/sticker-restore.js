const Markup = require('telegraf/markup')
const {
  addSticker
} = require('../utils')
const { humanizeTelegramError, matchTelegramErrorReason } = require('../utils/telegram-error')
const { safeEditMessage } = require('../utils/safe-edit')
const coedit = require('../utils/coedit')
const publicPackLimit = require('../utils/public-pack-limit')
const inflight = require('../utils/inflight-adds')
const { withRateWait } = require('../utils/rate-wait')
const escapeHTML = require('../utils/html-escape')
const packLink = require('../utils/pack-link')
const stripBotSuffix = require('../utils/strip-bot-suffix')
const { takenDown, TAKEN_DOWN } = require('../utils/takedowns')
const { logError, contextOf } = require('../utils/error-line')

// A restore that ends in the generic text: the alert carries no #err_ ref,
// so the cause has to be in the log (prod 2026-12-11: a failed restore left
// nothing to find).
const logRefusal = (ctx, sticker, reason, error) => logError(error || new Error(reason), {
  where: 'sticker-restore',
  context: contextOf(ctx),
  fields: { reason, pack: sticker.stickerSet?.name, fileUniqueId: sticker.fileUniqueId }
})

// A callback alert shows text as is: no HTML.
const plain = (text) => text.replace(/<[^>]+>/g, '').trim()

// Prod 2026-11-17: 2076 of 2712 duplicate stickers in a day came through this
// button. The callback is answered only once the add is done (seconds), so the
// spinner looked stuck and people tapped again — three copies of one video in
// one second — and the message kept a "Copy" button after every restore.
// One add per (pack, file) at a time now — the same claim a sent file takes
// (handlers/sticker.js), held through a conversion; a restore that would
// re-add a file already live in the pack is refused; a restored sticker
// offers no "Copy".
module.exports = async (ctx) => {
  // "#<row id>" from the delete message names the row it deleted. A bare
  // file_unique_id is "Copy" (and older delete messages): the live row first.
  const rowId = /^#([0-9a-f]{24})$/.exec(ctx.match[2])?.[1]
  const sticker = await ctx.db.Sticker.findOne(
    rowId ? { _id: rowId } : { fileUniqueId: ctx.match[2] }
  ).sort({ deleted: 1 }).populate('stickerSet', '_id name title inline animated video packType emojiSuffix frameType boost owner placeholderFileUniqueId passcode')

  if (!sticker || !sticker.stickerSet) {
    return ctx.answerCbQuery(ctx.i18n.t('callback.sticker.error.not_found'))
  }

  // One button, two actions: on a deleted sticker it undoes the delete, so it
  // takes the delete right; on a live one it is "copy", another add.
  const action = sticker.deleted ? 'delete' : 'add'
  if (!await coedit.allowed(ctx, sticker.stickerSet, action)) {
    return ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.not_owner'))
  }

  if (publicPackLimit.isPublic(sticker.stickerSet) && !publicPackLimit.take(ctx.from.id)) {
    return ctx.answerCbQuery(ctx.i18n.t('ratelimit'))
  }

  const sourceUid = sticker.getOriginalFileUniqueId() || sticker.fileUniqueId
  const claimKey = inflight.claim(sticker.stickerSet._id, sourceUid)
  if (claimKey === false) {
    return ctx.answerCbQuery(ctx.i18n.t('callback.sticker.answerCbQuery.in_progress')).catch(() => {})
  }
  const claim = { key: claimKey, handedOver: false }
  try {
    return await restoreClaimed(ctx, sticker, sourceUid, claim)
  } finally {
    // A queued conversion owns the claim from here (utils/convert-results.js).
    if (!claim.handedOver) inflight.release(claimKey)
  }
}

const restoreClaimed = async (ctx, sticker, sourceUid, claim) => {
  const wasDeleted = sticker.deleted
  let newFileUniqueId

  // A tap is answered once. After a wait announced in that answer, the outcome
  // comes as a reply to the message.
  let waited = false
  const answer = (text, alert) => {
    if (!waited) return ctx.answerCbQuery(text, alert)
    return ctx.reply(text, {
      reply_to_message_id: ctx.callbackQuery.message?.message_id,
      allow_sending_without_reply: true
    }).catch(() => {})
  }

  // Undoing a delete must not add a second copy: the user may have sent the
  // same file again since. ("Copy" on a live sticker is an explicit second copy.)
  if (wasDeleted) {
    if (await ctx.db.Sticker.findLiveBySource(sticker.stickerSet._id, sourceUid, { except: sticker._id })) {
      return ctx.answerCbQuery(plain(ctx.i18n.t('sticker.add.error.have_already')))
    }
  }

  if (sticker.stickerSet.inline === true) {
    if ((await takenDown([sticker.getFileId()])).size) {
      return ctx.answerCbQuery(plain(ctx.i18n.t(TAKEN_DOWN.error.i18nKey)), true)
    }
    // Inline stickers - just mark as not deleted
    sticker.deleted = false
    sticker.deletedAt = null
    await sticker.save()
    await ctx.db.StickerSet.contentChanged(sticker.stickerSet)

    // Answered once, below, with the text that fits what happened.
    newFileUniqueId = sticker.fileUniqueId
  } else {
    // Regular stickers - need to re-add to Telegram
    const currentFileId = sticker.getFileId()
    const stickerFile = await ctx.telegram.getFile(currentFileId).catch(() => null)

    if (!stickerFile) {
      return ctx.answerCbQuery(ctx.i18n.t('callback.sticker.error.not_found'))
    }

    // Legacy file_paths have no extension at all (e.g. `stickers/file_303092`).
    // split('.').pop() then returned the whole path, which fell into the video
    // branch below and made a static webp fail with STICKER_VIDEO_NOWEBM.
    // Only treat it as an extension when the last path segment really has one.
    const lastSegment = (stickerFile.file_path || '').split('/').pop()
    const fileExtension = lastSegment.includes('.')
      ? lastSegment.split('.').pop().toLowerCase()
      : null

    // Build file object for addSticker
    const originalFileId = sticker.getOriginalFileId() || currentFileId
    const originalFileUniqueId = sticker.getOriginalFileUniqueId() || sticker.fileUniqueId

    const fileForRestore = {
      file_id: originalFileId,
      file_unique_id: originalFileUniqueId
    }

    // No extension → fall back to what we know about the pack and the stored
    // media type instead of guessing "video".
    const storedType = typeof sticker.getStickerType === 'function' ? sticker.getStickerType() : null
    const looksVideo = fileExtension
      ? !['tgs', 'png', 'webp', 'jpg', 'jpeg'].includes(fileExtension)
      : (sticker.stickerSet.video === true || ['video', 'video_note', 'animation'].includes(storedType))
    const looksAnimated = fileExtension
      ? fileExtension === 'tgs'
      : sticker.stickerSet.animated === true

    // Determine format and set flags
    if (looksAnimated) {
      fileForRestore.is_animated = true
      // Try this pack's own former file first: it already has the canvas the
      // pack expects, so it goes in by file_id with no download or upload.
      // The original stays as file_id for the re-upload fallback.
      fileForRestore.reuse_file_id = currentFileId
    } else if (looksVideo) {
      // Video format
      fileForRestore.is_video = true
      // For video, use current file_id and skip re-encoding
      fileForRestore.file_id = currentFileId
      fileForRestore.skip_reencode = true
    }
    // else: static — no additional flags needed

    const result = await withRateWait(
      () => addSticker(ctx, fileForRestore, sticker.stickerSet, true, { claimKey: claim.key }),
      {
        onWait: async (seconds) => {
          if (waited) return
          waited = true
          await ctx.answerCbQuery(plain(ctx.i18n.t('sticker.add.rate_limit_wait', { seconds })))
        }
      }
    )

    if (result?.error) {
      const description = result.error.telegram?.description || result.error.telegram?.message || ''

      if (result.error.type === 'duplicate') {
        return answer(plain(ctx.i18n.t('sticker.add.error.have_already')))
      } else if (result.error.type === 'unconfirmed') {
        return answer(plain(ctx.i18n.t('sticker.add.error.unconfirmed')), true)
      } else if (description.includes('STICKERSET_INVALID')) {
        return answer(ctx.i18n.t('callback.pack.answerCbQuer.not_found'))
      } else if (result.error.telegram) {
        // A full pack is the user's to fix and the alert says so; logged as an
        // error it was over half of this handler's errors (prod 2026-12).
        if (matchTelegramErrorReason(result.error.telegram) !== 'pack_full') {
          logRefusal(ctx, sticker, 'telegram', result.error.telegram)
        }
        return answer(humanizeTelegramError(ctx, result.error.telegram), true)
      } else if (result.error.i18nKey) {
        if (result.error.i18nKey === 'error.unknown') logRefusal(ctx, sticker, 'internal')
        return answer(ctx.i18n.t(result.error.i18nKey), true)
      }

      // uploadSticker's { error: { message } } shape used to fall through every
      // branch above and end up reporting "successfully restored".
      logRefusal(ctx, sticker, `unhandled_error_shape:${Object.keys(result.error).join(',')}`)
      return answer(ctx.i18n.t('error.unknown'), true)
    }

    // Queued for conversion (e.g. a static sticker in a framed pack): the
    // convert worker adds it and sends its own reply. Reporting "unknown
    // error" here used to be followed seconds later by "sticker added".
    if (result?.wait) {
      claim.handedOver = !!result.job
      return waited ? undefined : ctx.answerCbQuery()
    }

    newFileUniqueId = result?.ok?.stickerInfo?.file_unique_id
  }

  if (!newFileUniqueId) {
    logRefusal(ctx, sticker, 'no_file_unique_id')
    return answer(ctx.i18n.t('error.unknown'), true)
  }

  if (wasDeleted) {
    // Back under another file_unique_id: the archived row is marked so Studio
    // doesn't offer it again. Under the same one it is live again, so it
    // keeps no place from its earlier delete.
    const archive = newFileUniqueId !== sticker.fileUniqueId
      ? { $set: { restoredAt: new Date() } }
      : { $unset: { deletedPosition: '', deletedAfter: '', restoredAt: '' } }
    await ctx.db.Sticker.updateOne({ _id: sticker._id }, archive).catch(() => {})
  }

  coedit.track(ctx.db, sticker.stickerSet, ctx.from, 'restore', { fileUniqueId: newFileUniqueId })

  // The result repeats the button's word: an undone delete is "back", a copy
  // of a live sticker is one more add to the pack.
  const set = sticker.stickerSet
  const title = escapeHTML(stripBotSuffix(set.title))
  const text = wasDeleted
    ? ctx.i18n.t('callback.sticker.answerCbQuery.restored')
    : set.inline
      ? ctx.i18n.t('sticker.add.ok_inline', { title })
      : ctx.i18n.t('sticker.add.ok', { title, link: packLink(set) })
  if (!waited) await ctx.answerCbQuery(plain(text)).catch(() => {})

  // Only "Delete" from here: a "Copy" under every restored sticker made each
  // extra tap one more duplicate. (Third arg of callbackButton is `hide`.)
  await safeEditMessage(ctx, text, {
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: Markup.inlineKeyboard([
      Markup.callbackButton(ctx.i18n.t('callback.sticker.btn.delete'), `delete_sticker:${newFileUniqueId}`)
    ])
  })
}
