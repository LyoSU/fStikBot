const crypto = require('crypto')
const Scene = require('telegraf/scenes/base')
const Markup = require('telegraf/markup')
const { getGridSuggestions } = require('../utils/mosaic-grid')
const { generatePreview } = require('../utils/mosaic-preview')
const { splitImage, checkMinCellSize } = require('../utils/mosaic-split')
const { uprightSize } = require('../utils/image-orientation')
const { getStickerCooldown } = require('../utils/sticker-cooldown')
const { removePlaceholderIfPending } = require('../utils/placeholder')
const escapeHTML = require('../utils/html-escape')
const downloadFileByUrl = require('../utils/download-file-by-url')
const { resolveOwnerId } = require('../utils/add-sticker')
const coedit = require('../utils/coedit')
const sharp = require('sharp')
const { assertRasterImage } = require('../utils/sniff-media')
const stripBotSuffix = require('../utils/strip-bot-suffix')
const { doneKeyboard, replyAfterExit } = require('../utils/scene-exit')
const { runInCopyScope } = require('../utils/retry-api')
const log = require('../utils/logger').scope('mosaic')

const mosaic = new Scene('mosaic')

// Telegram limits sticker writes in bursts: after 18-30 cells in a row it asks
// for 10-14 s, sometimes for ten minutes (prod, 2026-12). Adds and deletes
// share the limit. The usual 5 s cap gave up on the add, the rollback's
// deletes were refused the same way and swallowed, and the cells stayed in
// the pack: 103 of them in 8 days, a second batch when the person tried again.
// A cooldown this long is waited out; a longer one stops the mosaic.
const MOSAIC_MAX_WAIT_S = 60
// "Delete mosaic" is one tap: it waits less, then asks to tap again later.
const UNDO_MAX_WAIT_S = 30
// A delete Telegram refuses because the sticker is not in the pack any more.
const ALREADY_GONE = /STICKER_ALREADY_DELETED|STICKERSET_NOT_MODIFIED|STICKER_INVALID/i

const FALLBACK_EMOJI = ['🟥', '🟧', '🟨', '🟩', '🟦', '🟪', '🟫', '⬛', '⬜', '🔲']

// Helper: build inline keyboard for grid selection
const buildGridKeyboard = (ctx, suggestions) => {
  const { recommended, alternatives } = suggestions
  const buttons = []

  // Row 1: recommended
  buttons.push([
    Markup.callbackButton(
      ctx.i18n.t('cmd.mosaic.btn.recommended', { rows: recommended.rows, cols: recommended.cols }),
      `mosaic:grid:${recommended.rows}:${recommended.cols}`
    )
  ])

  // Then the alternatives, two in a row: three "4×5, 20 emoji" don't fit.
  const options = alternatives.map(alt =>
    Markup.callbackButton(
      ctx.i18n.t('cmd.mosaic.btn.option', { rows: alt.rows, cols: alt.cols, total: alt.total }),
      `mosaic:grid:${alt.rows}:${alt.cols}`
    )
  )
  for (let i = 0; i < options.length; i += 2) buttons.push(options.slice(i, i + 2))

  // Row 3: custom size. The way out is the one "Done" under the input field;
  // another photo simply replaces this one.
  buttons.push([
    Markup.callbackButton(ctx.i18n.t('cmd.mosaic.btn.custom'), 'mosaic:custom')
  ])

  return Markup.inlineKeyboard(buttons)
}

// The custom-size question in place of the grid buttons: "Back" returns to
// them, typing a size answers it.
const buildCustomKeyboard = (ctx) => Markup.inlineKeyboard([
  [Markup.callbackButton(ctx.i18n.t('cmd.guide.btn.back'), 'mosaic:back')]
])

// A result message's keyboard without Undo: just the pack link (or nothing).
const linkOnly = (ctx, link) => ({
  inline_keyboard: link ? [[Markup.urlButton(ctx.i18n.t('callback.pack.btn.use_pack'), link)]] : []
})
// The same for a result whose undo data is gone: its own buttons minus Undo.
const withoutUndo = (message) => ({
  inline_keyboard: (message?.reply_markup?.inline_keyboard || [])
    .map((row) => row.filter((button) => button.callback_data !== 'mosaic:undo'))
    .filter((row) => row.length > 0)
})

