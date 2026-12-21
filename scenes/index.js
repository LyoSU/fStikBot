const Stage = require('telegraf/stage')
const Markup = require('telegraf/markup')
const I18n = require('telegraf-i18n')
const metrics = require('../utils/metrics')
const { countExit } = require('../utils/wizard-steps')
const { replyAfterExit, clearKeyboard } = require('../utils/scene-exit')
const { getSessionKey, sceneMarker } = require('../bot/session-store')
const { settleQuestion, ask } = require('../utils/wizard-question')

const { match } = I18n

const broadcast = require('./broadcast')
const sceneNewPack = require('./pack-new')
const deleteSticker = require('./sticker-delete')
const packEdit = require('./admin-pack')
const adminPackBulkDelete = require('./admin-pack-bulk-delete')
const photoClear = require('./photo-clear')
const videoRound = require('./video-round')
const packCatalog = require('./pack-catalog')
const packFrame = require('./pack-frame')
const packRename = require('./pack-rename')
const packDelete = require('./pack-delete')
const packAbout = require('./pack-about')
const donate = require('./donate')
const mosaic = require('./mosaic')

const stage = new Stage([].concat(
  sceneNewPack,
  deleteSticker,
  broadcast,
  packEdit,
  adminPackBulkDelete,
  photoClear,
  videoRound,
  packCatalog,
  packFrame,
  packRename,
  packDelete,
  packAbout,
  donate,
  mosaic
))

// Tool modes take one item after another and stay on until cancelled. Left
// open, the next sticker sent later went to a mode the user had forgotten:
// under /delete it was deleted at once. These now switch off after a stretch
// with no activity; every update inside the mode restarts the clock.
const IDLE_TTL = {
  deleteSticker: 5 * 60,
  packAbout: 15 * 60,
  photoClear: 15 * 60,
  videoRound: 15 * 60,
  mosaic: 15 * 60
}
const SCENE_COMMAND = {
  deleteSticker: '/delete',
  packAbout: '/about',
  photoClear: '/clear',
  videoRound: '/round',
  mosaic: '/mosaic'
}
for (const [id, ttl] of Object.entries(IDLE_TTL)) stage.scenes.get(id).ttl = ttl

const nowSeconds = () => Math.floor(Date.now() / 1000)

const leaveScene = async (ctx) => {
  // A wizard's open question loses its buttons with the wizard.
  await settleQuestion(ctx)
  ctx.session.scene = null
  await ctx.scene.leave()
}

// Modes that never show a reply keyboard: leaving them has nothing to clear.
// The wizards ask with buttons under the question (utils/wizard-question.js);
// the tool modes (/delete, /about, /clear, /round, /mosaic) keep a reply "Done".
const INLINE_ONLY_SCENE = /^(catalog|newPack|packRename|packFrame|packDelete)/
const NO_REPLY_KEYBOARD = /^(donate|broadcast|admin)/
const hasReplyKeyboard = (id) => !!id && !INLINE_ONLY_SCENE.test(id) && !NO_REPLY_KEYBOARD.test(id)

// A wizard's button whose step is over: the wizard ended (a restart, a
// command, Cancel) or moved on to another step.
const WIZARD_CALLBACK = /^wiz:/
// Its buttons go too — unless the message is the question tapped last, which
// may have just become the answer (a pack card, "Deleted") and keeps its own.
const staleButton = async (ctx) => {
  await ctx.answerCbQuery(ctx.i18n.t('scenes.stale')).catch(() => {})
  const tapped = ctx.callbackQuery?.message?.message_id
  if (tapped && tapped === ctx.session?.takenQuestionId) return
  return ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {})
}

