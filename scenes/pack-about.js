// "🔎 About a sticker" (/about, /original): one card with the sticker's pack,
// where it was copied from, its author when they show their profile, their
// other packs, and the file. /original used to be a separate mode giving half
// of this, and the card carried debug fields (set id, DC region, owner id, "?").
//
// The card's buttons keep what they need in the message itself: "File" reads
// the sticker the card replies to, "All packs" carries the owner in
// callback_data. Both used to live in the session and died with a restart.
const Scene = require('telegraf/scenes/base')
const Markup = require('telegraf/markup')
const packLink = require('../utils/pack-link')
const escapeHTML = require('../utils/html-escape')
const { telegramApi } = require('../utils')
const decodeStickerSetId = require('../utils/decode-sticker-set-id')
const { formatOwnerPacks, packList } = require('../utils/owner-packs')
const sendStickerAsDocument = require('../utils/send-sticker-as-document')
const stripBotSuffix = require('../utils/strip-bot-suffix')
const { doneKeyboard } = require('../utils/scene-exit')
const { isAnyAdmin } = require('../handlers/admin/_helpers')

// Packs listed on the card itself; the rest are behind "All packs".
const CARD_PACKS = 15
// Packs per message for the user lookup and "All packs".
// 50 titles of up to 64 characters stay under the 4096-character limit.
const PACKS_CHUNK = 50

const ownerPacks = (ctx, ownerId) => ctx.db.StickerSet.find({ ownerTelegramId: ownerId })
  .select('name title public packType')
  .sort({ _id: 1 })
  .limit(500)
  .lean()

// Links to the packs this viewer may see; unpublished packs of other people
// are left out rather than shown as "[hidden]".
const visiblePackLinks = (ctx, packs, ownerId) => {
  const hidden = ctx.i18n.t('scenes.packAbout.hidden')
  return (formatOwnerPacks(ctx, packs, ownerId, Infinity)[0] || []).filter((entry) => entry !== hidden)
}

const allPacksButton = (ctx, ownerId, count, skip) => Markup.callbackButton(
  ctx.i18n.t('scenes.packAbout.btn.show_all_packs', { count }),
  `about_packs:${ownerId}:${skip}`
)

// "Whose packs are these?" for a user picked via request_users or a forward.
const replyWithUserPacks = async (ctx, user) => {
  const links = visiblePackLinks(ctx, await ownerPacks(ctx, user.id), user.id)
  const name = escapeHTML(user.first_name || '') || ctx.i18n.t('userAbout.unnamed')

  const adminLine = isAnyAdmin(ctx) && adminOwnerLine(ctx, user.id, await ctx.telegram.getChat(user.id).catch(() => null))
  const text = ctx.i18n.t('userAbout.result', {
    user: `<a href="tg://user?id=${user.id}">${name}</a>`,
    packs: links.length ? packList(links.slice(0, PACKS_CHUNK)) : ctx.i18n.t('userAbout.no_packs')
  })
  return ctx.replyWithHTML(adminLine ? `${text}\n${adminLine}` : text, {
    disable_web_page_preview: true,
    reply_to_message_id: ctx.message.message_id,
    allow_sending_without_reply: true,
    ...(links.length > PACKS_CHUNK
      ? Markup.inlineKeyboard([[allPacksButton(ctx, user.id, links.length, PACKS_CHUNK)]]).extra()
      : {})
  })
}

// The sticker a message carries: itself, or the first custom emoji in it.
const stickerOf = async (ctx, message) => {
  if (message?.sticker) return message.sticker
  const entity = message?.entities?.find((e) => e.type === 'custom_emoji')
  if (!entity) return null
  const stickers = await ctx.telegram.callApi('getCustomEmojiStickers', {
    custom_emoji_ids: [entity.custom_emoji_id]
  }).catch(() => null)
  return stickers?.[0] || null
}

// The record of a copy made by the bot, which knows the file it came from.
const findCopy = (ctx, sticker) => ctx.db.Sticker.findOne({
  fileUniqueId: sticker.file_unique_id,
  $or: [
    { 'original.fileId': { $ne: null } },
    { 'file.file_id': { $ne: null } }
  ]
})