const undoMarkup = (ctx, link) => Markup.inlineKeyboard([
  ...(link ? [[Markup.urlButton(ctx.i18n.t('callback.pack.btn.use_pack'), link)]] : []),
  [Markup.callbackButton(ctx.i18n.t('cmd.mosaic.btn.undo'), 'mosaic:undo')]
])

// Undo outlives the mode ("Done", the idle timeout): it is kept outside the
// scene's data and works from its own message only. The previous mosaic's
// Undo goes: only one is remembered.
const rememberUndo = async (ctx, undo) => {
  const previous = ctx.session.mosaicUndo
  ctx.session.mosaicUndo = undo
  if (previous?.messageId && previous.messageId !== undo?.messageId) {
    await ctx.telegram.editMessageReplyMarkup(ctx.chat.id, previous.messageId, null, linkOnly(ctx, previous.link)).catch(() => {})
  }
}

/**
 * Deletes stickers one by one and stops at the first rate limit: every
 * delete after it would be refused too.
 *
 * @param {(fileId: string) => Promise<void>} [onDeleted] after each delete
 * @returns {Promise<{deleted: number, left: string[], retryAfter: number}>}
 *   `left` are the file ids still in the pack for all we know; `retryAfter`
 *   is set when Telegram's limit stopped the run
 */
const deleteCells = async (ctx, fileIds, maxWait, onDeleted) => {
  const result = { deleted: 0, left: [], retryAfter: 0 }
  await runInCopyScope(async () => {
    for (const fileId of fileIds) {
      if (result.retryAfter) {
        result.left.push(fileId)
        continue
      }
      try {
        await ctx.telegram.callApi('deleteStickerFromSet', { sticker: fileId })
        result.deleted++
        if (onDeleted) await onDeleted(fileId)
      } catch (error) {
        if (error?.code === 429) result.retryAfter = error.parameters?.retry_after || maxWait
        if (!ALREADY_GONE.test(error?.description || '')) result.left.push(fileId)
      }
    }
  }, { maxWait })
  return result
}

const gridCaption = (ctx, width, height, recommended) => {
  const isBlurry = !checkMinCellSize(width, height, recommended.rows, recommended.cols)
  return ctx.i18n.t('cmd.mosaic.choose_grid') + (isBlurry ? '\n' + ctx.i18n.t('cmd.mosaic.blurry_warning') : '')
}

// Where to go when this pack can't take a mosaic: another pack or a new one.
const packsKeyboard = (ctx) => Markup.inlineKeyboard([[
  Markup.callbackButton(ctx.i18n.t('cmd.start.btn.new'), 'new_pack:custom_emoji'),
  Markup.callbackButton(ctx.i18n.t('cmd.start.commands.packs'), 'packs:type:custom_emoji:0')
]])

// Not a dead end: the user's emoji packs to pick from (one tap starts the
// mosaic in it, mosaic:pack:<id>), or a new one.
const replyNoEmojiPack = async (ctx) => {
  const packs = await ctx.db.StickerSet.find({
    owner: ctx.session.userInfo.id,
    packType: 'custom_emoji',
    create: true,
    hide: { $ne: true },
    deleted: { $ne: true }
  }).sort({ updatedAt: -1 }).limit(5).select('_id title').lean()

  return ctx.replyWithHTML(ctx.i18n.t('cmd.mosaic.no_pack'), {
    reply_markup: Markup.inlineKeyboard([
      ...packs.map((pack) => [Markup.callbackButton(stripBotSuffix(pack.title), `mosaic:pack:${pack._id}`)]),
      [Markup.callbackButton(ctx.i18n.t('cmd.start.btn.new'), 'new_pack:custom_emoji')]
    ])
  })
}

// --- Enter handler ---

// Mosaic adds cells on behalf of the pack owner, so Telegram no longer stops a
// non-owner: check the co-edit right here, as the regular add path does. The
// shared public demo pack is refused outright — a grid would bypass its
// one-write-a-minute limit.
const canAddMosaic = async (ctx, stickerSet) => {
  if (!stickerSet || stickerSet.deleted) return false
  if (coedit.idOf(stickerSet.owner) === coedit.idOf(ctx.session.userInfo)) return true
  const access = await coedit.getAccess(ctx, stickerSet)
  return !!access && access.role !== 'public' && coedit.can(access, 'add')
}

