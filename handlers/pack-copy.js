const Markup = require('telegraf/markup')
const { humanizeTelegramError, matchTelegramErrorReason } = require('../utils/telegram-error')
const stripBotSuffix = require('../utils/strip-bot-suffix')

// A pack link from someone else's pack starts the copy wizard. The copy keeps
// the source's type and asks only for a title (see scenes/pack-new.js).
const copyPack = async (ctx) => {
  if (!ctx.session.userInfo) ctx.session.userInfo = await ctx.db.User.getData(ctx.from)

  let getStickerSet
  let fetchError
  try {
    getStickerSet = await ctx.telegram.getStickerSet(ctx.match[2])
  } catch (err) {
    fetchError = err
  }

  if (getStickerSet && getStickerSet.stickers.length > 0) {
    return ctx.scene.enter('newPack', {
      copyPack: getStickerSet,
      newPack: {
        packType: getStickerSet.sticker_type,
        fillColor: !!getStickerSet.stickers[0].needs_repainting
      }
    })
  }

  // Surface the specific cause (rate-limited, pack deleted, etc.) when we
  // have a Telegram error to interpret; otherwise "pack not found".
  const errorText = fetchError && matchTelegramErrorReason(fetchError)
    ? humanizeTelegramError(ctx, fetchError)
    : ctx.i18n.t('callback.pack.answerCbQuer.not_found')

  await ctx.replyWithHTML(errorText, {
    reply_to_message_id: ctx.message?.message_id,
    allow_sending_without_reply: true
  })
}

// /copy and /restore wait for a pack: its link (the pack-link hears in
// bot/commands.js) or a sticker from it. They used to only ask for a link, and
// a sticker sent in answer went into the selected pack. A session mark, not a
// scene: the very next thing the user does consumes it, so nothing gets stuck.
const PROMPT_TTL_MS = 5 * 60 * 1000
const RESTORE_LIST_MAX = 8
const CANCEL = 'pack_prompt:cancel'

const cancelButton = (ctx) => Markup.callbackButton(ctx.i18n.t('scenes.btn.cancel'), CANCEL)
const myPacksButton = (ctx) => Markup.callbackButton(ctx.i18n.t('cmd.start.commands.packs'), 'packs:0')

// /restore also lists the hidden packs: one of them is nearly always the one
// meant, and its menu has "Bring back".
const askForPack = (mode) => async (ctx) => {
  ctx.session.packPrompt = { mode, at: Date.now() }

  if (mode === 'copy') {
    return ctx.replyWithHTML(ctx.i18n.t('cmd.copy'), {
      reply_markup: Markup.inlineKeyboard([cancelButton(ctx)])
    })
  }

  const hidden = await ctx.db.StickerSet.find({
    owner: ctx.session.userInfo.id,
    create: true,
    deleted: { $ne: true },
    hide: true
  }).sort({ updatedAt: -1 }).limit(RESTORE_LIST_MAX).select({ title: 1 }).lean()

  const keyboard = hidden.map((pack) => [Markup.callbackButton(stripBotSuffix(pack.title), `set_pack:${pack._id}`)])
  keyboard.push([myPacksButton(ctx), cancelButton(ctx)])

  return ctx.replyWithHTML(ctx.i18n.t(hidden.length ? 'cmd.restore_pick' : 'cmd.restore'), {
    reply_markup: Markup.inlineKeyboard(keyboard)
  })
}

// The pack a sticker or a custom emoji comes from: its name, null when it is
// from no pack, undefined when the message is neither.
const setNameOf = async (ctx) => {
  const message = ctx.message
  if (message.sticker) return message.sticker.set_name || null
  const entity = message.entities?.[0]
  if (entity?.type === 'custom_emoji' && entity.offset === 0) {
    const [sticker] = await ctx.telegram.callApi('getCustomEmojiStickers', { custom_emoji_ids: [entity.custom_emoji_id] }).catch(() => [])
    return sticker?.set_name || null
  }
  return undefined
}

/**
 * Mounted behind the scene guard (bot/commands.js), before the commands, so
 * it sees the user's next step whatever it is. A sticker answers the
 * question; anything else (a command, a button, a photo) means the user moved
 * on, and the mark goes. A link needs no mark: the pack-link handlers take it
 * anyway.
 *
 * @param {Function} restorePack handlers/pack-restore.js
 */
const watch = (restorePack) => async (ctx, next) => {
  if (ctx.chat?.type !== 'private') return next()

  if (ctx.callbackQuery?.data === CANCEL) {
    ctx.session.packPrompt = null
    await ctx.answerCbQuery().catch(() => {})
    return ctx.deleteMessage().catch(() => ctx.editMessageReplyMarkup().catch(() => {}))
  }

  const prompt = ctx.session.packPrompt
  if (!prompt) return next()
  if (!ctx.message || Date.now() - prompt.at > PROMPT_TTL_MS) {
    ctx.session.packPrompt = null
    return next()
  }

  const name = await setNameOf(ctx)
  if (name === undefined) {
    ctx.session.packPrompt = null
    return next()
  }

  if (!name) {
    prompt.at = Date.now()
    return ctx.replyWithHTML(ctx.i18n.t('scenes.packAbout.no_pack'), {
      reply_to_message_id: ctx.message.message_id,
      allow_sending_without_reply: true,
      reply_markup: Markup.inlineKeyboard([cancelButton(ctx)])
    })
  }

  ctx.session.packPrompt = null
  ctx.match = [null, 'addstickers', name]
  // As with a link: the user's own pack is restored, anyone else's copied.
  if (prompt.mode === 'restore') return restorePack(ctx, () => copyPack(ctx))
  return copyPack(ctx)
}

module.exports = copyPack
module.exports.askForPack = askForPack
module.exports.watch = watch
