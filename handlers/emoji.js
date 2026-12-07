const Markup = require('telegraf/markup')
const emojiRegex = require('emoji-regex')
const coedit = require('../utils/coedit')
const { emojiScreen } = require('./pack-menu')

// The selected pack can belong to somebody else (a co-edit link, /public).
// Pack-wide settings need the "settings" right: the owner and editors.
const canEditPackSettings = (ctx, stickerSet) => coedit.allowed(ctx, stickerSet, 'settings')

const replyTo = (ctx) => ({
  reply_to_message_id: ctx.message.message_id,
  allow_sending_without_reply: true
})

// No pack yet: the way to one, not just "go to /packs".
const noPackKeyboard = (ctx) => Markup.inlineKeyboard([[
  Markup.callbackButton(ctx.i18n.t('cmd.start.commands.packs'), 'packs:null'),
  Markup.callbackButton(ctx.i18n.t('cmd.start.btn.new'), 'new_pack:null')
]])

// `/emoji 🌟` sets the emoji at once; a bare /emoji shows the pack's emoji
// screen (handlers/pack-menu.js), the same one the pack menu opens.
module.exports = async (ctx) => {
  const stickerSet = ctx.session.userInfo.stickerSet

  if (!stickerSet) {
    return ctx.replyWithHTML(ctx.i18n.t('cmd.emoji.no_pack_selected'), {
      ...replyTo(ctx),
      reply_markup: noPackKeyboard(ctx)
    })
  }

  if (!await canEditPackSettings(ctx, stickerSet)) {
    return ctx.replyWithHTML(ctx.i18n.t('coedit.no_rights'), replyTo(ctx))
  }

  const uncleanUserInput = ctx.message.text.substring(0, 15)
  const emojiSymbols = uncleanUserInput.match(emojiRegex())

  if (!emojiSymbols) {
    const { text, extra } = emojiScreen(ctx, stickerSet, { back: false })
    return ctx.replyWithHTML(text, { ...extra, ...replyTo(ctx) })
  }

  const emoji = emojiSymbols.join('')
  await ctx.db.StickerSet.updateOne({ _id: stickerSet._id }, { emojiSuffix: emoji })
  stickerSet.emojiSuffix = emoji
  await ctx.replyWithHTML(ctx.i18n.t('cmd.emoji.pack_done', { emoji }), replyTo(ctx))
}