mosaic.enter(async (ctx) => {
  if (!ctx.session.scene) ctx.session.scene = {}
  const state = ctx.session.scene.mosaic = {}

  // Mosaic needs a custom emoji pack selected.
  const userInfo = ctx.session.userInfo
  const stickerSet = userInfo?.stickerSet && await ctx.db.StickerSet.findById(userInfo.stickerSet)
  if (!stickerSet || stickerSet.deleted || stickerSet.packType !== 'custom_emoji') {
    await ctx.scene.leave()
    return replyNoEmojiPack(ctx)
  }
  if (!await canAddMosaic(ctx, stickerSet)) {
    await ctx.scene.leave()
    return ctx.replyWithHTML(ctx.i18n.t('coedit.no_access'), { reply_markup: packsKeyboard(ctx) })
  }

  state.packId = stickerSet.id
  state.packName = stickerSet.name

  await ctx.replyWithHTML(ctx.i18n.t('cmd.mosaic.enter', {
    // Unescaped, a pack title with < or & broke entity parsing: the user got
    // nothing while the scene was already active, with no exit keyboard.
    packTitle: escapeHTML(stripBotSuffix(stickerSet.title))
  }), {
    reply_markup: doneKeyboard(ctx)
  })
})

// Asked again when something else arrives (scenes/index.js guard).
mosaic.prompt = (ctx) => ({
  text: ctx.i18n.t(ctx.session.scene?.mosaic?.waitingCustom ? 'cmd.mosaic.custom_prompt' : 'cmd.mosaic.prompt'),
  extra: { reply_markup: doneKeyboard(ctx) }
})

// Normalize any accepted message into { fileId, width, height } or { error: <i18n-key> }.
// For documents, width/height come from the optional thumb — may be null, caller reads from buffer.
const IMAGE_DOCUMENT_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp'])

const getMosaicSource = (message) => {
  if (message.photo && message.photo.length > 0) {
    const largest = message.photo[message.photo.length - 1]
    return { fileId: largest.file_id, width: largest.width, height: largest.height }
  }

  if (message.sticker) {
    if (message.sticker.is_animated || message.sticker.is_video) {
      return { error: 'cmd.mosaic.reject_media' }
    }
    return {
      fileId: message.sticker.file_id,
      width: message.sticker.width,
      height: message.sticker.height
    }
  }

  if (message.document) {
    const mime = message.document.mime_type
    if (!mime || !IMAGE_DOCUMENT_MIMES.has(mime)) {
      return { error: 'cmd.mosaic.reject_media' }
    }
    // Bot API 6.6 renamed thumb → thumbnail; thumb kept as a fallback.
    const thumb = message.document.thumbnail ?? message.document.thumb

    return {
      fileId: message.document.file_id,
      width: thumb ? thumb.width : null,
      height: thumb ? thumb.height : null
    }
  }

  // Should not be reachable — handler only binds to photo/document/sticker.
  return { error: 'cmd.mosaic.reject_media' }
}

// --- Photo handler ---