// A mode opened from a pack card returns to that card when cancelled.
const PACK_OF_SCENE = {
  packRename: (ctx) => ctx.session.scene?.rename?.id,
  packDelete: (ctx) => ctx.session.scene?.data?.id,
  packFrame: (ctx) => ctx.scene.state?.packId,
  ...Object.fromEntries(['catalogPublish', 'catalogEnterDescription', 'catalogSelectLanguage', 'catalogPublishConfirm']
    .map((id) => [id, (ctx) => ctx.session.scene?.publish?.stickerSet?._id]))
}

const cardToReturnTo = (ctx) => {
  const id = ctx.scene?.current?.id
  return (PACK_OF_SCENE[id] && PACK_OF_SCENE[id](ctx)) || null
}

// The answer to "Cancel"/"Done": the pack card the mode came from, or a line
// saying where the next file goes. Either way the mode's keyboard goes. There
// used to be a bare "Cancelled".
// inPlace: Cancel was tapped under the question, which was asked in the card
// itself (utils/scene-exit.js askOnCard): it turns back into the card.
const backFromScene = async (ctx, packId, { keyboard = true, inPlace = false, ...extra } = {}) => {
  if (packId) {
    const pack = await ctx.db.StickerSet.findById(packId).catch(() => null)
    // Not a pack made elsewhere (catalog only): it has no menu.
    if (pack && !pack.deleted && !pack.thirdParty) {
      if (keyboard) await clearKeyboard(ctx)
      // Required here: handlers/pack-menu.js pulls in half the bot.
      const { sendPackMenu, editPackMenu } = require('../handlers/pack-menu')
      return inPlace ? editPackMenu(ctx, pack) : sendPackMenu(ctx, pack)
    }
  }
  return replyAfterExit(ctx, extra)
}

// Left by a command or a button under another message: whatever answers that
// is the next message, so the keyboard just goes, without a word.
const leaveSilently = async (ctx) => {
  const id = ctx.scene.current?.id
  countExit(ctx, 'left')
  await leaveScene(ctx)
  if (ctx.chat?.type === 'private' && hasReplyKeyboard(id)) await clearKeyboard(ctx)
}

const isCommandMessage = (ctx) => {
  const entity = ctx.message?.entities?.[0]
  return entity?.type === 'bot_command' && entity.offset === 0
}

const replyToMessage = (ctx) => ({
  reply_to_message_id: ctx.message.message_id,
  allow_sending_without_reply: true
})

// One tap back into a mode that switched off or was reset, under the notice
// that says so: it used to ask to type the command again. The labels are the
// modes' own names from the main menu. A pack wizard (rename, shape, delete,
// catalog) goes back to the list of packs; the admin ones have no button.
const RESTART_LABEL = {
  deleteSticker: 'cmd.start.commands.delete',
  packAbout: 'cmd.start.commands.original',
  photoClear: 'cmd.start.commands.clear',
  videoRound: 'cmd.start.commands.round',
  mosaic: 'callback.pack.btn.mosaic',
  newPack: 'cmd.start.commands.new',
  donate: 'cmd.start.commands.donate'
}
const restartButton = (ctx, sceneId) => {
  if (/^(broadcast|admin)/.test(sceneId)) return null
  const target = /^newPack/.test(sceneId) ? 'newPack' : sceneId
  if (RESTART_LABEL[target]) return Markup.callbackButton(ctx.i18n.t(RESTART_LABEL[target]), `scene:enter:${target}`)
  return Markup.callbackButton(ctx.i18n.t('cmd.start.commands.packs'), 'packs:null')
}

// The notice that a mode is off, with the button back into it. A message
// carries one keyboard: the mode's reply "Done", if it had one, goes first
// without a word. A wizard never showed one, so there is nothing to clear.
const replyModeOff = async (ctx, sceneId, text) => {
  const button = restartButton(ctx, sceneId)
  if (!button) return ctx.replyWithHTML(text, { ...replyToMessage(ctx), reply_markup: { remove_keyboard: true } })
  if (hasReplyKeyboard(sceneId)) await clearKeyboard(ctx)
  return ctx.replyWithHTML(text, {
    ...replyToMessage(ctx),
    ...Markup.inlineKeyboard([[button]]).extra()
  })
}

