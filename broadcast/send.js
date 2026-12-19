const telegram = require('../utils/telegram').get(process.env.MAIN_BOT_TOKEN)
const { buildSendCall } = require('./capture')
const { shared: rateLimiter } = require('./rate-limiter')
const { runWithOwnRetry } = require('../utils/retry-api')
const { SEND_TIMEOUT } = require('./errors')

// True 1:1 message dispatch.
//
// Method + payload are built by broadcast/capture.js, which deliberately
// avoids `parse_mode: 'HTML'` round-trip and passes `entities` /
// `caption_entities` straight through. That makes custom_emoji, blockquote,
// expandable_blockquote, spoiler — and any future entity types — survive
// intact, which the Telegraf-3 replicators do not.
//
// reply_markup from the source post is preserved verbatim, so URL /
// copy_text / web_app / Bot API 9.4 styled buttons all just work. (Only
// callback_data buttons get stripped by Telegram when the operator forwards
// the post into the bot — which is what we want anyway.)
//
// Note: `forwardMessage` is deliberately not supported. Mass-forwarding hits
// stricter Telegram limits than send* and is not appropriate for broadcasts.

// Bounded retry for short 429s. Longer waits surface to the runner which
// pauses the campaign — see broadcast/runner.js. A 429 is a flood limit on
// the whole bot, so the wait goes through the shared limiter: sleeping here
// alone let every send of the batch wake at once and fire together. The
// shared Telegram client's own 429 retry is off for these calls for the same
// reason: this loop is the one retry.
const SHORT_RETRY_AFTER_S = parseInt(process.env.BROADCAST_SHORT_RETRY_AFTER_S, 10) || 30
const MAX_RETRIES = 2

// The HTTP client has no timeout of its own, and a batch waits for all of its
// sends: one dead connection used to hold the campaign forever while the lock
// kept being renewed. Below the shutdown window in bot.js (35s).
const SEND_TIMEOUT_MS = parseInt(process.env.BROADCAST_SEND_TIMEOUT_MS, 10) || 20000

const withTimeout = (promise) => {
  let timer
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`no answer from Telegram in ${SEND_TIMEOUT_MS / 1000}s`)
      err.code = SEND_TIMEOUT
      reject(err)
    }, SEND_TIMEOUT_MS)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

const sendToRecipient = async (broadcast, chatId, shouldStop) => {
  const { method, payload } = buildSendCall(broadcast, chatId)

  for (let attempt = 1; attempt <= MAX_RETRIES + 1; attempt++) {
    try {
      return await withTimeout(runWithOwnRetry(() => telegram.callApi(method, payload)))
    } catch (err) {
      const retryAfter = err && err.parameters && err.parameters.retry_after
      const canRetry = retryAfter && retryAfter <= SHORT_RETRY_AFTER_S && attempt <= MAX_RETRIES
      if (!canRetry) throw err
      rateLimiter.cooldown(retryAfter + 1)
      if (!(await rateLimiter.acquire(shouldStop))) throw err
    }
  }
}

module.exports = { sendToRecipient, SHORT_RETRY_AFTER_S }