mosaic.on(['photo', 'document', 'sticker'], async (ctx) => {
  if (!ctx.session.scene?.mosaic) return ctx.scene.leave()
  // /cancel or any command nulls session.scene while the awaits below run,
  // so the handler keeps its own reference to the wizard state.
  const state = ctx.session.scene.mosaic

  // Block new input while uploading
  if (state.uploading || activeUploads.has(ctx.from.id)) {
    const { current = 0, total = '…' } = state.progress || {}
    return ctx.replyWithHTML(ctx.i18n.t('cmd.mosaic.uploading', { current, total }))
  }

  const source = getMosaicSource(ctx.message)
  if (source.error) {
    return ctx.replyWithHTML(ctx.i18n.t(source.error))
  }

  // Download + decode + preview. Wrap in try/catch so the user gets a
  // specific "download/decode failed" message instead of the generic
  // bot.catch "unknown error" fallback when a Telegram file times out
  // or sharp fails to parse the input.
  let imageBuffer, width, height, previewBuffer, suggestions
  let stickerSet, freeSlots
  try {
    const fileUrl = await ctx.telegram.getFileLink(source.fileId)
    imageBuffer = await downloadFileByUrl(fileUrl.href || fileUrl)

    // The mime type is the sender's word; the bytes decide.
    assertRasterImage(imageBuffer)

    // Documents don't carry width/height on the message itself — read from buffer.
    ;({ width, height } = source)
    if (!width || !height) {
      ;({ width, height } = uprightSize(await sharp(imageBuffer).metadata()))
    }

    stickerSet = await ctx.db.StickerSet.findById(state.packId)
    const currentCount = await ctx.db.Sticker.countDocuments({
      stickerSet: stickerSet.id,
      deleted: false
    })
    freeSlots = 200 - currentCount

    suggestions = getGridSuggestions(width, height, freeSlots)

    // No grid fits at all: a smaller one isn't an option, another pack is.
    if (suggestions.type === 'no_space') {
      await ctx.replyWithHTML(ctx.i18n.t('cmd.mosaic.pack_full', { freeSlots }), { reply_markup: packsKeyboard(ctx) })
      return
    }

    previewBuffer = await generatePreview(imageBuffer, suggestions.recommended.rows, suggestions.recommended.cols)
  } catch (err) {
    console.error('[mosaic] preview prep failed:', err.message)
    // Messages from utils/download-file-by-url.js: "File too large",
    // "Download timeout", "Download failed with status N".
    // A failed or slow download is worth retrying; anything else is this
    // picture. ("Couldn't convert the video" used to answer a photo.)
    const key = /timeout|download/i.test(err.message)
      ? 'sticker.add.error.timeout'
      : 'sticker.add.error.invalid_file'
    return ctx.replyWithHTML(ctx.i18n.t(key))
  }

  const msg = await ctx.replyWithPhoto(
    { source: previewBuffer },
    {
      caption: gridCaption(ctx, width, height, suggestions.recommended),
      parse_mode: 'HTML',
      reply_markup: buildGridKeyboard(ctx, suggestions)
    }
  )

  // The new photo replaces the old one: the old preview's buttons go, so a
  // tap there can't cut this photo with a grid picked for the other one.
  const oldPreview = state.previewMessageId
  state.photoFileId = source.fileId
  state.photoWidth = width
  state.photoHeight = height
  state.freeSlots = freeSlots
  state.previewMessageId = msg.message_id
  state.waitingCustom = false
  if (oldPreview) {
    await ctx.telegram.editMessageReplyMarkup(ctx.chat.id, oldPreview, null, { inline_keyboard: [] }).catch(() => {})
  }
})

// --- Reject animated/video inputs ---

mosaic.on(['animation', 'video', 'video_note'], async (ctx) => {
  if (!ctx.session.scene?.mosaic) return ctx.scene.leave()
  if (ctx.session.scene.mosaic.uploading) return
  await ctx.replyWithHTML(ctx.i18n.t('cmd.mosaic.reject_media'))
})

// Telegram merges a file the pack already has into the existing sticker and
// still answers ok, so a photo with a flat background (white cells all alike)
// got fewer stickers than cells. Each distinct cell is uploaded once and
// `slots` says which one goes in every place of the grid.
const distinctCells = (cells) => {
  const seen = new Map()
  const unique = []
  const slots = cells.map((cell) => {
    const hash = crypto.createHash('sha256').update(cell).digest('hex')
    if (!seen.has(hash)) seen.set(hash, unique.push(cell) - 1)
    return seen.get(hash)
  })
  return { unique, slots }
}

// --- Shared processMosaic function ---

// Users with a mosaic upload in flight. state.uploading alone isn't enough:
// leaving and re-entering the scene mid-upload creates a fresh state, and a
// second upload would interleave cells and break the rollback's slice(-n).
const activeUploads = new Set()