// A restart (deploy, crash) wipes the in-memory sessions, while the mode's
// keyboard stays on screen: a photo sent under /clear's "Done" went into the
// pack as a sticker. The first update of a fresh session reads which mode
// was on (utils/scene-marker.js).
//
// Tool modes take one item after another and keep nothing in the session,
// so they simply go on. mosaic keeps its pack in session.scene and leaves
// without it, so it is reset like a wizard.
const RESTORABLE_SCENE = new Set(['deleteSticker', 'packAbout', 'photoClear', 'videoRound'])
// Where a reset wizard starts again: its command, or the pack card.
const restartCommand = (id) => {
  if (/^newPack/.test(id)) return '/new'
  if (id === 'mosaic' || id === 'donate') return `/${id}`
  if (/^(broadcast|admin)/.test(id)) return '/admin'
  return '/packs'
}

// An album comes as one update per item. When the first item is answered
// instead of handled (a reset wizard, a mode that has switched off), the rest
// must not go on to the pack either: they are taken without a word.
const ALBUM_HOLD_MS = 60 * 1000
const heldAlbums = new Map()
const albumKey = (ctx) => ctx.message?.media_group_id && `${ctx.chat.id}:${ctx.message.media_group_id}`
const holdAlbum = (ctx) => {
  const key = albumKey(ctx)
  if (!key) return
  const now = Date.now()
  for (const [k, at] of heldAlbums) if (now - at > ALBUM_HOLD_MS) heldAlbums.delete(k)
  heldAlbums.set(key, now)
}
const albumHeld = (ctx) => {
  const key = albumKey(ctx)
  const at = key && heldAlbums.get(key)
  return !!at && Date.now() - at <= ALBUM_HOLD_MS
}

// A wizard's buttons, from before the restart.
const WIZARD_BUTTON = /^(wiz:|scene:cancel$)/
const resetText = (ctx, sceneId) => ctx.i18n.t('scenes.reset', { command: restartCommand(sceneId) })

stage.use(async (ctx, next) => {
  if (ctx.chat?.type !== 'private' || !(ctx.message || ctx.callbackQuery)) return next()
  const marker = await sceneMarker.load(getSessionKey(ctx), ctx.session)
  if (marker && !ctx.session.__scenes?.current && stage.scenes.has(marker.current)) {
    // A mode whose deadline passed while the bot was down is restored as
    // expired: the expiry handler below answers, as without a restart.
    if (RESTORABLE_SCENE.has(marker.current)) {
      ctx.session.__scenes = { current: marker.current, expires: marker.expires }
      return next()
    }
    metrics.track(`scene_reset_${marker.current}`)
    ctx.session.sceneReset = marker.current
  }

  // A wizard's answers so far were in the session and are gone. Its next
  // step can't be guessed (a typed title must not become a sticker search,
  // a photo must not go into a pack, a broadcast post must not become a
  // sticker): say so once, at the first message, and take the keyboard away.
  // A tap on the wizard's old buttons gets the same words as a toast and
  // leaves the notice for that message. The marker goes with the session
  // save (no scene now).
  const reset = ctx.session.sceneReset
  if (!reset) return next()
  if (ctx.session.__scenes?.current) {
    // Another mode was opened since: it reads its own messages.
    delete ctx.session.sceneReset
    return next()
  }
  if (ctx.callbackQuery) {
    if (!WIZARD_BUTTON.test(ctx.callbackQuery.data || '')) return next()
    await ctx.answerCbQuery(resetText(ctx, reset).replace(/<[^>]*>/g, '')).catch(() => {})
    return ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {})
  }
  delete ctx.session.sceneReset
  if (isCommandMessage(ctx)) return next()
  holdAlbum(ctx)
  return replyModeOff(ctx, reset, resetText(ctx, reset))
})

