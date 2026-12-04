// A wizard's question carries its choices as inline buttons under it. They
// used to be a reply keyboard, which outlived the wizard (a restart, a timeout,
// a tap elsewhere) and left stale buttons and "👌" in the chat.
//
// The question being asked now is remembered in the wizard's session data
// (`session.scene.askId`); once it is answered — by a tap, by typing, or by
// leaving the wizard — its buttons go, so an old step can't be tapped later.

// The inline Cancel every wizard step has: `scene:cancel` (scenes/index.js)
// returns to the pack card the wizard was opened from. Never red.
const cancelButton = (ctx) => ({ text: ctx.i18n.t('scenes.btn.cancel'), callback_data: 'scene:cancel' })

// Takes the buttons off the question asked last, if any.
const settleQuestion = async (ctx) => {
  const data = ctx.session?.scene
  const id = data?.askId
  if (!id) return
  data.askId = null
  if (!ctx.chat?.id) return
  await ctx.telegram.editMessageReplyMarkup(ctx.chat.id, id, null, { inline_keyboard: [] }).catch(() => {})
}

// Asks the next question: the previous one's buttons go first.
const ask = async (ctx, text, extra = {}) => {
  await settleQuestion(ctx)
  const message = await ctx.replyWithHTML(text, extra)
  if (message && ctx.session) {
    if (!ctx.session.scene) ctx.session.scene = {}
    ctx.session.scene.askId = message.message_id
  }
  return message
}

// The tapped question becomes the answer (a pack card, "Deleted"): one
// message instead of a question and a reply. A message that can't be edited
// gets the answer as a new one.
const answerInPlace = async (ctx, text, extra = {}) => {
  if (ctx.session?.scene) ctx.session.scene.askId = null
  const edited = await ctx.editMessageText(text, { parse_mode: 'HTML', ...extra }).catch(() => null)
  if (edited) return edited
  await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {})
  return ctx.replyWithHTML(text, extra)
}

module.exports = { cancelButton, settleQuestion, ask, answerInPlace }
