const emojiRegex = require('emoji-regex')
const Markup = require('telegraf/markup')
const escapeHTML = require('../utils/html-escape')
const coedit = require('../utils/coedit')
const publicPackLimit = require('../utils/public-pack-limit')
const { stripBotSuffix } = require('../utils/auto-pack-title')
const { matchTelegramErrorReason } = require('../utils/telegram-error')
const telegramApi = require('../utils/telegram-api')

// How long after a sticker lands an emoji message without a remembered sticker
// still applies to the pack's last one.
const RECENT_STICKER_MS = 15 * 60 * 1000

// Why the emoji of `sticker` may not be changed (an i18n key), or null if it
// may. An editor may change any emoji in the pack; a contributor only the one
// of the sticker they just added themselves — not one the bot recognised as
// already in the pack, which someone else may have added. Edits in the shared
// demo pack count against its write limit.
const emojiRefusal = async (ctx, sticker) => {
  const access = await coedit.getAccess(ctx, { _id: sticker.stickerSet })
  const previous = ctx.session.previousSticker
  const allowed = coedit.can(access, 'emoji') || (
    access?.role === 'contributor' && previous?.own === true && String(previous.id) === String(sticker._id)
  )
  if (!allowed) return 'coedit.no_rights'
  if (access.role === 'public' && !publicPackLimit.take(ctx.from.id)) return 'ratelimit'
  return null
}

// "Done" for an emoji change: a 👌 on the person's own emoji message, the way
// people acknowledge each other. Text only if the chat won't take a reaction.
const ackEmoji = (ctx) => ctx.tg.callApi('setMessageReaction', {
  chat_id: ctx.message.chat.id,
  message_id: ctx.message.message_id,
  reaction: [{ type: 'emoji', emoji: '👌' }]
}).catch(() => ctx.replyWithHTML(ctx.i18n.t('cmd.emoji.done'), replyTo(ctx)))

// setStickerEmojiList said STICKERSET_INVALID. Telegram says that for a pack
// that is gone (deleted in @Stickers while our rows still list it), and also
// for a file_id of the pack the sticker was taken from, not this pack's copy
// (measured on the test bot 2026-12-08). The pack is read once more by name:
// `current` is its sticker list, null when Telegram has no such pack, and
// undefined when it could not be read.
// Replaced in tests.
const deps = { stickerSetExists: (name) => telegramApi.stickerSetExists(name) }

const readPack = async (ctx, sticker) => {
  const stickerSet = await ctx.db.StickerSet.findById(sticker.stickerSet).catch(() => null)
  if (!stickerSet) return { stickerSet: null }
  let current = await ctx.tg.getStickerSet(stickerSet.name)
    .catch((error) => (matchTelegramErrorReason(error) === 'pack_invalid' ? null : undefined))
  // The Bot API lists a pack deleted outside it for 15 more minutes
  // (utils/telegram-api.js stickerSetExists); MTProto knows at once.
  if (current && await deps.stickerSetExists(stickerSet.name).catch(() => null) === false) current = null
  return { stickerSet, current }
}

// The pack is gone: marked deleted, then the person is told so, with the way
// to another pack, instead of "something went wrong".
const packGone = async (ctx, stickerSet) => {
  ctx.session.previousSticker = null
  await ctx.db.StickerSet.updateOne({ _id: stickerSet._id }, { deleted: true, deletedAt: new Date() }).catch(() => {})
  if (coedit.idOf(ctx.session.userInfo?.stickerSet) === coedit.idOf(stickerSet)) ctx.session.userInfo.stickerSet = null

  return ctx.replyWithHTML(ctx.i18n.t('sticker.add.where.gone', {
    title: escapeHTML(stripBotSuffix(stickerSet.title || stickerSet.name))
  }), {
    ...replyTo(ctx),
    reply_markup: Markup.inlineKeyboard([[
      Markup.callbackButton(ctx.i18n.t('cmd.start.btn.new'), 'new_pack:null'),
      Markup.callbackButton(ctx.i18n.t('cmd.start.commands.packs'), 'packs:null')
    ]])
  })
}