// What a message that came after a tool mode had switched off was meant for,
// as one button under it. null: nothing to offer.
const offerAfterExpiry = (ctx, sceneId) => {
  const message = ctx.message
  if (sceneId === 'deleteSticker') {
    const sticker = message.sticker
    const ours = !ctx.options?.username || sticker?.set_name?.endsWith(`_by_${ctx.options.username}`)
    // delete_offer deletes it from the pack the replied-to sticker is in.
    return sticker && ours && {
      text: 'scenes.offer_delete',
      button: Markup.callbackButton(ctx.i18n.t('scenes.offer_delete_btn'), `delete_offer:${sticker.file_unique_id}`)
    }
  }
  if (sceneId === 'photoClear') {
    // clear_offer reads the photo from the message the offer replies to, only.
    return photoClear.resolveSource(message) && {
      text: 'scenes.offer_clear',
      button: Markup.callbackButton(ctx.i18n.t('scenes.offer_clear_btn'), 'clear_offer')
    }
  }
  if (sceneId === 'videoRound') {
    return videoRound.videoOf(message) && {
      text: 'scenes.offer_round',
      button: Markup.callbackButton(ctx.i18n.t('scenes.offer_round_btn'), 'round_make')
    }
  }
  return null
}

// Runs before telegraf reads the scene: its getter drops an expired scene
// without a word, and the message would then be handled as if no mode had
// been on. The user still sees the mode's keyboard, so don't act on the
// message — it was meant for the mode. When it fits what the mode did, offer
// that in one button; else say the mode ended.
// The rest of an album whose first item was answered instead of handled.
stage.use((ctx, next) => {
  if (ctx.chat?.type === 'private' && albumHeld(ctx)) return
  return next()
})

stage.use(async (ctx, next) => {
  const raw = ctx.session?.__scenes
  const ttl = IDLE_TTL[raw?.current]
  if (!ttl) return next()

  if (raw.expires && raw.expires < nowSeconds()) {
    const sceneId = raw.current
    const message = ctx.chat?.type === 'private' && !isCommandMessage(ctx) && ctx.message

    // /about only reads: what it can answer, it answers, and stays on — a
    // card given while the mode ended silently left the next sticker to be
    // copied into the pack.
    if (sceneId === 'packAbout' && packAbout.answers(message)) {
      raw.expires = nowSeconds() + ttl
      return next()
    }

    delete ctx.session.__scenes
    ctx.session.scene = null
    if (!message) return next()
    holdAlbum(ctx)

    // A message carries one keyboard: the offer's button wins, the old
    // mode's keyboard goes without a word.
    const offer = offerAfterExpiry(ctx, sceneId)
    if (offer) {
      await clearKeyboard(ctx)
      return ctx.replyWithHTML(ctx.i18n.t(offer.text), {
        ...replyToMessage(ctx),
        ...Markup.inlineKeyboard([[offer.button]]).extra()
      })
    }

    return replyModeOff(ctx, sceneId, ctx.i18n.t('scenes.expired', { command: SCENE_COMMAND[sceneId] }))
  }

  raw.expires = nowSeconds() + ttl
  return next()
})

stage.use((ctx, next) => {
  if (!ctx.session.scene) ctx.session.scene = {}
  return next()
})

const exitScene = async (ctx) => {
  const packId = cardToReturnTo(ctx)
  const keyboard = hasReplyKeyboard(ctx.scene.current?.id)
  await leaveScene(ctx)
  return backFromScene(ctx, packId, { keyboard })
}

stage.hears(/^\/cancel(@\w+)?$/, exitScene)

// "Done"/"Cancel" are ordinary words ("Готово"): as plain text they only end
// a running mode in private chat. Elsewhere they are someone's message — in a
// group the reply would be spam showing their pack, and inside a scene that
// doesn't run they mean nothing.
stage.hears([match('scenes.btn.cancel'), match('scenes.btn.done')], async (ctx, next) => {
  if (ctx.chat?.type !== 'private' || !ctx.scene.current) return next()
  return exitScene(ctx)
})