// The pack a copied sticker came from, when the bot has seen that pack.
const sourcePackOf = async (ctx, copy, setName) => {
  const sourceUid = copy?.hasOriginal() && copy.getOriginalFileUniqueId()
  if (!sourceUid) return null
  const source = await ctx.db.Sticker.findOne({
    fileUniqueId: sourceUid,
    stickerSet: { $ne: copy.stickerSet }
  }).populate('stickerSet')
  const pack = source?.stickerSet
  if (!pack || pack.deleted || !pack.name || !pack.title || pack.name === setName) return null
  return pack
}

// Owner from the database, or decoded from the set id via MTProto (and saved).
// A pack the bot made for one of its users has that user as `owner`: their
// telegram_id is the truth, and Studio publishes as ownerTelegramId, so a
// decoded guess is never saved over it.
const resolveOwner = async (ctx, sticker, stickerSet, setInfo) => {
  if (stickerSet?.ownerTelegramId) return stickerSet.ownerTelegramId

  // Only a pack the bot made: a third-party pack's `owner` is whoever put it
  // in the catalog (a moderator may), not its author.
  if (stickerSet?.owner && stickerSet.create === true && !stickerSet.thirdParty) {
    const owner = await ctx.db.User.findById(stickerSet.owner).select('telegram_id').lean().catch(() => null)
    if (owner?.telegram_id) {
      stickerSet.ownerTelegramId = owner.telegram_id
      await stickerSet.save().catch(() => {})
      return owner.telegram_id
    }
  }

  const mtproto = await telegramApi.getClient()
  if (!mtproto) return null
  try {
    const result = await mtproto.invoke(new telegramApi.Api.messages.GetStickerSet({
      stickerset: new telegramApi.Api.InputStickerSetShortName({ shortName: sticker.set_name }),
      hash: 0
    }))
    if (!result) return null
    const { ownerId } = decodeStickerSetId(result.set.id.value)

    if (!stickerSet) {
      await ctx.db.StickerSet.create({
        ownerTelegramId: ownerId,
        name: sticker.set_name,
        title: setInfo?.title || result.set.title,
        animated: sticker.is_animated,
        video: sticker.is_video,
        packType: sticker.type,
        thirdParty: true
      })
    } else {
      stickerSet.ownerTelegramId = ownerId
      await stickerSet.save()
    }
    return ownerId
  } catch (err) {
    // MTProto unavailable: the card goes without the author.
    return null
  }
}

// Moderators check who owns a pack by id (for /credit, /ban, the admin pack
// tools). The card dropped the id for everyone else; admins still get it,
// whatever the owner's privacy settings.
// The name and @username come from getChat, whatever the owner hides in forwards.
const adminOwnerLine = (ctx, ownerId, chat) => {
  if (!isAnyAdmin(ctx)) return null
  const name = escapeHTML([chat?.first_name, chat?.last_name].filter(Boolean).join(' ')) || 'owner'
  const username = chat?.username ? ` @${chat.username}` : ''
  return `🛡 <a href="tg://user?id=${ownerId}">${name}</a>${username} <code>${ownerId}</code>`
}

const fileButton = (ctx) => Markup.callbackButton(ctx.i18n.t('scenes.packAbout.btn.download'), 'about_file')

