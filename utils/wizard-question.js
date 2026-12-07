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

// Takes the buttons off the question asked last (or the one just tapped),
// if any.
const settleQuestion = async (ctx) => {
  const data = ctx.session?.scene
  const id = data?.askId || data?.takenId
  if (!id) return
  data.askId = null
  data.takenId = null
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

// The next question, reached by a tap on the current one: the tapped message
// turns into it, so a wizard is one message instead of one per step. Reached
// any other way (a typed answer, which can't be edited, a button elsewhere,
// a message that can't be edited) it is asked as a new message.
const askInPlace = async (ctx, text, extra = {}) => {
  const data = ctx.session?.scene
  const tapped = ctx.callbackQuery?.message?.message_id
  if (!tapped || !data?.takenId || data.takenId !== tapped) return ask(ctx, text, extra)
  const { reply_to_message_id: _replyTo, allow_sending_without_reply: _allow, ...edit } = extra
  const edited = await ctx.editMessageText(text, { parse_mode: 'HTML', ...edit }).catch(() => null)
  if (!edited) return ask(ctx, text, extra)
  data.takenId = null
  data.askId = tapped
  return edited
}

// A tap on the current question's button, taken once: the question stops
// being current before anything is awaited, so a second tap of it (or of
// another of its buttons) is stale and the step can't run twice. Its buttons
// go with the next question or the wizard's end (settleQuestion), unless the
// answer takes its place (answerInPlace). false: not the current question.
const takeQuestion = (ctx) => {
  const data = ctx.session?.scene
  const tapped = ctx.callbackQuery?.message?.message_id
  if (!data?.askId || !tapped || data.askId !== tapped) return false
  data.askId = null
  data.takenId = tapped
  // A late second tap on this message must not strip what it turns into.
  ctx.session.takenQuestionId = tapped
  return true
}

// The answer to a stale tap: a toast only (the caller decides on buttons).
const staleToast = (ctx) => ctx.answerCbQuery(ctx.i18n.t('scenes.stale')).catch(() => {})

// The tapped question becomes the answer (a pack card, "Deleted"): one
// message instead of a question and a reply. A message that can't be edited
// gets the answer as a new one.
const answerInPlace = async (ctx, text, extra = {}) => {
  if (ctx.session?.scene) {
    ctx.session.scene.askId = null
    ctx.session.scene.takenId = null
  }
  const edited = await ctx.editMessageText(text, { parse_mode: 'HTML', ...extra }).catch(() => null)
  if (edited) return edited
  await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {})
  return ctx.replyWithHTML(text, extra)
}

module.exports = { cancelButton, settleQuestion, ask, askInPlace, answerInPlace, takeQuestion, staleToast }
