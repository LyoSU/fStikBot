const Markup = require('telegraf/markup')
const escapeHTML = require('../utils/html-escape')
const { humanizeTelegramError, matchTelegramErrorReason } = require('../utils/telegram-error')
const { safeEditMessage } = require('../utils/safe-edit')
const { removePlaceholderIfPending } = require('../utils/placeholder')
const coedit = require('../utils/coedit')
const publicPackLimit = require('../utils/public-pack-limit')
const stripBotSuffix = require('../utils/strip-bot-suffix')
const { logError, contextOf } = require('../utils/error-line')

// The sticker is no longer in the set: removed in a Telegram app
// (STICKER_ALREADY_DELETED; the app keeps showing a cached copy for hours,
// so people retry through the bot), or by an earlier delete of ours
// (STICKERSET_NOT_MODIFIED). Either way the delete the user asked for is done.
const STICKER_GONE = /STICKER_INVALID|STICKER_ALREADY_DELETED|STICKERSET_NOT_MODIFIED/i

const isOwnerOf = (ctx, stickerSet) => String(stickerSet.owner) === String(ctx.session.userInfo.id)

const canDeleteInGroup = async (ctx, stickerSet) => {
  const group = await ctx.db.Group.findOne({ telegram_id: ctx.chat.id })
  if (!group?.stickerSet || String(group.stickerSet._id || group.stickerSet) !== String(stickerSet._id)) return false
  if (group.settings?.rights?.delete === 'all') return true

  const member = await ctx.telegram.getChatMember(ctx.chat.id, ctx.from.id).catch(() => null)
  return ['creator', 'administrator'].includes(member?.status)
}

// Which sticker to delete, and whether this user may. `telegramSticker` is
// the sticker as Telegram sent it, for stickers of this bot's packs that
// predate the database. With `inSet`, only the pack that sticker is in: the
// same file can also have a row in another pack (an inline pack it was saved
// to), and that row must not be the one deleted.
const resolveTarget = async (ctx, fileUniqueId, telegramSticker, { inSet = false } = {}) => {
  const query = { fileUniqueId }
  if (inSet) {
    const set = telegramSticker?.set_name && await ctx.db.StickerSet.findOne({ name: telegramSticker.set_name }).select('_id')
    if (!set) return null
    query.stickerSet = set._id
  }
  const sticker = await ctx.db.Sticker.findOne(query)
    .populate('stickerSet', '_id name title owner inline passcode placeholderFileUniqueId packType')

  if (sticker?.stickerSet) {
    const access = await coedit.getAccess(ctx, sticker.stickerSet)
    const allowed = coedit.can(access, 'delete') ||
      (ctx.chat.type !== 'private' && await canDeleteInGroup(ctx, sticker.stickerSet))

    if (allowed) return { sticker, stickerSet: sticker.stickerSet, fileId: sticker.getFileId(), access }
    // A member whose role only allows adding.
    return access ? { denied: true } : null
  }

  const setName = telegramSticker?.set_name
  if (!setName || !setName.endsWith(`_by_${ctx.options.username}`)) return null

  const stickerSet = await ctx.db.StickerSet.findOne({ name: setName, owner: ctx.session.userInfo.id })
  return stickerSet ? { sticker: null, stickerSet, fileId: telegramSticker.file_id } : null
}

/**
 * Delete a sticker from its pack.
 *
 * @returns {Promise<{ok: {text: string, extra: Object}} | {error: string}>}
 *   the success message to show, or the error text
 */
