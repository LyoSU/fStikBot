const Scene = require('telegraf/scenes/base')
const { videoNoteQueue } = require('../utils/queues')
const { runQueueJob } = require('../utils/queue-job')
const { doneKeyboard } = require('../utils/scene-exit')
const userQueue = require('../utils/user-queue')

// How long a job may wait in the converter's queue before it is dropped.
const MAX_QUEUE_AGE_MS = 2 * 60 * 1000
// How long the answer is waited for: the queue wait plus the encode. A 60 s
// clip takes the converter up to 150 s under load (prod, 2026-12-09: jobs done
// in 139 s and 154 s), and with one 2 min limit for both the bot had answered
// "couldn't make it" by the time the circle was ready.
const TIMEOUT_MS = MAX_QUEUE_AGE_MS + 4 * 60 * 1000
const POSITION_REFRESH_MS = 5000
// One person's videos in the converter at a time; the rest wait their turn in
// the bot, up to the user queue's cap, and past it are refused. There was no
// limit at all: on 2026-12-07 about 1100 videos came into this mode within 12
// minutes, the converter ran them next to its sticker jobs, and for 40 minutes
// everyone's video sticker waited a minute or two (half of the circles were
// dropped as too old anyway).
const ROUNDS_AT_ONCE = 2
const QUEUE_FULL_QUIET_MS = 60 * 1000

const videoRound = new Scene('videoRound')

videoRound.enter(async (ctx) => {
  if (ctx.callbackQuery) {
    await ctx.answerCbQuery()
    await ctx.deleteMessage().catch(() => {})
  }

  await ctx.replyWithHTML(ctx.i18n.t('scenes.videoRound.enter'), {
    reply_markup: doneKeyboard(ctx)
  })
})

// Asked again when something else arrives (scenes/index.js guard).
videoRound.prompt = (ctx) => ({
  text: ctx.i18n.t('scenes.videoRound.not_video'),
  extra: { reply_markup: doneKeyboard(ctx) }
})

// Waiting job ids, in queue order, shared by everyone waiting and read at most
// once per refresh. Each waiter used to load the whole queue, payloads and
// all, every 5 s.
let snapshot = { at: 0, ids: [], pending: null }
const waitingIds = () => {
  if (Date.now() - snapshot.at < POSITION_REFRESH_MS) return Promise.resolve(snapshot.ids)
  if (!snapshot.pending) {
    snapshot.pending = videoNoteQueue.getRanges(['wait', 'paused'], 0, -1, true)
      .then((ids) => { snapshot = { at: Date.now(), ids: ids.map(String), pending: null }; return snapshot.ids })
      .catch(() => { snapshot.pending = null; return snapshot.ids })
  }
  return snapshot.pending
}

const queuePosition = async (jobId) => {
  const ids = await waitingIds()
  return { position: ids.indexOf(String(jobId)) + 1, total: ids.length || 1 }
}

// Under a failed try, which replies to the video: one tap makes it again
// (round_make reads the video from there), e.g. once voice messages are
// allowed in the privacy settings. It used to take sending the video again.
const retryKeyboard = (ctx) => ({
  reply_markup: {
    inline_keyboard: [[{ text: ctx.i18n.t('scenes.offer_round_btn'), callback_data: 'round_make' }]]
  }
})

const setReaction = (ctx, messageId, emoji) => ctx.telegram.callApi('setMessageReaction', {
  chat_id: ctx.chat.id,
  message_id: messageId,
  reaction: emoji ? [{ type: 'emoji', emoji }] : []
}).catch(() => {})

// Resolves when the circle is sent (or refused), as before the queue.
function processVideo (ctx, fileUrl, replyToMessageId = ctx.message.message_id) {
  return new Promise((resolve, reject) => {
    let reacted = null
    const queued = userQueue.enqueue(`round:${ctx.from.id}`, async () => {
      if (reacted) await reacted.then(() => setReaction(ctx, replyToMessageId, null))
      return makeRound(ctx, fileUrl, replyToMessageId).then(resolve, reject)
    }, { concurrency: ROUNDS_AT_ONCE })

    if (queued) {
      // Waiting behind the person's earlier videos: show it was received.
      if (!queued.started) reacted = setReaction(ctx, replyToMessageId, '👀')
      return
    }

    // Said in words once a minute; a burst past the cap gets a reaction, not
    // a message per video.
    const session = ctx.session || {}
    if (Date.now() - (session.roundFullAt || 0) < QUEUE_FULL_QUIET_MS) {
      return setReaction(ctx, replyToMessageId, '🤷').then(resolve, reject)
    }
    session.roundFullAt = Date.now()
    ctx.replyWithHTML(ctx.i18n.t('sticker.add.error.queue_full'), {
      reply_to_message_id: replyToMessageId,
      allow_sending_without_reply: true
    }).then(resolve, reject)
  })
}

