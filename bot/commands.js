// All bot commands, actions, and hears. Preserves the exact registration
// order from the original bot.js — order matters for the
// addstickers/addemoji restore→copy chain and for /start payload routing.
const Composer = require('telegraf/composer')
const escapeHTML = require('../utils/html-escape')
const autoPackTitle = require('../utils/auto-pack-title')
const { selectPack, flushPendingStickers, showMorePacks } = require('../handlers/sticker')
const { sendPackMenu, actions: packMenuActions } = require('../handlers/pack-menu')
const packAbout = require('../scenes/pack-about')
const isServiceMessage = require('../utils/service-message')

// Pack links: `t.me/addstickers/<name>` or `t.me/addemoji/<name>`. `[^\s/?#]+`
// stops at whitespace and URL punctuation — `(.*)` used to swallow
// "?startapp=1" or trailing words into the set name.
const PACK_LINK_RE = /(addstickers|addemoji)\/([^\s/?#]+)/

module.exports = (bot, privateMessage, {
  handlers,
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

  // Service messages in a private chat (a pinned message, new wallpaper, the
  // auto-delete timer): nothing was asked, so nothing is answered. They used
  // to get the "send a photo" hint, or a mode's question.
  bot.use((ctx, next) => {
    if (ctx.chat?.type === 'private' && isServiceMessage(ctx.message)) return
    return next()
  })

  // Scenes (Stage) mount — must come before any composer that uses ctx.scene.enter.
  // The guard right behind it catches what the current scene didn't handle.
  bot.use(scenes)
  bot.use(scenes.guard)
  // After /copy or /restore a sticker names the pack instead of being added
  // to the selected one. Sees the next update first, so any other step ends it.
  bot.use(handleCopyPack.watch(handleRestorePack))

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
  privateMessage.command('privacy', (ctx) => ctx.replyWithHTML(ctx.i18n.t('cmd.privacy'), { disable_web_page_preview: true }))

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
  privateMessage.action(/^add_to:more$/, showMorePacks)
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
  privateMessage.command('copy', handleCopyPack.askForPack('copy'))
  privateMessage.command('restore', handleCopyPack.askForPack('restore'))
  // /original and /about open one "About a sticker" mode (scenes/pack-about.js).
  privateMessage.command(['original', 'about'], (ctx) => ctx.scene.enter('packAbout'))
  privateMessage.action(/^(about|pack_about|original)$/, (ctx) => ctx.scene.enter('packAbout'))
  // The card's buttons; download_original and show_all_packs are the same
  // buttons under cards sent before they carried their data.
  privateMessage.action(/^(about_file|download_original)$/, (ctx) => packAbout.sendFile(ctx))
  privateMessage.action(/^about_packs:(\d+):(\d+)$/, (ctx) => packAbout.sendAllPacks(ctx))
  privateMessage.action(/^show_all_packs$/, (ctx) => ctx.answerCbQuery().catch(() => {}))

  // Media-edit scenes
  privateMessage.command('clear', (ctx) => ctx.scene.enter('photoClear'))
  privateMessage.command('round', (ctx) => ctx.scene.enter('videoRound'))
  privateMessage.command('mosaic', (ctx) => ctx.scene.enter('mosaic'))
  privateMessage.action(/^clear$/, (ctx) => ctx.scene.enter('photoClear'))
  // "Another variant" under a /clear result after the mode has ended.
  privateMessage.action(/^clear_retry:(\d+)$/, require('../scenes/photo-clear').retry)
  // The offers under a photo or video that came after /clear or /round had
  // switched off (scenes/index.js). Here, behind the scene guard: tapped
  // during another mode, they leave it first like any other button.
  privateMessage.action(/^clear_offer$/, require('../scenes/photo-clear').fromOffer)
  privateMessage.action(/^round_make$/, require('../scenes/video-round').fromReply)
  privateMessage.action(/^catalog:publish:(.*)$/, (ctx) => ctx.scene.enter('catalogPublish'))
  privateMessage.action(/^catalog:unpublish:(.*)$/, (ctx) => ctx.scene.enter('catalogUnpublish'))

  // Language picker — private only. In a group every tap used to re-post the
  // group welcome banner, and the locale is a per-user setting anyway.
  bot.command('lang', Composer.privateChat(handleLanguage))
  bot.action(/^set_language:(.*)$/, Composer.privateChat(handleLanguage))

  privateMessage.action(/delete_pack:(.*)/, (ctx) => ctx.scene.enter('packDelete'))

  // Pack menus sent before the button carried its pack.
  privateMessage.action('mosaic:enter', (ctx) => {
    ctx.answerCbQuery().catch(() => {})
    return ctx.scene.enter('mosaic')
  })
  // Undo and the 1-tap pack picks work after the mosaic mode has ended too.
  privateMessage.action('mosaic:undo', require('../scenes/mosaic').undo)
  privateMessage.action(/^mosaic:(?:pack|enter):([0-9a-f]{24})$/, require('../scenes/mosaic').pickPack)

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
  // The same, offered under a sticker sent after /delete had switched off:
  // only from the pack that sticker is in.
  privateMessage.action(/^(delete_offer):(.+)$/, handleDeleteSticker.offer)
  privateMessage.action(/(restore_sticker):(.*)/, handleRestoreSticker)
  privateMessage.action(/^album_undo:([0-9a-f]{16})$/, require('../handlers/album-undo'))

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