const replyWithStickerCard = async (ctx, sticker) => {
  const replyExtra = {
    reply_to_message_id: ctx.message.message_id,
    allow_sending_without_reply: true,
    disable_web_page_preview: true
  }

  if (!sticker.set_name) {
    return ctx.replyWithHTML(ctx.i18n.t('scenes.packAbout.no_pack'), {
      ...replyExtra,
      ...Markup.inlineKeyboard([[fileButton(ctx)]]).extra()
    })
  }

  const [setInfo, stickerSet, copy] = await Promise.all([
    ctx.telegram.getStickerSet(sticker.set_name).catch(() => null),
    ctx.db.StickerSet.findOne({ name: sticker.set_name }),
    findCopy(ctx, sticker)
  ])
  const [ownerId, sourcePack] = await Promise.all([
    resolveOwner(ctx, sticker, stickerSet, setInfo),
    sourcePackOf(ctx, copy, sticker.set_name)
  ])

  const title = stripBotSuffix(setInfo?.title || stickerSet?.title || sticker.set_name)
  const lines = [ctx.i18n.t(setInfo ? 'scenes.packAbout.pack_count' : 'scenes.packAbout.pack', {
    link: `https://${packLink({ name: sticker.set_name, sticker_type: sticker.type })}`,
    title: escapeHTML(title),
    count: setInfo?.stickers?.length
  })]

  if (sourcePack) {
    lines.push(ctx.i18n.t('scenes.packAbout.source', {
      link: `https://${packLink(sourcePack)}`,
      title: escapeHTML(stripBotSuffix(sourcePack.title))
    }))
  }

  const keyboard = [[fileButton(ctx)]]

  if (ownerId) {
    // Named only when the person shows their profile in forwards.
    const owner = await ctx.telegram.getChat(ownerId).catch(() => null)
    if (owner?.first_name && owner.has_private_forwards !== true) {
      lines.push(ctx.i18n.t('scenes.packAbout.author', {
        mention: `<a href="tg://user?id=${ownerId}">${escapeHTML(owner.first_name)}</a>`
      }))
    }

    const adminLine = adminOwnerLine(ctx, ownerId, owner)
    if (adminLine) lines.push(adminLine)

    const all = await ownerPacks(ctx, ownerId)
    const links = visiblePackLinks(ctx, all.filter((pack) => pack.name !== sticker.set_name), ownerId)
    if (links.length) {
      // "Author" is a tg:// link to the owner: it opens their profile when
      // Telegram allows it, without the card naming them.
      lines.push(ctx.i18n.t('scenes.packAbout.other_packs', {
        authorLink: `tg://user?id=${ownerId}`,
        packs: '\n' + packList(links.slice(0, CARD_PACKS))
      }))
    }
    if (links.length > CARD_PACKS) keyboard.push([allPacksButton(ctx, ownerId, visiblePackLinks(ctx, all, ownerId).length, 0)])
  }

  return ctx.replyWithHTML(lines.join('\n'), {
    ...replyExtra,
    ...Markup.inlineKeyboard(keyboard).extra()
  })
}

const packAbout = new Scene('packAbout')

const enterKeyboard = (ctx) => doneKeyboard(ctx, [[{
  text: ctx.i18n.t('userAbout.select_user'),
  request_users: {
    request_id: 1,
    user_is_bot: false,
    max_quantity: 1,
    request_name: true
  }
}]])

packAbout.enter((ctx) => ctx.replyWithHTML(ctx.i18n.t('scenes.packAbout.enter'), {
  reply_markup: enterKeyboard(ctx)
}))

// Asked again when something else arrives (scenes/index.js guard).
packAbout.prompt = (ctx) => ({
  text: ctx.i18n.t('scenes.packAbout.prompt'),
  extra: { reply_markup: enterKeyboard(ctx) }
})

// A user picked with the "Pick a person" button.
packAbout.use((ctx, next) => {
  const shared = ctx.message?.users_shared
  if (!shared) return next()
  const user = shared.users?.[0] || (shared.user_ids?.[0] && { id: shared.user_ids[0] })
  if (!user?.user_id && !user?.id) return next()
  return replyWithUserPacks(ctx, { id: user.user_id || user.id, first_name: user.first_name })
})

// Whether this mode has an answer for a message (the handler below), told
// without asking Telegram.
const answers = (message) => !!(message && (
  message.sticker ||
  message.entities?.some((e) => e.type === 'custom_emoji') ||
  message.forward_from ||
  message.forward_origin?.type === 'hidden_user' ||
  message.forward_sender_name ||
  message.users_shared
))

packAbout.on('message', async (ctx, next) => {
  const message = ctx.message
  const sticker = await stickerOf(ctx, message)
  if (sticker) return replyWithStickerCard(ctx, sticker)

  if (message.forward_from) return replyWithUserPacks(ctx, message.forward_from)

  // A person who hides their account in forwards: only the picker finds them.
  if (message.forward_origin?.type === 'hidden_user' || message.forward_sender_name) {
    return ctx.replyWithHTML(ctx.i18n.t('userAbout.forward_hidden', { button: ctx.i18n.t('userAbout.select_user') }), {
      reply_to_message_id: message.message_id,
      allow_sending_without_reply: true,
      reply_markup: enterKeyboard(ctx)
    })
  }

  return next()
})