async function makeRound (ctx, fileUrl, replyToMessageId) {
  // No ads here: a tool's result is what the person came for.
  ctx.replyWithChatAction('record_video_note').catch(() => {})

  const replyTo = { reply_to_message_id: replyToMessageId, allow_sending_without_reply: true }
  let progress = null
  let refresh = null

  const outcome = await runQueueJob(videoNoteQueue, {
    fileUrl: typeof fileUrl === 'string' ? fileUrl : fileUrl.href,
    maxDuration: 60,
    // Nobody waits longer than this: the converter drops the job past it.
    maxAgeMs: MAX_QUEUE_AGE_MS
  }, {
    priority: ctx.i18n.locale() === 'ru' ? 15 : 10,
    timeoutMs: TIMEOUT_MS,
    onQueued: async (job) => {
      // A job the converter has taken is no longer among the waiting ones:
      // it used to read "In queue: #0".
      const text = async () => {
        const place = await queuePosition(job.id)
        return ctx.i18n.t(place.position > 0 ? 'scenes.videoRound.processing' : 'scenes.videoRound.making', place)
      }
      progress = await ctx.replyWithHTML(await text(), replyTo).catch(() => null)
      if (!progress) return
      refresh = setInterval(async () => {
        await ctx.telegram.editMessageText(ctx.chat.id, progress.message_id, null, await text(), { parse_mode: 'HTML' })
          .catch(() => {})
      }, POSITION_REFRESH_MS)
    }
  })

  clearInterval(refresh)
  if (progress) await ctx.telegram.deleteMessage(ctx.chat.id, progress.message_id).catch(() => {})

  if (outcome.error) {
    const key = outcome.error === 'disabled' ? 'scenes.photoClear.error_queue_disabled' : 'scenes.videoRound.error'
    return ctx.replyWithHTML(ctx.i18n.t(key), { ...replyTo, ...retryKeyboard(ctx) })
  }

  await ctx.replyWithVideoNote({ source: Buffer.from(outcome.result.content, 'base64') }, {
    ...replyTo,
    // The circle can go straight into the selected pack as a round video sticker.
    reply_markup: {
      inline_keyboard: [[{ text: ctx.i18n.t('callback.sticker.btn.add_to_pack'), callback_data: 'add_sticker', style: 'primary' }]]
    }
  }).catch((err) => {
    const key = err.message?.includes('VOICE_MESSAGES_FORBIDDEN') ? 'scenes.videoRound.forbidden' : 'scenes.videoRound.error'
    return ctx.replyWithHTML(ctx.i18n.t(key), { ...replyTo, ...retryKeyboard(ctx) })
  })
}

const fileLinkOrReply = async (ctx, fileId) => {
  try {
    return await ctx.telegram.getFileLink(fileId)
  } catch (err) {
    await ctx.replyWithHTML(ctx.i18n.t(err.message?.includes('file is too big') ? 'error.file_too_big' : 'scenes.videoRound.error'))
    return null
  }
}

videoRound.on(['video', 'video_note', 'animation', 'sticker'], async (ctx) => {
  if (ctx.message.sticker && !ctx.message.sticker.is_video) {
    return ctx.replyWithHTML(ctx.i18n.t('scenes.videoRound.not_video'))
  }

  const video = ctx.message.video || ctx.message.video_note || ctx.message.animation || ctx.message.sticker
  const fileUrl = await fileLinkOrReply(ctx, video.file_id)
  if (fileUrl) await processVideo(ctx, fileUrl)
})

// Video, GIF and animated images sent as files.
const ANIMATED_DOCUMENT = /^(video\/|image\/(gif|webp|apng|png)$)/

videoRound.on('document', async (ctx) => {
  if (!ANIMATED_DOCUMENT.test(ctx.message.document.mime_type || '')) {
    return ctx.replyWithHTML(ctx.i18n.t('scenes.videoRound.not_video'))
  }

  const fileUrl = await fileLinkOrReply(ctx, ctx.message.document.file_id)
  if (fileUrl) await processVideo(ctx, fileUrl)
})

// The video a message carries that /round can turn into a circle, or null.
const videoOf = (message) => {
  if (!message) return null
  const document = ANIMATED_DOCUMENT.test(message.document?.mime_type || '') ? message.document : null
  return message.video || message.video_note || message.animation ||
    (message.sticker?.is_video ? message.sticker : null) || document
}

// "Make a circle" offered under a video that arrived after /round had
// switched off (scenes/index.js). The video is the message the offer
// replies to; the button goes after one tap, so one tap makes one job.
const fromReply = async (ctx) => {
  const original = ctx.callbackQuery.message?.reply_to_message
  const video = videoOf(original)
  if (!video) {
    await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {})
    return ctx.answerCbQuery(ctx.i18n.t('scenes.stale')).catch(() => {})
  }

  await ctx.answerCbQuery().catch(() => {})
  await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {})
  const fileUrl = await fileLinkOrReply(ctx, video.file_id)
  if (fileUrl) await processVideo(ctx, fileUrl, original.message_id)
}

// Under /round itself the offer works the same, without leaving the mode.
videoRound.action('round_make', fromReply)

module.exports = [videoRound]
module.exports.videoOf = videoOf
module.exports.fromReply = fromReply
module.exports.retryKeyboard = retryKeyboard
// For scripts/test-video-round-queue.js.
module.exports._test = { processVideo, ROUNDS_AT_ONCE }
