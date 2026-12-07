// Leaving a mode (scene). There used to be a bare "Cancelled" for every way
// out; now the message that takes the mode's keyboard away says what happens
// next, and a mode opened from a pack card goes back to that card.
const escapeHTML = require('./html-escape')
const packLink = require('./pack-link')
const stripBotSuffix = require('./strip-bot-suffix')
const { ask, settleQuestion } = require('./wizard-question')

// The way out of a tool mode (/delete, /about, /round, /mosaic): neutral,
// because the work done in it stays done.
const doneButton = (ctx) => ({ text: ctx.i18n.t('scenes.btn.done') })

const doneKeyboard = (ctx, rows = []) => ({
  keyboard: [...rows, [doneButton(ctx)]],
  resize_keyboard: true
})

// Where the next file goes, as a line that also removes the reply keyboard.
const replyAfterExit = (ctx, extra = {}) => {
  const pack = ctx.session?.userInfo?.stickerSet
  const text = pack?.name
    ? ctx.i18n.t('cmd.start.hint', {
      title: escapeHTML(stripBotSuffix(pack.title)),
      link: pack.inline ? `t.me/${ctx.options?.username}` : packLink(pack)
    })
    : ctx.i18n.t('scenes.leave')
  return ctx.replyWithHTML(text, {
    disable_web_page_preview: true,
    reply_markup: { remove_keyboard: true },
    ...extra
  })
}

// Takes a mode's reply keyboard off the screen without leaving a message in
// the chat: Telegram only removes one with a message, so it is sent and
// deleted at once. For exits where the next message is the answer itself (a
// command, a button under another message, a pack card).
const clearKeyboard = async (ctx) => {
  if (!ctx.chat?.id) return
  const sent = await ctx.telegram.sendMessage(ctx.chat.id, '⌨️', {
    disable_notification: true,
    reply_markup: { remove_keyboard: true }
  }).catch(() => null)
  if (sent) await ctx.telegram.deleteMessage(ctx.chat.id, sent.message_id).catch(() => {})
}

// A mode opened from a button on a pack card asks in the card itself: the
// card turns into the question, and back into the card when the mode ends
// (scenes/index.js backFromScene). Asking below it left two cards of the same
// pack in the chat. A card that can't be edited gets the question as a new
// message, as before.
const askOnCard = async (ctx, text, extra = {}) => {
  const card = ctx.callbackQuery?.message?.message_id
  if (card && ctx.session) {
    if (ctx.session.scene?.askId !== card) await settleQuestion(ctx)
    const edited = await ctx.editMessageText(text, { parse_mode: 'HTML', ...extra }).catch(() => null)
    if (edited) {
      if (!ctx.session.scene) ctx.session.scene = {}
      ctx.session.scene.askId = card
      return edited
    }
  }
  return ask(ctx, text, extra)
}

module.exports = { doneButton, doneKeyboard, replyAfterExit, clearKeyboard, askOnCard }
