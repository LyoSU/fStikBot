// "Undo" under an album's summary: everything that album added goes out of
// the pack in one tap, and its videos still converting stay out.
const Markup = require('telegraf/markup')
const escapeHTML = require('../utils/html-escape')
const packLink = require('../utils/pack-link')
const stripBotSuffix = require('../utils/strip-bot-suffix')
const { safeEditMessage } = require('../utils/safe-edit')
const albumUndo = require('../utils/album-undo')
const albumTally = require('../utils/album-tally')
const { deleteSticker } = require('./sticker-delete')

// The message's own buttons without Undo.
const otherButtons = (ctx) => (ctx.callbackQuery.message?.reply_markup?.inline_keyboard || [])
  .map((row) => row.filter((button) => button.callback_data !== ctx.callbackQuery.data))
  .filter((row) => row.length)

module.exports = async (ctx) => {
  const id = ctx.match[1]
  const rowIds = await albumUndo.stickersOf(id)
  const rest = otherButtons(ctx)

  if (rowIds === undefined) return ctx.answerCbQuery(ctx.i18n.t('error.unknown').replace(/<[^>]+>/g, '').trim(), true)
  if (!rowIds) {
    await ctx.answerCbQuery(ctx.i18n.t('sticker.add.album_undo.expired'), true).catch(() => {})
    return ctx.editMessageReplyMarkup({ inline_keyboard: rest }).catch(() => {})
  }

  // The button goes first: a second tap would delete the same stickers again.
  await ctx.answerCbQuery().catch(() => {})
  await ctx.editMessageReplyMarkup({ inline_keyboard: rest }).catch(() => {})
  albumTally.forget(id)
  await albumUndo.cancel(id)

  // Some may be deleted already, one by one.
  const rows = await ctx.db.Sticker.find({ _id: { $in: rowIds }, deleted: false }).select('_id fileUniqueId')
  let left = 0
  for (const row of rows) {
    const result = await deleteSticker(ctx, row.fileUniqueId, null, { rowId: row._id })
    // The whole pack is gone: so is the album.
    if (result.packGone) break
    if (result.error) left++
  }

  if (left) {
    return safeEditMessage(ctx, ctx.i18n.t('sticker.add.album_undo.left'), {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: [...rest, [Markup.callbackButton(ctx.i18n.t('sticker.add.album_undo.btn'), ctx.callbackQuery.data)]] }
    })
  }

  const first = rowIds.length && await ctx.db.Sticker.findById(rowIds[0]).populate('stickerSet', 'name title packType inline')
  const pack = first?.stickerSet
  return safeEditMessage(ctx, pack && !pack.inline
    ? ctx.i18n.t('sticker.add.album_undo.done', { title: escapeHTML(stripBotSuffix(pack.title)), link: packLink(pack) })
    : ctx.i18n.t('sticker.add.album_undo.done_short'), {
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: { inline_keyboard: rest }
  })
}
