const Scene = require('telegraf/scenes/base')
const sharp = require('sharp')
const { removebgQueue } = require('../utils/queues')
const { runQueueJob } = require('../utils/queue-job')
const { removebgPlace } = require('../utils/removebg-priority')
const { doneKeyboard } = require('../utils/scene-exit')

// As long as the converter keeps a removebg job: in a burst the line can run
// past a minute, and an answer late is better than a timeout.
const TIMEOUT_MS = 120 * 1000

// Background-removal models the worker knows. The first one suits most
// pictures; "Another variant" under a result runs the next one in this order.
const MODELS = ['isnet-general-use', 'silueta', 'isnet-anime']

const photoClear = new Scene('photoClear')

// Straight to "send a photo": no model choice up front. Its way out is the
// reply-keyboard "Done" every tool mode uses, so it stays reachable under
// every result.
photoClear.enter(async (ctx) => {
  if (ctx.callbackQuery) {
    await ctx.answerCbQuery()
    await ctx.deleteMessage().catch(() => {})
  }

  ctx.session.scene = {}

  await ctx.replyWithHTML(ctx.i18n.t('scenes.photoClear.enter'), {
    reply_markup: doneKeyboard(ctx)
  })
})

// Asked again when something else arrives (scenes/index.js guard).
photoClear.prompt = (ctx) => ({
  text: ctx.i18n.t('scenes.photoClear.not_image'),
  extra: { reply_markup: doneKeyboard(ctx) }
})

// A PNG sent "as a file" is the common way to keep transparency.
const resolveSource = (message) => {
  if (message.photo && message.photo.length > 0) {
    const largest = message.photo[message.photo.length - 1]
    return { fileId: largest.file_id, fileUniqueId: largest.file_unique_id }
  }

  if (message.document) {
    const mime = message.document.mime_type || ''
    if (!mime.startsWith('image/') || /heic|heif/.test(mime)) return null
    return { fileId: message.document.file_id, fileUniqueId: message.document.file_unique_id }
  }

  return null
}

// Under a result: "Add to pack", and "Another variant" with the number of
// the variant it makes ("2/3"). After the last one there is no other: the
// button used to go round and make the first result again.
const resultKeyboard = (ctx, index) => {
  const rows = [[{ text: ctx.i18n.t('callback.sticker.btn.add_to_pack'), callback_data: 'add_sticker', style: 'primary' }]]
  const next = index + 1
  if (next < MODELS.length) {
    rows.push([{
      text: `${ctx.i18n.t('scenes.photoClear.retry')} ${next + 1}/${MODELS.length}`,
      callback_data: `clear_retry:${next}`
    }])
  }
  return rows
}

// No ads here: a tool's result is what the person came for.
const removeBackground = async (ctx, source, replyToMessageId, modelIndex = 0) => {
  const replyTo = { reply_to_message_id: replyToMessageId, allow_sending_without_reply: true }
  const index = modelIndex % MODELS.length
  const model = MODELS[index]

  ctx.replyWithChatAction('upload_document').catch(() => {})

  let fileUrl
  try {
    fileUrl = await ctx.telegram.getFileLink(source.fileId)
  } catch (err) {
    return ctx.replyWithHTML(ctx.i18n.t(err.message?.includes('file is too big') ? 'error.file_too_big' : 'error.download'), replyTo)
  }

  const place = removebgPlace(ctx.from?.id, ctx.i18n.locale() === 'ru' ? 15 : 10)
  let outcome
  try {
    outcome = await runQueueJob(removebgQueue, { fileUrl, model }, {
      priority: place.priority,
      timeoutMs: TIMEOUT_MS
    })
  } finally {
    place.release()
  }

  if (outcome.error) {
    const key = {
      disabled: 'scenes.photoClear.error_queue_disabled',
      timeout: 'scenes.photoClear.error_timeout'
    }[outcome.error] || 'error.unknown'
    return ctx.replyWithHTML(ctx.i18n.t(key), {
      ...replyTo,
      // The photo is the message replied to: one tap instead of sending it again.
      reply_markup: { inline_keyboard: [[{ text: ctx.i18n.t('scenes.photoClear.again'), callback_data: `clear_retry:${index}` }]] }
    })
  }

  // A real PNG: it used to be a .webp.
  const png = await sharp(Buffer.from(outcome.result.content, 'base64')).trim().png().toBuffer()

  // Kept so "Another variant" can run it again with the next model.
  if (ctx.session.scene) ctx.session.scene.clearSource = { ...source, replyToMessageId }

  await ctx.replyWithDocument({ source: png, filename: `${model}_${source.fileUniqueId}.png` }, {
    ...replyTo,
    reply_markup: { inline_keyboard: resultKeyboard(ctx, index) }
  })
}

photoClear.on(['photo', 'document'], async (ctx) => {
  const source = resolveSource(ctx.message)

  if (!source) {
    return ctx.replyWithHTML(ctx.i18n.t('scenes.photoClear.not_image'), {
      reply_to_message_id: ctx.message.message_id,
      allow_sending_without_reply: true
    })
  }

  return removeBackground(ctx, source, ctx.message.message_id)
})

// "Another variant": the result replies to the photo it came from, so the
// source is read from there — the button works under any earlier result and
// after a restart, not only for the latest photo held in the session.
const retry = async (ctx) => {
  const original = ctx.callbackQuery.message?.reply_to_message
  const fromReply = original && resolveSource(original)
  const source = fromReply ? { ...fromReply } : ctx.session.scene?.clearSource
  const replyToMessageId = fromReply ? original.message_id : source?.replyToMessageId
  if (!source) return ctx.answerCbQuery(ctx.i18n.t('scenes.photoClear.enter'))

  await ctx.answerCbQuery()
  // Under an error the button goes after one tap, so one tap makes one job;
  // under a result it stays for the next variant.
  if (!ctx.callbackQuery.message?.document) await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {})
  return removeBackground(ctx, source, replyToMessageId, parseInt(ctx.match[1], 10) % MODELS.length)
}

// "Remove background" offered under a photo that arrived after /clear had
// switched off (scenes/index.js). Only that photo: with it gone, the button
// is stale rather than falling back to the last photo in the session. The
// button goes after one tap, so one tap makes one job.
const fromOffer = async (ctx) => {
  const original = ctx.callbackQuery.message?.reply_to_message
  const source = original && resolveSource(original)
  await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {})
  if (!source) return ctx.answerCbQuery(ctx.i18n.t('scenes.stale')).catch(() => {})

  await ctx.answerCbQuery().catch(() => {})
  return removeBackground(ctx, { ...source }, original.message_id, 0)
}

photoClear.action(/^clear_retry:(\d+)$/, retry)
photoClear.action('clear_offer', fromOffer)

module.exports = [photoClear]
module.exports.retry = retry
module.exports.fromOffer = fromOffer
module.exports.resolveSource = resolveSource
module.exports.resultKeyboard = resultKeyboard