// A wizard's buttons work only under the question asked last: one under an
// older question (an earlier step, another pack's wizard, a wizard from before
// a restart) would act on what the session holds now — "Delete" under pack
// A's question deleted pack B.
const isCurrentQuestion = (ctx) => {
  const asked = ctx.session.scene?.askId
  return !!asked && ctx.callbackQuery.message?.message_id === asked
}
stage.use((ctx, next) => {
  if (ctx.scene.current && WIZARD_CALLBACK.test(ctx.callbackQuery?.data || '') && !isCurrentQuestion(ctx)) {
    return staleButton(ctx)
  }
  return next()
})

// Cancel sits under a wizard's question and under what the wizard says next
// (an error, "unexpected"): one under a message older than the question
// belongs to an earlier mode. Tool modes leave by their reply "Done" and
// never carry an inline Cancel.
const staleCancel = (ctx) => {
  const id = ctx.scene.current?.id
  if (!id || hasReplyKeyboard(id)) return true
  const asked = ctx.session.scene?.askId
  const tapped = ctx.callbackQuery.message?.message_id
  return !!asked && !!tapped && tapped < asked
}

// An inline "Done"/"Cancel" for inline-only scenes (the wizards, the catalog
// flow). Under a question of a mode that has already ended it does nothing.
stage.action('scene:cancel', async (ctx) => {
  if (staleCancel(ctx)) return staleButton(ctx)
  countExit(ctx, 'cancel')
  // Read the scene before any await: a second update from the same user
  // (a double tap, a message) can end it meanwhile.
  const packId = cardToReturnTo(ctx)
  const keyboard = hasReplyKeyboard(ctx.scene.current.id)
  const asked = ctx.session.scene?.askId
  const inPlace = !!packId && !!asked && ctx.callbackQuery.message?.message_id === asked
  // The question turns back into the card: its buttons are replaced, not
  // stripped first.
  if (inPlace) ctx.session.scene.askId = null
  await ctx.answerCbQuery().catch(() => {})
  await leaveScene(ctx)
  if (ctx.callbackQuery.message?.message_id !== asked) await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {})
  return backFromScene(ctx, packId, { keyboard, inPlace })
})

// Any command abandons the running scene and is then handled as usual. This
// was a hand-kept list of command names that had already drifted from the
// commands that exist.
stage.use(async (ctx, next) => {
  const entity = ctx.message?.entities?.[0]
  if (entity?.type === 'bot_command' && entity.offset === 0 && ctx.scene.current) {
    await leaveSilently(ctx)
  }
  return next()
})

// The button under "mode switched off" / "step was reset" (replyModeOff).
// Like a command, it ends whatever mode is on now, then enters its own.
stage.action(/^scene:enter:(\w+)$/, async (ctx) => {
  const id = ctx.match[1]
  if (ctx.chat?.type !== 'private' || !RESTART_LABEL[id]) return ctx.answerCbQuery().catch(() => {})
  if (ctx.scene.current) await leaveSilently(ctx)
  // One tap, one mode: the notice keeps its words, not the button.
  await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {})
  await ctx.scene.enter(id)
  // Some modes answer the tap themselves; a second answer just fails.
  return ctx.answerCbQuery().catch(() => {})
})

// Buttons that work the same inside a scene, so pressing one doesn't abandon it
// — including the ones scenes put on their own results (/about's download and
// "all packs", /clear's and /round's "Add to pack").
const SCENE_SAFE_CALLBACK = /^(scene:cancel|delete_sticker|delete_offer|album_undo|restore_sticker|donate:buy|news:close|add_sticker|download_original|show_all_packs|about_file|about_packs|pack_boosted)(:|$)/