/**
 * "File" under the card: the original the bot copied the sticker from, else
 * the sticker itself as a file. The sticker is the message the card replies
 * to; cards from before had it in the session only.
 */
const sendFile = async (ctx) => {
  const target = ctx.callbackQuery.message?.reply_to_message
  const sticker = (target && await stickerOf(ctx, target)) || ctx.session?.lastStickerForDownload
  if (!sticker) return ctx.answerCbQuery(ctx.i18n.t('scenes.packAbout.file_gone'))
  await ctx.answerCbQuery()

  const replyExtra = {
    reply_to_message_id: ctx.callbackQuery.message.message_id,
    allow_sending_without_reply: true
  }

  const copy = await findCopy(ctx, sticker)
  if (copy?.hasOriginal()) {
    // Echoing the original as a sticker is cheap and keeps the animation; on
    // any failure (expired file_id, emoji/regular mismatch) it goes as a
    // document. Never sendPhoto/sendVideo: Telegram rejects sticker file_ids.
    try {
      await ctx.replyWithSticker(copy.getOriginalFileId(), { ...replyExtra, caption: copy.emojis })
      return
    } catch (_) { /* document below */ }
    return sendStickerAsDocument(ctx, copy.getOriginalFileId(), copy.getOriginalFileUniqueId(), replyExtra)
  }

  return sendStickerAsDocument(ctx, sticker.file_id, sticker.file_unique_id, replyExtra)
}

// The middle button of the pages' row, the page number: show_all_packs only
// answers the tap (bot/commands.js). It also marks the message as the page
// list, which the arrows turn in place.
const PAGE_MARK = 'show_all_packs'

const pageKeyboard = (ctx, ownerId, skip, total) => {
  if (total <= PACKS_CHUNK) return []
  const page = Math.floor(skip / PACKS_CHUNK) + 1
  const pages = Math.ceil(total / PACKS_CHUNK)
  const row = []
  if (page > 1) row.push(Markup.callbackButton('‹', `about_packs:${ownerId}:${skip - PACKS_CHUNK}`))
  row.push(Markup.callbackButton(`${page}/${pages}`, PAGE_MARK))
  if (page < pages) row.push(Markup.callbackButton('›', `about_packs:${ownerId}:${skip + PACKS_CHUNK}`))
  return [row]
}

const isPageList = (message) => (message?.reply_markup?.inline_keyboard || [])
  .some((row) => row.some((button) => button.callback_data === PAGE_MARK))

// "All packs": the owner's packs from `skip`, PACKS_CHUNK to a page, in one
// message. The button under a card or a lookup opens it once (and goes from
// there); the arrows on it turn its pages. It used to send every pack left
// as up to ten messages in a row, from the first again.
const sendAllPacks = async (ctx) => {
  const ownerId = parseInt(ctx.match[1], 10)
  const links = visiblePackLinks(ctx, await ownerPacks(ctx, ownerId), ownerId)
  const skip = Math.min(parseInt(ctx.match[2], 10) || 0, Math.max(0, links.length - 1))
  const page = Math.floor(skip / PACKS_CHUNK) * PACKS_CHUNK
  await ctx.answerCbQuery().catch(() => {})
  if (!links.length) return

  const text = packList(links.slice(page, page + PACKS_CHUNK))
  const extra = {
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: { inline_keyboard: pageKeyboard(ctx, ownerId, page, links.length) }
  }
  const tapped = ctx.callbackQuery.message
  if (isPageList(tapped)) return ctx.editMessageText(text, extra).catch(() => {})

  // The card keeps its other buttons ("File").
  if (tapped?.reply_markup) {
    const rest = tapped.reply_markup.inline_keyboard
      .map((row) => row.filter((button) => !/^about_packs:/.test(button.callback_data || '')))
      .filter((row) => row.length)
    await ctx.editMessageReplyMarkup({ inline_keyboard: rest }).catch(() => {})
  }
  return ctx.replyWithHTML(text, {
    ...extra,
    reply_to_message_id: tapped?.message_id,
    allow_sending_without_reply: true
  })
}

module.exports = packAbout
module.exports.sendFile = sendFile
module.exports.sendAllPacks = sendAllPacks
module.exports.stickerOf = stickerOf
module.exports.answers = answers
module.exports.replyWithStickerCard = replyWithStickerCard