const processMosaic = async (ctx, rows, cols) => {
  const state = ctx.session.scene.mosaic

  // Lock: prevent concurrent processing
  if (state.uploading || activeUploads.has(ctx.from.id)) {
    return
  }

  if (!state.photoFileId) {
    await ctx.replyWithHTML(ctx.i18n.t('cmd.mosaic.prompt'))
    return
  }

  state.uploading = true
  activeUploads.add(ctx.from.id)

  try {
    // Access may have changed since the scene was entered.
    const stickerSet = await ctx.db.StickerSet.findById(state.packId)
    if (!await canAddMosaic(ctx, stickerSet)) {
      await ctx.replyWithHTML(ctx.i18n.t('coedit.no_access'), { reply_markup: packsKeyboard(ctx) })
      return
    }

    // Telegram only accepts adds on behalf of the pack's owner, and the 429
    // cooldowns are kept per that user id.
    const ownerId = await resolveOwnerId(ctx, stickerSet)

    // Pre-check: in a 429 cooldown every single cell would fail. Better to
    // bail here with a clear "wait N seconds" than half-upload and roll back.
    const cooldown = getStickerCooldown(ownerId, { upload: true })
    if (cooldown > 0) {
      await ctx.replyWithHTML(ctx.i18n.t('error.rate_limit_seconds', { seconds: cooldown }))
      return
    }

    // The cells can only be told apart from other stickers by being new since
    // this snapshot: uploadStickerFile's file_unique_id differs from the one
    // getStickerSet reports. In a shared pack someone else may add meanwhile,
    // so "the last N stickers" is not proof — only an exact count of new ones.
    const before = await ctx.telegram.callApi('getStickerSet', { name: stickerSet.name }).catch(() => null)
    if (!before) {
      await ctx.replyWithHTML(ctx.i18n.t('callback.pack.answerCbQuer.not_found'))
      return
    }
    const existing = new Set(before.stickers.map((s) => s.file_unique_id))
    const newSince = (set) => set.stickers.filter((s) => !existing.has(s.file_unique_id))

    // Download photo again (not stored in session)
    const fileUrl = await ctx.telegram.getFileLink(state.photoFileId)
    const imageBuffer = await downloadFileByUrl(fileUrl.href || fileUrl)

    // Split image
    const { unique: cells, slots } = distinctCells(await splitImage(imageBuffer, rows, cols))

    // Send progress message
    const progressMsg = await ctx.replyWithHTML(
      ctx.i18n.t('cmd.mosaic.uploading', { current: 0, total: cells.length })
    )

    // Upload all cells to the pack
    const uploadedIds = []
    const uploadedFileIds = []
    let uploadedCount = 0

    let waited = false
    const showProgress = (current) => ctx.telegram.editMessageText(
      ctx.chat.id, progressMsg.message_id, null,
      ctx.i18n.t('cmd.mosaic.uploading', { current, total: cells.length })
    ).catch(() => {})

    // null when every cell is in the pack, otherwise the error that stopped it.
    const failure = await runInCopyScope(async () => {
      for (let i = 0; i < cells.length; i++) {
        const place = slots.indexOf(i)
        const r = Math.floor(place / cols) + 1
        const c = (place % cols) + 1
        const fallbackEmoji = FALLBACK_EMOJI[i % FALLBACK_EMOJI.length]

        try {
          const uploaded = await ctx.telegram.callApi('uploadStickerFile', {
            user_id: ownerId,
            sticker_format: 'static',
            sticker: { source: cells[i] }
          })

          await ctx.telegram.callApi('addStickerToSet', {
            user_id: ownerId,
            name: stickerSet.name,
            sticker: {
              sticker: uploaded.file_id,
              format: 'static',
              emoji_list: [fallbackEmoji],
              keywords: ['mosaic', `r${r}c${c}`]
            }
          })
          uploadedCount++
        } catch (err) {
          return err
        }

        state.progress = { current: i + 1, total: cells.length }

        // Every 3 cells, and right after a wait so its text does not stay.
        if (waited || (i + 1) % 3 === 0 || i === cells.length - 1) {
          waited = false
          await showProgress(i + 1)
          await ctx.telegram.callApi('sendChatAction', {
            chat_id: ctx.chat.id, action: 'choose_sticker'
          }).catch(() => {})
        }
      }
      return null
    }, {
      maxWait: MOSAIC_MAX_WAIT_S,
      onWait: async (seconds) => {
        waited = true
        await ctx.telegram.editMessageText(
          ctx.chat.id, progressMsg.message_id, null,
          ctx.i18n.t('sticker.add.rate_limit_wait', { seconds })
        ).catch(() => {})
      }
    })

    if (failure) {
      // Roll back the cells that made it, but only when they are certainly
      // ours; otherwise leave them rather than delete a sticker another
      // member added in the meantime. `left`: null when not certain.
      let left = []
      if (uploadedCount > 0) {
        const partialSet = await ctx.telegram.callApi('getStickerSet', { name: stickerSet.name }).catch(() => null)
        const added = partialSet ? newSince(partialSet) : []
        left = added.length === uploadedCount
          ? (await deleteCells(ctx, added.map((sticker) => sticker.file_id), MOSAIC_MAX_WAIT_S)).left
          : null
      }
      await ctx.telegram.deleteMessage(ctx.chat.id, progressMsg.message_id).catch(() => {})

      // Pick a message that actually tells the user WHY it failed.
      const description = failure?.description || failure?.message || ''
      let reason = ctx.i18n.t('error.unknown')
      if (failure?.code === 429) {
        const retryAfter = failure?.parameters?.retry_after || getStickerCooldown(ownerId, { upload: true })
        reason = ctx.i18n.t('error.rate_limit_seconds', { seconds: retryAfter || 30 })
      } else if (description.includes('STICKERSET_INVALID')) {
        reason = ctx.i18n.t('callback.pack.answerCbQuer.not_found')
      } else if (description.includes('TOO_MUCH')) {
        reason = ctx.i18n.t('error.telegram_reasons.pack_full')
      }
      await ctx.replyWithHTML(reason)

      // Cells the rollback could not remove are said, not left silently:
      // with a button when they are known, in words when they are not.
      if (left === null) {
        await ctx.replyWithHTML(ctx.i18n.t('cmd.mosaic.undo_failed'))
      } else if (left.length > 0) {
        const packLink = `${ctx.config.emojiLinkPrefix}${stickerSet.name}`
        const notice = await ctx.replyWithHTML(ctx.i18n.t('cmd.mosaic.partial', { count: left.length }), {
          reply_markup: undoMarkup(ctx, packLink)
        }).catch(() => null)
        if (notice) await rememberUndo(ctx, { messageId: notice.message_id, packId: state.packId, fileIds: left, link: packLink })
      }
      return
    }

    // Get all sticker IDs in one API call (instead of N calls during upload).
    // With an exact count the new stickers are the cells, in upload order.
    // Otherwise someone else added in between: still show the grid from the
    // tail, but record nothing and offer no undo — that could hit their sticker.
    // Fewer than uploaded: some cells merged into stickers the pack already had
    // (the same photo again), and which is which is unknown, so no grid.
    // The cells are in the pack by now: whatever fails from here on, the
    // person still gets the link.
    const setInfo = await ctx.telegram.callApi('getStickerSet', { name: stickerSet.name }).catch((error) => {
      log.warn('the pack could not be read after the upload:', error?.description || error?.message)
      return null
    })
    const added = setInfo ? newSince(setInfo) : []
    const certain = added.length === cells.length
    let addedStickers = added
    if (added.length < cells.length) addedStickers = []
    else if (!certain) addedStickers = setInfo.stickers.slice(-cells.length)
    for (const sticker of addedStickers) {
      uploadedIds.push(sticker.custom_emoji_id)
      uploadedFileIds.push(sticker.file_id)
    }
    // Parallel DB writes — addSticker only creates a new doc per call.
    if (certain) {
      await Promise.all(addedStickers.map((sticker) => ctx.db.Sticker.addSticker(stickerSet.id, '🔲', {
        file_id: sticker.file_id,
        file_unique_id: sticker.file_unique_id,
        stickerType: 'custom_emoji'
      })))
    }

    // A brand-new pack still holds its bootstrap placeholder — the mosaic
    // cells are real content now, so drop it (the raw addStickerToSet calls
    // above bypass uploadSticker's cleanup). It was in the snapshot, so it is
    // never counted as a cell.
    await removePlaceholderIfPending(ctx.telegram, stickerSet, setInfo)

    // Delete progress message
    await ctx.telegram.deleteMessage(ctx.chat.id, progressMsg.message_id).catch(() => {})

    // Build mosaic message with custom_emoji entities
    const placeholder = '\u2B1C'
    let text = ''
    const entities = []

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const idx = r * cols + c
        const offset = text.length
        text += placeholder
        entities.push({
          type: 'custom_emoji',
          offset,
          length: placeholder.length,
          custom_emoji_id: uploadedIds[slots[idx]]
        })
      }
      if (r < rows - 1) text += '\n'
    }

    // Send mosaic as pure-emoji message (no text!) for correct Telegram rendering
    if (addedStickers.length > 0) {
      await ctx.telegram.callApi('sendMessage', {
        chat_id: ctx.chat.id,
        text,
        entities
      }).catch((error) => log.warn('the grid was not sent:', error?.description || error?.message))
    }

    // Send pack link + undo as separate message
    const packLink = `${ctx.config.emojiLinkPrefix}${stickerSet.name}`
    const buttons = [[Markup.urlButton(ctx.i18n.t('callback.pack.btn.use_pack'), packLink)]]
    if (certain) buttons.push([Markup.callbackButton(ctx.i18n.t('cmd.mosaic.btn.undo'), 'mosaic:undo')])
    const result = await ctx.replyWithHTML(ctx.i18n.t('cmd.mosaic.done', { rows, cols }), {
      reply_markup: Markup.inlineKeyboard(buttons)
    })

    await rememberUndo(ctx, certain && result
      ? { messageId: result.message_id, packId: state.packId, fileIds: uploadedFileIds, link: packLink }
      : null)
    state.waitingCustom = false
  } finally {
    state.uploading = false
    activeUploads.delete(ctx.from.id)
  }
}