// "Buy a boost" under a copy's paid type change goes to /donate, another mode,
// and the copy wizard's state went with the old one: after paying, the pack
// link had to be sent again. What it needs to come back is kept (the source
// by name, not the whole set) for copy:resume below.
const PENDING_COPY_TTL_MS = 60 * 60 * 1000
const keepCopyForTopUp = (ctx) => {
  const { newPack, copyPack } = ctx.session.scene || {}
  if (ctx.scene.current?.id !== 'newPackCopyPay' || !/^donate:topup/.test(ctx.callbackQuery.data || '')) return
  if (!newPack || !copyPack?.name) return
  ctx.session.pendingCopy = { name: copyPack.name, newPack: { ...newPack }, at: Date.now() }
}

// Back to the paid type change, with the source read again. To be offered
// once the top-up is paid (handlers/donate.js).
stage.action('copy:resume', async (ctx) => {
  const pending = ctx.session.pendingCopy
  delete ctx.session.pendingCopy
  if (ctx.chat?.type !== 'private' || !pending || Date.now() - pending.at > PENDING_COPY_TTL_MS) return staleButton(ctx)
  const copyPack = await ctx.telegram.getStickerSet(pending.name).catch(() => null)
  if (!copyPack?.stickers?.length) {
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {})
    return ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.not_found')).catch(() => {})
  }
  await ctx.answerCbQuery().catch(() => {})
  if (ctx.scene.current) await leaveSilently(ctx)
  ctx.session.scene = { newPack: pending.newPack, copyPack }
  // Another type than the source's: back to the pay question.
  return ctx.scene.enter(copyPack.sticker_type === pending.newPack.packType ? 'newPackTitle' : 'newPackCopyPay')
})

// Runs after the stage (see bot/commands.js): whatever the current scene didn't
// handle arrives here. Telegraf would pass it on to the global handlers while
// the scene stays active — a photo sent during /round went into the pack, and
// a menu button pressed during /new left the next message to be read as the
// pack title.
//
// What the scene didn't take gets the scene's own question again (a scene
// sets `scene.prompt = (ctx) => ({ text, extra })`), so the person sees what
// is expected right now; the message itself is never passed on.
stage.guard = async (ctx, next) => {
  if (ctx.chat?.type !== 'private') return next()
  // The current step would have taken it.
  if (WIZARD_CALLBACK.test(ctx.callbackQuery?.data || '')) return staleButton(ctx)
  if (!ctx.scene?.current) return next()

  if (ctx.callbackQuery) {
    // A button from another message: the user moved on.
    if (!SCENE_SAFE_CALLBACK.test(ctx.callbackQuery.data || '')) {
      keepCopyForTopUp(ctx)
      await leaveSilently(ctx)
    }
    return next()
  }

  if (!ctx.message || ctx.message.successful_payment) return next()

  const scene = ctx.scene.current
  metrics.track(`scene_hint_${scene.id}`)
  const replyTo = {
    reply_to_message_id: ctx.message.message_id,
    allow_sending_without_reply: true
  }

  const prompt = typeof scene.prompt === 'function' ? await scene.prompt(ctx) : null
  // A wizard's question asked again becomes the current one: the old copy
  // loses its buttons, the new one's work.
  if (prompt && INLINE_ONLY_SCENE.test(scene.id)) return ask(ctx, prompt.text, { ...replyTo, ...prompt.extra })
  if (prompt) return ctx.replyWithHTML(prompt.text, { ...replyTo, ...prompt.extra })

  // A wizard is inline-only: a reply keyboard would outlive it.
  const cancel = INLINE_ONLY_SCENE.test(scene.id)
    ? Markup.inlineKeyboard([[Markup.callbackButton(ctx.i18n.t('scenes.btn.cancel'), 'scene:cancel')]])
    : Markup.keyboard([[{ text: ctx.i18n.t('scenes.btn.cancel') }]]).resize()
  return ctx.replyWithHTML(ctx.i18n.t('scenes.unexpected'), { ...replyTo, reply_markup: cancel })
}

module.exports = stage
