const Stage = require('telegraf/stage')
const Markup = require('telegraf/markup')
const I18n = require('telegraf-i18n')
const metrics = require('../utils/metrics')
const { replyAfterExit, clearKeyboard } = require('../utils/scene-exit')
const { settleQuestion } = require('../utils/wizard-question')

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
const staleButton = async (ctx) => {
  await ctx.answerCbQuery(ctx.i18n.t('scenes.stale')).catch(() => {})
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
const backFromScene = async (ctx, packId, { keyboard = true, ...extra } = {}) => {
  if (packId) {
    const pack = await ctx.db.StickerSet.findById(packId).catch(() => null)
    if (pack && !pack.deleted) {
      if (keyboard) await clearKeyboard(ctx)
      // Required here: handlers/pack-menu.js pulls in half the bot.
      const { sendPackMenu } = require('../handlers/pack-menu')
      return sendPackMenu(ctx, pack)
    }
  }
  return replyAfterExit(ctx, extra)
}

// Left by a command or a button under another message: whatever answers that
// is the next message, so the keyboard just goes, without a word.
const leaveSilently = async (ctx) => {
  const id = ctx.scene.current?.id
  await leaveScene(ctx)
  if (ctx.chat?.type === 'private' && hasReplyKeyboard(id)) await clearKeyboard(ctx)
}

// Runs before telegraf reads the scene: its getter drops an expired scene
// without a word, and the message would then be handled as if no mode had
// been on. The user still sees the mode's keyboard, so say it ended and don't
// act on the message — it was meant for the mode.
stage.use(async (ctx, next) => {
  const raw = ctx.session?.__scenes
  const ttl = IDLE_TTL[raw?.current]
  if (!ttl) return next()

  if (raw.expires && raw.expires < nowSeconds()) {
    const command = SCENE_COMMAND[raw.current]
    delete ctx.session.__scenes
    ctx.session.scene = null
    const entity = ctx.message?.entities?.[0]
    const isCommand = entity?.type === 'bot_command' && entity.offset === 0
    if (ctx.chat?.type !== 'private' || !ctx.message || isCommand) return next()
    return ctx.replyWithHTML(ctx.i18n.t('scenes.expired', { command }), {
      reply_markup: { remove_keyboard: true },
      reply_to_message_id: ctx.message.message_id,
      allow_sending_without_reply: true
    })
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

// An inline "Done"/"Cancel" for inline-only scenes (the wizards, the catalog
// flow). Under a question of a mode that has already ended it does nothing.
stage.action('scene:cancel', async (ctx) => {
  if (!ctx.scene.current) return staleButton(ctx)
  await ctx.answerCbQuery().catch(() => {})
  const packId = cardToReturnTo(ctx)
  const keyboard = hasReplyKeyboard(ctx.scene.current.id)
  const asked = ctx.session.scene?.askId
  await leaveScene(ctx)
  if (ctx.callbackQuery.message?.message_id !== asked) await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {})
  return backFromScene(ctx, packId, { keyboard })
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

// Buttons that work the same inside a scene, so pressing one doesn't abandon it
// — including the ones scenes put on their own results (/about's download and
// "all packs", /clear's and /round's "Add to pack").
const SCENE_SAFE_CALLBACK = /^(scene:cancel|delete_sticker|restore_sticker|donate:buy|news:close|add_sticker|download_original|show_all_packs|about_file|about_packs|pack_boosted)(:|$)/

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
    if (!SCENE_SAFE_CALLBACK.test(ctx.callbackQuery.data || '')) await leaveSilently(ctx)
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
  if (prompt) return ctx.replyWithHTML(prompt.text, { ...replyTo, ...prompt.extra })

  // A wizard is inline-only: a reply keyboard would outlive it.
  const cancel = INLINE_ONLY_SCENE.test(scene.id)
    ? Markup.inlineKeyboard([[Markup.callbackButton(ctx.i18n.t('scenes.btn.cancel'), 'scene:cancel')]])
    : Markup.keyboard([[{ text: ctx.i18n.t('scenes.btn.cancel') }]]).resize()
  return ctx.replyWithHTML(ctx.i18n.t('scenes.unexpected'), { ...replyTo, reply_markup: cancel })
}

module.exports = stage