// --- Action handlers ---

// The preview's buttons act on the photo they were sent for: one under an
// older preview (a newer photo came since) is stale and loses its buttons.
// true: the tap was stale and is answered.
const stalePreview = async (ctx, state) => {
  const tapped = ctx.callbackQuery?.message?.message_id
  if (tapped && tapped === state.previewMessageId) return false
  await ctx.answerCbQuery(ctx.i18n.t('scenes.stale')).catch(() => {})
  await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {})
  return true
}

// Grid selection callback
mosaic.action(/^mosaic:grid:(\d+):(\d+)$/, async (ctx) => {
  if (!ctx.session.scene?.mosaic) return ctx.scene.leave()

  const rows = parseInt(ctx.match[1])
  const cols = parseInt(ctx.match[2])
  const total = rows * cols
  const state = ctx.session.scene.mosaic
  if (await stalePreview(ctx, state)) return

  if (!state.photoFileId || rows < 1 || rows > 10 || cols < 1 || cols > 10 || total < 2 || total > 50) {
    return ctx.answerCbQuery(ctx.i18n.t('cmd.mosaic.custom_invalid'))
  }

  if (total > state.freeSlots) {
    return ctx.answerCbQuery(ctx.i18n.t('cmd.mosaic.no_space', {
      freeSlots: state.freeSlots, total
    }))
  }

  await ctx.answerCbQuery()
  return processMosaic(ctx, rows, cols)
})

