// All bot commands, actions, and hears. Preserves the exact registration
// order from the original bot.js — order matters for the
// addstickers/addemoji restore→copy chain and for /start payload routing.
const Composer = require('telegraf/composer')
const sendStickerAsDocument = require('../utils/send-sticker-as-document')
const escapeHTML = require('../utils/html-escape')
const autoPackTitle = require('../utils/auto-pack-title')
const { selectPack, flushPendingStickers } = require('../handlers/sticker')
const { sendPackMenu, actions: packMenuActions } = require('../handlers/pack-menu')
const { formatOwnerPacks } = require('../utils/owner-packs')

// Pack links: `t.me/addstickers/<name>` or `t.me/addemoji/<name>`. `[^\s/?#]+`
// stops at whitespace and URL punctuation — `(.*)` used to swallow
// "?startapp=1" or trailing words into the set name.
const PACK_LINK_RE = /(addstickers|addemoji)\/([^\s/?#]+)/

module.exports = (bot, privateMessage, {
  handlers,
  privacyHtml,
  db,
  scenes
}) => {
  const {
    handleStats,
    handlePing,
    handleStart,
    handleStickerLink,
    handleHelp,
    handleDonate,
    handleSticker,
    handleDeleteSticker,
    handleRestoreSticker,
    handlePacks,
    handleSelectPack,
    handleSelectGroupPack,
    handleHidePack,
    handleRestorePack,
    handleBoostPack,
    handleCatalog,
    handleCopyPack,
    handleCoedit,
    handleLanguage,
    handleEmoji,
    handleStickerUpdate,
    handleInlineQuery,
    handleGroupSettings
  } = handlers

  // --- Admin-only /json dump ---
  // Used to be public; now gated to the main admin to avoid leaking arbitrary
  // message payloads (forwarded chats can carry sensitive content).
  bot.command('json', Composer.privateChat((ctx) => {
    if (ctx.config.mainAdminId !== ctx.from.id) return
    // Reply to any message with /json to dump THAT message — debug aid for
    // "why didn't the bot accept this file" reports (mime_type, subtypes).
    const target = ctx.message.reply_to_message || ctx.message
    // The dump goes inside <code> with parse_mode HTML — any '<' or '&' in the
    // payload (a forwarded chat title, a caption) would break entity parsing and
    // the admin would get nothing at all.
    return ctx.replyWithHTML('<code>' + escapeHTML(JSON.stringify(target, null, 2)) + '</code>')
  }))

  // The Stars are already taken when this arrives, so it goes before the scenes:
  // a scene with a catch-all on('message') would swallow it and credit nothing.
  bot.on('successful_payment', handleDonate.onSuccessfulPayment)

  // Scenes (Stage) mount — must come before any composer that uses ctx.scene.enter.
  // The guard right behind it catches what the current scene didn't handle.
  bot.use(scenes)
  bot.use(scenes.guard)

  // Admin panel + news-channel onboarding
  privateMessage.use(require('../handlers/admin'))
  privateMessage.use(require('../handlers/news-channel'))

  bot.use(handleStats)
  bot.use(handlePing)

  // --- /start and its payloads ---
  // One router. There used to be three /start handlers in different files, and
  // their registration order decided which one answered.
  const startRoutes = {
    inline_pack: (ctx) => {
      ctx.state.type = 'inline'
      return handlePacks(ctx)
    },
    pack: handlePacks,
    packs: handlePacks,
    donate: (ctx) => ctx.scene.enter('donate'),
    boost: (ctx) => ctx.scene.enter('donate'),
    // Without a configured catalog the URL buttons would be rejected.
    catalog: (ctx) => (ctx.config.catalogUrl ? handleCatalog(ctx) : handleStart(ctx))
  }

  // "Add to my pack" from the catalog (handlers/sticker-link.js). A payload
  // that only looks like one gets the welcome screen, as any unknown one does.
  const openStickerLink = handleStickerLink(handleStart)

  bot.start((ctx) => {
    const payload = ctx.startPayload || ''
    if (/^s_./.test(payload)) return handleSelectPack(ctx)
    if (/^[ab]_./.test(payload)) return openStickerLink(ctx)
    return (startRoutes[payload] || handleStart)(ctx)
  })

  // Bot added to a new group → run start flow
  bot.on('new_chat_members', (ctx, next) => {
    if (ctx.message.new_chat_members.find((m) => m.id === ctx.botInfo.id)) {
      return handleStart(ctx, next)
    }
    return next()
  })

  // Pack navigation
  privateMessage.command('help', handleHelp)
  privateMessage.command('group', handleStart.addToGroup)
  bot.command('packs', handlePacks)
  bot.command('pack', handleSelectGroupPack)
  bot.use(handleGroupSettings)

  privateMessage.action(/^packs:/, handlePacks)

  // Support / legal
  privateMessage.command('paysupport', (ctx) => ctx.replyWithHTML(ctx.i18n.t('cmd.paysupport')))
  privateMessage.command('privacy', (ctx) => ctx.replyWithHTML(privacyHtml))

  // Pack link handler chain: restore (if owner) → copy (if not owner).
  // Both hears use the same regex; handleRestorePack calls next() when the
  // pack isn't owned, which lets handleCopyPack fire.
  privateMessage.hears(PACK_LINK_RE, handleRestorePack)

  privateMessage.command('report', (ctx) => ctx.replyWithHTML(ctx.i18n.t('cmd.report')))
  // Anchored: an unanchored /\/new/ also matched pack links that merely contain
  // "/new" (t.me/addstickers/newyear_by_X) and hijacked the copy flow.
  // The optional tail keeps `/new fill` / `/new adaptive` working.
  privateMessage.hears(/^\/new(@\w+)?(?:\s+.*)?$/, (ctx) => ctx.scene.enter('newPack'))
  privateMessage.action(/new_pack:(.*)/, async (ctx) => {
    const packType = ctx.match[1]
    // Pass the seed through scene state instead of pre-writing session.scene:
    // newPack.enter rebuilds its state from ctx.scene.state on every enter, so
    // an abandoned wizard can't leak `inline: true` into the next /new.
    // From a /packs tab the type is already known, so the wizard doesn't ask it.
    let state = {}
    if (packType === 'inline') state = { newPack: { inline: true, packType: 'regular' } }
    else if (['regular', 'custom_emoji'].includes(packType)) state = { newPack: { packType } }
    // Scene sends its own new-pack banner below (reply keyboards can't
    // attach via editMessageMedia, so we don't swap the /start message —
    // user keeps their welcome banner in history + sees the scene flow
    // as the next message).
    return ctx.scene.enter('newPack', state)
  })
  // The first file without a pack: one tap makes a pack named after the user
  // and adds the file (handlers/sticker.js holds it). The title can be changed
  // later from the pack menu.
  // With a pack id it's the next pack after a full one: "Cats" → "Cats 2".
  privateMessage.action(/^quick_pack:(regular|custom_emoji)(?::([a-f0-9]{24}))?$/, async (ctx) => {
    await ctx.answerCbQuery().catch(() => {})
    await ctx.editMessageReplyMarkup().catch(() => {})
    // A second tap while the first is still creating.
    if (Date.now() - (ctx.session.quickPackAt || 0) < 60 * 1000) return
    ctx.session.quickPackAt = Date.now()

    const packType = ctx.match[1]
    const full = ctx.match[2] && await ctx.db.StickerSet.findOne({ _id: ctx.match[2], owner: ctx.session.userInfo.id })
    const title = full
      ? await autoPackTitle.freeTitle(ctx, full.title, { next: true })
      : await autoPackTitle(ctx, packType)

    ctx.session.scene = { newPack: { packType, title, quick: true } }
    try {
      await ctx.scene.enter('newPackConfirm')
    } finally {
      ctx.session.quickPackAt = 0
    }
  })
  // "Where should this go?" — the pack picked becomes the selected one, so the
  // question doesn't come back, and the held files go into it.
  privateMessage.action(/^add_to:([a-f0-9]{24})$/, async (ctx) => {
    await ctx.answerCbQuery().catch(() => {})
    const pack = await ctx.db.StickerSet.findOne({
      _id: ctx.match[1],
      owner: ctx.session.userInfo.id,
      create: true,
      deleted: { $ne: true }
    })
    if (!pack) return ctx.replyWithHTML(ctx.i18n.t('callback.pack.answerCbQuer.not_found'))

    // The answer is the "Added to …" that follows; the question can go.
    await ctx.deleteMessage().catch(() => ctx.editMessageReplyMarkup().catch(() => {}))
    await selectPack(ctx, pack)
    if (!flushPendingStickers(ctx, pack)) return sendPackMenu(ctx, pack)
  })
  // Offered after a few stickers from one pack (handlers/sticker.js).
  privateMessage.action(/^copy_offer$/, async (ctx) => {
    await ctx.answerCbQuery().catch(() => {})
    await ctx.editMessageReplyMarkup().catch(() => {})
    const name = ctx.session.copyOfferName
    if (!name) return
    ctx.match = [null, 'addstickers', name]
    return handleCopyPack(ctx)
  })
  privateMessage.hears(PACK_LINK_RE, handleCopyPack)

  privateMessage.command('publish', (ctx) => ctx.scene.enter('catalogPublishNew'))
  // Anchored — an unanchored /publish/ swallowed catalog:publish:<id> and
  // catalog:unpublish:<id> (registered further down), so the pack-menu catalog
  // buttons never reached their scenes.
  privateMessage.action(/^publish$/, (ctx) => ctx.scene.enter('catalogPublishNew'))
  privateMessage.command('frame', (ctx) => ctx.scene.enter('packFrame'))
  privateMessage.action(/^(frame|set_frame)(?::([0-9a-f]{24}))?$/, (ctx) => ctx.scene.enter('packFrame', { packId: ctx.match[2] }))
  privateMessage.command('delete', (ctx) => ctx.scene.enter('deleteSticker'))
  privateMessage.action(/^delete_sticker$/, (ctx) => ctx.scene.enter('deleteSticker'))
  privateMessage.command('catalog', handleCatalog)
  privateMessage.action(/^(catalog|search_catalog)$/, handleCatalog)
  privateMessage.command('public', handleSelectPack)
  privateMessage.command('emoji', handleEmoji)
  privateMessage.command('copy', (ctx) => ctx.replyWithHTML(ctx.i18n.t('cmd.copy')))
  privateMessage.command('restore', (ctx) => ctx.replyWithHTML(ctx.i18n.t('cmd.restore')))
  privateMessage.command('original', (ctx) => ctx.scene.enter('originalSticker'))
  privateMessage.action(/^original$/, (ctx) => ctx.scene.enter('originalSticker'))
  privateMessage.command('about', (ctx) => ctx.scene.enter('packAbout'))
  privateMessage.action(/^(about|pack_about)$/, (ctx) => ctx.scene.enter('packAbout'))

  // Download-original — used by the /about scene's "Download original" button.
  // Tries to resend the stored original sticker directly; on any failure
  // (expired file_id, emoji/regular mismatch, etc.) re-uploads via URL as a
  // document. Never falls back to sendPhoto/sendVideo — Telegram rejects
  // sticker file_ids there with "can't use file of type Sticker as Photo".
  privateMessage.action(/^download_original$/, async (ctx) => {
    await ctx.answerCbQuery()

    const sticker = ctx.session?.lastStickerForDownload
    if (!sticker) {
      return ctx.replyWithHTML(ctx.i18n.t('scenes.original.error.not_found'))
    }

    // Query supports both new (original) and legacy (file) schema
    const stickerInfo = await db.Sticker.findOne({
      fileUniqueId: sticker.file_unique_id,
      $or: [
        { 'original.fileId': { $ne: null } },
        { 'file.file_id': { $ne: null } }
      ]
    })

    if (stickerInfo && stickerInfo.hasOriginal()) {
      const originalFileId = stickerInfo.getOriginalFileId()
      const originalFileUniqueId = stickerInfo.getOriginalFileUniqueId()

      try {
        await ctx.replyWithSticker(originalFileId, { caption: stickerInfo.emojis })
        return
      } catch (_) { /* fall through to document fallback */ }

      await sendStickerAsDocument(ctx, originalFileId, originalFileUniqueId)
      return
    }

    await sendStickerAsDocument(ctx, sticker.file_id, sticker.file_unique_id)
  })

  // Show-all-packs — companion to /about scene. Chunks responses to 70 packs
  // per message to stay under Telegram's message-length limit.
  privateMessage.action(/^show_all_packs$/, async (ctx) => {
    await ctx.answerCbQuery()

    const data = ctx.session?.showAllPacksData
    if (!data) return

    const packs = await db.StickerSet.find({
      ownerTelegramId: data.ownerId,
      _id: { $ne: data.excludeSetId }
    }).select('name public packType').limit(500).lean()

    // The first chunk was already shown by the /about reply; send the rest.
    const chunks = formatOwnerPacks(ctx, packs, data.ownerId, data.chunkSize).slice(1)

    for (const chunk of chunks) {
      await ctx.replyWithHTML(chunk.join(', '), { disable_web_page_preview: true })
    }
  })

  // Media-edit scenes
  privateMessage.command('clear', (ctx) => ctx.scene.enter('photoClear'))
  privateMessage.command('round', (ctx) => ctx.scene.enter('videoRound'))
  privateMessage.command('mosaic', (ctx) => ctx.scene.enter('mosaic'))
  privateMessage.action(/^clear$/, (ctx) => ctx.scene.enter('photoClear'))
  privateMessage.action(/^catalog:publish:(.*)$/, (ctx) => ctx.scene.enter('catalogPublish'))
  privateMessage.action(/^catalog:unpublish:(.*)$/, (ctx) => ctx.scene.enter('catalogUnpublish'))

  // Language picker — private only. In a group every tap used to re-post the
  // group welcome banner, and the locale is a per-user setting anyway.
  bot.command('lang', Composer.privateChat(handleLanguage))
  bot.action(/^set_language:(.*)$/, Composer.privateChat(handleLanguage))

  privateMessage.action(/delete_pack:(.*)/, (ctx) => ctx.scene.enter('packDelete'))

  privateMessage.action('mosaic:enter', (ctx) => {
    ctx.answerCbQuery().catch(() => {})
    return ctx.scene.enter('mosaic')
  })

  // Donate (Stars) + boost + coedit
  bot.use(handleDonate)
  privateMessage.use(handleBoostPack)
  privateMessage.use(packMenuActions)
  privateMessage.use(handleCoedit)

  // Inline queries (packs or GIFs)
  bot.use(handleInlineQuery)

  // Pack management callbacks
  privateMessage.action(/(set_pack):(.*)/, handlePacks)
  privateMessage.action(/(hide_pack):(.*)/, handleHidePack)
  privateMessage.action(/(rename_pack):(.*)/, (ctx) => ctx.scene.enter('packRename'))
  privateMessage.action(/(delete_sticker):(.*)/, handleDeleteSticker)
  privateMessage.action(/(restore_sticker):(.*)/, handleRestoreSticker)

  // /ss — quote-reply style sticker creation (works in groups too)
  bot.command('ss', handleSticker)

  // Sticker detection in private chats (images, videos, video notes, etc.)
  privateMessage.on(['sticker', 'document', 'photo', 'video', 'video_note'], handleSticker)
  privateMessage.on('message', (ctx, next) => {
    if (ctx.message && ctx.message.entities && ctx.message.entities[0] && ctx.message.entities[0].type === 'custom_emoji') {
      return handleSticker(ctx, next)
    }
    return next()
  })
  privateMessage.action(/^add_sticker$/, handleSticker)

  // Sticker metadata updates (emoji suffix edit). These listen for free-form
  // text and must be registered BEFORE bot.use(privateMessage) so the
  // composer is fully populated at mount time.
  privateMessage.on('text', handleStickerUpdate)
  privateMessage.on('message', handleStart.hint)

  // Mount privateMessage only after every handler is attached
  bot.use(privateMessage)
}