const markStickerGone = async (ctx, sticker) => {
  sticker.deleted = true
  sticker.deletedAt = new Date()
  await sticker.save().catch(() => {})
  await ctx.db.StickerSet.contentChanged(sticker.stickerSet)
  ctx.session.previousSticker = null
}

const replyTo = (ctx) => ({
  reply_to_message_id: ctx.message.message_id,
  allow_sending_without_reply: true
})

// The sticker a replied-to result is about: its "Delete" button names it.
const repliedSticker = async (ctx) => {
  const { reply_to_message: message } = ctx.message
  if (!message || message.from?.id !== ctx.botInfo?.id) return null
  const button = (message.reply_markup?.inline_keyboard || []).flat()
    .find((b) => b.callback_data?.startsWith('delete_sticker:'))
  if (!button) return null
  const query = { fileUniqueId: button.callback_data.slice('delete_sticker:'.length), deleted: false }
  // A copied sticker keeps its id, so other packs can have it as well.
  const selected = ctx.session.userInfo?.stickerSet
  return (selected && await ctx.db.Sticker.findOne({ ...query, stickerSet: selected })) || ctx.db.Sticker.findOne(query)
}

module.exports = async (ctx, next) => {
  // In an inline pack any text captions the file just added — only one that
  // just landed: a message hours later is a message, not a caption.
  const previous = ctx.session.previousSticker
  const fresh = previous && Date.now() - (previous.at || 0) < RECENT_STICKER_MS
  if (fresh && ctx.session?.userInfo?.stickerSet?.inline) {
    if (ctx.message.text.startsWith('/')) {
      ctx.session.previousSticker = null
      return next()
    }

    const sticker = await ctx.db.Sticker.findById(ctx.session.previousSticker.id)

    if (sticker) {
      const refusal = await emojiRefusal(ctx, sticker)
      if (refusal) return ctx.replyWithHTML(ctx.i18n.t(refusal), replyTo(ctx))

      sticker.emojis = ctx.message.text
      await sticker.save()
      await ctx.db.StickerSet.contentChanged(sticker.stickerSet)

      ctx.session.previousSticker = null

      return ackEmoji(ctx)
    } else {
      return next()
    }
  } else if (ctx.session?.userInfo?.stickerSet?.inline) {
    return next()
  }

  if (
    ctx.message.text.match(/[a-zA-Zа-яА-Я]/)
  ) return next()

  // Text with no emoji at all (digits, punctuation, other scripts) is not an
  // emoji edit: checked before the sticker lookup, which costs a DB read and
  // often a getStickerSet.
  const emojis = ctx.message.text.match(emojiRegex())
  if (!emojis || emojis.length === 0) return next()

  // A reply to "Added" means that very sticker.
  let sticker = await repliedSticker(ctx)

  // Hours later an emoji is a message, not an edit.
  if (!sticker && fresh) {
    sticker = await ctx.db.Sticker.findById(ctx.session.previousSticker.id)

    // The delete button doesn't touch session.previousSticker, so after
    // "add → delete → send emoji" we used to hit Telegram with a dead file_id
    // (STICKER_ALREADY_DELETED). Fall through to the last sticker in the set.
    if (sticker?.deleted) {
      sticker = null
      ctx.session.previousSticker = null
    }
  }

  if (!sticker && ctx.session.userInfo.stickerSet) {
    const stickerSetInfo = await ctx.tg.getStickerSet(ctx.session.userInfo.stickerSet.name).catch(() => null) // STICKERSET_INVALID / deleted pack → caller handles null below

    if (!stickerSetInfo || stickerSetInfo.stickers.length < 1) {
      return next()
    }

    const stickerInfo = stickerSetInfo.stickers[stickerSetInfo.stickers.length - 1]

    sticker = await ctx.db.Sticker.findOne({
      stickerSet: ctx.session.userInfo.stickerSet,
      fileUniqueId: stickerInfo.file_unique_id,
      deleted: false
    })

    // Only a sticker that just landed. This fallback is what makes "send an
    // emoji for this sticker" work after a video conversion, which finishes
    // outside the session; without the limit a "❤️" sent hours later silently
    // re-emojied whatever sticker was last in the pack.
    if (!sticker || !(Date.now() - new Date(sticker.createdAt) < RECENT_STICKER_MS)) {
      return next()
    }
  } else if (!sticker) {
    return next()
  }

  // Bot API allows 1–20 emoji per sticker; more came back as a raw Telegram
  // error instead of just working.
  if (emojis.length > 20) emojis.length = 20

  const refusal = await emojiRefusal(ctx, sticker)
  if (refusal) return ctx.replyWithHTML(ctx.i18n.t(refusal), replyTo(ctx))

  let packInvalid = false
  let stickerGone = false
  const setEmoji = (fileId) => ctx.tg.callApi('setStickerEmojiList', {
    sticker: fileId,
    emoji_list: emojis
  }).catch(async (error) => {
    const description = error?.description || error?.message || ''
    console.error('setStickerEmojiList failed:', description)
    if (matchTelegramErrorReason(error) === 'pack_invalid') packInvalid = true

    // Telegram says the sticker is gone (removed via a client / @Stickers)
    // while our row still says deleted:false — sync so the next attempt
    // doesn't retarget the same ghost.
    if (/STICKER_ALREADY_DELETED|STICKER_INVALID/i.test(description)) {
      stickerGone = true
      await markStickerGone(ctx, sticker)
    }
  })

  let updateResult = await setEmoji(sticker.getFileId())
  let pack = null

  if (!updateResult && packInvalid) {
    pack = await readPack(ctx, sticker)
    const own = pack.current?.stickers?.find((s) => s.file_unique_id === sticker.fileUniqueId)
    if (own && own.file_id !== sticker.getFileId()) {
      packInvalid = false
      updateResult = await setEmoji(own.file_id)
      // The next change goes straight to the pack's own copy.
      if (updateResult) sticker.fileId = own.file_id
    }
  }

  if (updateResult) {
    sticker.emojis = emojis.join(' ')
    await sticker.save()
    await ctx.db.StickerSet.contentChanged(sticker.stickerSet)
    coedit.track(ctx.db, { _id: sticker.stickerSet }, ctx.from, 'emoji', { fileUniqueId: sticker.fileUniqueId })

    await ackEmoji(ctx)
  } else if (packInvalid && pack?.stickerSet && pack.current === null) {
    await packGone(ctx, pack.stickerSet)
  } else if (packInvalid && pack?.current?.stickers && !pack.current.stickers.some((s) => s.file_unique_id === sticker.fileUniqueId)) {
    // The pack is there, the sticker is not: removed in a Telegram app.
    await markStickerGone(ctx, sticker)
    await ctx.replyWithHTML(ctx.i18n.t('callback.sticker.error.not_found'), replyTo(ctx))
  } else if (stickerGone) {
    // Removed in a Telegram app after it was added here: the row is marked
    // above, and the person is told what happened, not "something went wrong"
    // (prod 2026-12-09: 51 of these a day).
    await ctx.replyWithHTML(ctx.i18n.t('callback.sticker.error.not_found'), replyTo(ctx))
  } else if (packInvalid && !pack?.stickerSet) {
    ctx.session.previousSticker = null
    await ctx.replyWithHTML(ctx.i18n.t('callback.pack.answerCbQuer.not_found'), replyTo(ctx))
  } else {
    await ctx.replyWithHTML(ctx.i18n.t('error.unknown'), {
      reply_to_message_id: ctx.message.message_id,
      allow_sending_without_reply: true
    })
  }
}
module.exports._deps = deps