// Custom size: the preview asks for it in place, with "Back" to the grids.
mosaic.action('mosaic:custom', async (ctx) => {
  if (!ctx.session.scene?.mosaic) return ctx.scene.leave()
  const state = ctx.session.scene.mosaic
  if (await stalePreview(ctx, state)) return
  await ctx.answerCbQuery()
  state.waitingCustom = true
  const edited = await ctx.editMessageCaption(ctx.i18n.t('cmd.mosaic.custom_prompt'), {
    parse_mode: 'HTML',
    reply_markup: buildCustomKeyboard(ctx)
  }).catch(() => null)
  if (!edited) await ctx.replyWithHTML(ctx.i18n.t('cmd.mosaic.custom_prompt'))
})

// Back from the custom size to the grid buttons of the same photo.
mosaic.action('mosaic:back', async (ctx) => {
  if (!ctx.session.scene?.mosaic) return ctx.scene.leave()
  const state = ctx.session.scene.mosaic
  if (await stalePreview(ctx, state)) return
  await ctx.answerCbQuery()
  state.waitingCustom = false
  const suggestions = getGridSuggestions(state.photoWidth, state.photoHeight, state.freeSlots)
  if (suggestions.type === 'no_space') return
  await ctx.editMessageCaption(gridCaption(ctx, state.photoWidth, state.photoHeight, suggestions.recommended), {
    parse_mode: 'HTML',
    reply_markup: buildGridKeyboard(ctx, suggestions)
  }).catch(() => {})
})

// "Cancel" under previews sent before it was removed: forget the photo.
mosaic.action('mosaic:cancel', async (ctx) => {
  if (!ctx.session.scene?.mosaic) return ctx.scene.leave()
  const state = ctx.session.scene.mosaic
  await ctx.answerCbQuery()
  await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {})
  if (ctx.callbackQuery?.message?.message_id !== state.previewMessageId) return
  state.photoFileId = null
  state.waitingCustom = false
})