async function deleteSticker (ctx, fileUniqueId, telegramSticker, options) {
  const target = await resolveTarget(ctx, fileUniqueId, telegramSticker, options)
  if (!target) return { error: ctx.i18n.t('callback.sticker.error.not_found') }
  if (target.denied) return { error: ctx.i18n.t('coedit.no_rights') }

  const { sticker, stickerSet, fileId } = target

  // The shared public demo pack keeps its first sticker and takes one write a
  // minute. Both follow the target pack: anyone may delete from it, with any
  // pack of their own selected.
  if (publicPackLimit.isPublic(stickerSet)) {
    if (sticker) {
      const set = await ctx.tg.getStickerSet(stickerSet.name).catch(() => null)
      if (set?.stickers?.[0]?.file_unique_id === sticker.fileUniqueId) {
        return { error: ctx.i18n.t('callback.sticker.error.not_found') }
      }
    }
    if (!publicPackLimit.take(ctx.from.id)) return { error: ctx.i18n.t('ratelimit') }
  }

  if (!stickerSet.inline) {
    try {
      await ctx.deleteStickerFromSet(fileId)
    } catch (firstError) {
      let error = firstError
      // STICKERSET_INVALID is also Telegram's answer to a file_id that is not
      // this pack's copy of the sticker: the file_id of the pack it was taken
      // from is resolved to that pack, which this bot didn't make (measured
      // on the test bot 2026-12-08). The pack is read once more by name.
      if (/STICKERSET_INVALID/i.test(error?.description || error?.message || '')) {
        const current = await ctx.tg.getStickerSet(stickerSet.name)
          .catch((lookup) => (matchTelegramErrorReason(lookup) === 'pack_invalid' ? null : undefined))
        // The whole pack is gone from Telegram (deleted in @Stickers) while
        // our rows still list it: marked deleted so it leaves /packs, and the
        // person is told the pack is not there.
        if (current === null) {
          await ctx.db.StickerSet.updateOne({ _id: stickerSet._id }, { deleted: true, deletedAt: new Date() }).catch(() => {})
          if (coedit.idOf(ctx.session.userInfo?.stickerSet) === coedit.idOf(stickerSet)) ctx.session.userInfo.stickerSet = null
          return { error: ctx.i18n.t('callback.pack.answerCbQuer.not_found') }
        }
        if (current?.stickers) {
          const uid = sticker?.fileUniqueId || fileUniqueId
          const own = current.stickers.find((s) => s.file_unique_id === uid)
          // Not in the pack any more: the delete asked for is done.
          if (!own) error = null
          else if (own.file_id !== fileId) {
            error = await ctx.deleteStickerFromSet(own.file_id).then(() => null, (retry) => retry)
          }
        }
      }
      const description = error?.description || error?.message || ''
      // Already gone from the set: sync the database and report success.
      if (error && !STICKER_GONE.test(description)) {
        // The user only sees a generic text; the cause has to be in the log.
        logError(error, { where: 'sticker-delete', context: contextOf(ctx) })
        return { error: humanizeTelegramError(ctx, error) }
      }
    }

    // The last real sticker may be gone, leaving only the bootstrap placeholder.
    if (stickerSet.placeholderFileUniqueId) {
      const currentSet = await ctx.tg.getStickerSet(stickerSet.name).catch(() => null)
      await removePlaceholderIfPending(ctx.telegram, stickerSet, currentSet, { allowEmpty: true })
    }
  }

  if (sticker) {
    sticker.deleted = true
    sticker.deletedAt = new Date()
    await sticker.save()
  }
  await ctx.db.StickerSet.contentChanged(stickerSet)

  coedit.track(ctx.db, stickerSet, ctx.from, 'delete', { fileUniqueId: sticker?.fileUniqueId })

  // Restore needs the same right as delete within the pack; a group admin
  // deleting through group rights used to get a button that always failed.
  const buttons = sticker && (isOwnerOf(ctx, stickerSet) || coedit.can(target.access, 'delete'))
    ? [{ ...Markup.callbackButton(ctx.i18n.t('callback.sticker.btn.restore'), `restore_sticker:${sticker.fileUniqueId}`), style: 'success' }]
    : []

  return {
    ok: {
      text: `${ctx.i18n.t('callback.sticker.answerCbQuery.delete')}\n\n📦 <b>${escapeHTML(stripBotSuffix(stickerSet.title))}</b>`,
      extra: { parse_mode: 'HTML', reply_markup: Markup.inlineKeyboard(buttons) }
    }
  }
}

const handle = async (ctx, options) => {
  const replyTo = ctx.callbackQuery.message?.reply_to_message
  const result = await deleteSticker(ctx, ctx.match[2], replyTo?.sticker, options)

  if (result.error) return ctx.answerCbQuery(result.error)

  await ctx.answerCbQuery(ctx.i18n.t('callback.sticker.answerCbQuery.delete'))
  await safeEditMessage(ctx, result.ok.text, result.ok.extra)
}

// delete_sticker:<file_unique_id> — the "Delete" button.
module.exports = (ctx) => handle(ctx)

// delete_offer:<file_unique_id> — offered under a sticker sent after /delete
// had switched off (scenes/index.js): the sticker the offer replies to, in
// its own pack. Without that sticker there is nothing to go by.
module.exports.offer = (ctx) => {
  const sticker = ctx.callbackQuery.message?.reply_to_message?.sticker
  if (!sticker || sticker.file_unique_id !== ctx.match[2]) {
    return ctx.answerCbQuery(ctx.i18n.t('callback.sticker.error.not_found'))
  }
  return handle(ctx, { inSet: true })
}

module.exports.deleteSticker = deleteSticker