// Undo: removes the last mosaic from its pack. In the mode and after it
// (exported for bot/commands.js): the undo data lives in the session, not
// the scene, and works only from the result message it belongs to.
const undoMosaic = async (ctx) => {
  const undo = ctx.session?.mosaicUndo
  const tapped = ctx.callbackQuery?.message?.message_id
  if (!undo || !tapped || undo.messageId !== tapped) {
    await ctx.answerCbQuery(ctx.i18n.t('scenes.stale')).catch(() => {})
    return ctx.editMessageReplyMarkup(withoutUndo(ctx.callbackQuery?.message)).catch(() => {})
  }

  // Taken before any await: a double tap must not delete twice.
  ctx.session.mosaicUndo = null
  await ctx.answerCbQuery().catch(() => {})

  // Deleting right after adding runs into the same Telegram limit as the
  // adds did. The run stops there and the button stays for another tap: it
  // used to go after the first refusal, with "delete them by hand".
  const { deleted, left, retryAfter } = await deleteCells(ctx, undo.fileIds, UNDO_MAX_WAIT_S, (fileId) => (
    ctx.db.Sticker.updateOne(
      { fileId, stickerSet: undo.packId },
      { $set: { deleted: true, deletedAt: new Date() } }
    ).catch(() => {})
  ))

  if (deleted > 0) await ctx.db.StickerSet.contentChanged(undo.packId)

  if (retryAfter && left.length > 0) {
    // Unless a newer mosaic took the slot meanwhile.
    if (!ctx.session.mosaicUndo) ctx.session.mosaicUndo = { ...undo, fileIds: left }
    const text = ctx.i18n.t('cmd.mosaic.undo_wait', { seconds: retryAfter })
    const extra = { parse_mode: 'HTML', reply_markup: undoMarkup(ctx, undo.link) }
    return ctx.editMessageText(text, extra).catch(() => ctx.replyWithHTML(text, extra))
  }

  // The result message says it, in place, and keeps only the pack link.
  const text = ctx.i18n.t(left.length === 0 ? 'cmd.mosaic.undo_done' : 'cmd.mosaic.undo_failed')
  const extra = { parse_mode: 'HTML', reply_markup: linkOnly(ctx, undo.link) }
  await ctx.editMessageText(text, extra).catch(() => ctx.replyWithHTML(text, extra))
}

mosaic.action('mosaic:undo', undoMosaic)

// "Exit" under previews sent before it was removed. The reply keyboard's
// "Done" is handled by scenes/index.js like every mode's.
mosaic.action('mosaic:exit', async (ctx) => {
  await ctx.answerCbQuery()
  if (ctx.session.scene) delete ctx.session.scene.mosaic
  await ctx.scene.leave()
  return replyAfterExit(ctx)
})

// mosaic:pack:<id> — a pack picked under "Mosaic only works with an emoji
// pack"; mosaic:enter:<id> — "Mosaic" in that pack's menu. Selects the pack
// and starts the mosaic in one tap (exported for bot/commands.js; the mode
// isn't on when these are shown).
const pickPack = async (ctx) => {
  const stickerSet = await ctx.db.StickerSet.findById(ctx.match[1]).catch(() => null)
  if (!stickerSet || stickerSet.deleted || stickerSet.packType !== 'custom_emoji') {
    return ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.not_found')).catch(() => {})
  }
  if (!await canAddMosaic(ctx, stickerSet)) {
    return ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.not_owner')).catch(() => {})
  }
  await ctx.answerCbQuery().catch(() => {})
  // The list is answered: the mode's own message comes next. A pack menu stays.
  if (ctx.match[0].startsWith('mosaic:pack:')) await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {})
  ctx.session.userInfo.stickerSet = stickerSet
  return ctx.scene.enter('mosaic')
}

// --- Text handler for custom size ---

// Other text goes on to the guard, which asks for a photo again.
mosaic.on('text', async (ctx, next) => {
  if (!ctx.session.scene?.mosaic?.waitingCustom) return next()

  const text = ctx.message.text.trim()

  // Flexible parsing: 3x4, 3×4, 3*4, 3:4, 3 на 4, 3 by 4, 3 on 4
  const match = text.match(/^(\d+)\s*[x×*:]\s*(\d+)$/i) ||
                text.match(/^(\d+)\s+(?:на|by|on)\s+(\d+)$/i)

  if (!match) {
    return ctx.replyWithHTML(ctx.i18n.t('cmd.mosaic.custom_invalid'))
  }

  const rows = parseInt(match[1])
  const cols = parseInt(match[2])
  const total = rows * cols

  if (rows < 1 || rows > 10 || cols < 1 || cols > 10 || total < 2 || total > 50) {
    return ctx.replyWithHTML(ctx.i18n.t('cmd.mosaic.custom_invalid'))
  }

  const state = ctx.session.scene.mosaic
  if (total > state.freeSlots) {
    return ctx.replyWithHTML(ctx.i18n.t('cmd.mosaic.no_space', {
      freeSlots: state.freeSlots, total
    }))
  }

  return processMosaic(ctx, rows, cols)
})

mosaic.undo = undoMosaic
mosaic.pickPack = pickPack
// For scripts/test-mosaic-rate-limit.js.
mosaic._processMosaic = processMosaic

module.exports = mosaic
