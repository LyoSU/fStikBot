// Telegram's short "wait N seconds" on an add is waited out and the file added
// then, instead of an error the user has to act on. Longer waits are
// Telegram's per-account limit (~40 min in prod) and are reported.
const sleep = require('./sleep')
const metrics = require('./metrics')
const { matchTelegramErrorReason, extractRetryAfterSeconds } = require('./telegram-error')

// All the waits of one add together.
const RATE_WAIT_MAX_S = 90
// Files of one user that waited together try together, and one of them can be
// told to wait again.
const MAX_RETRIES = 3

// Seconds to wait before one more try, or null when the result isn't a short 429.
const shortRateWait = (result) => {
  const error = result?.error?.telegram
  if (!error || matchTelegramErrorReason(error) !== 'rate_limited') return null
  const seconds = extractRetryAfterSeconds(error)
  return seconds && seconds <= RATE_WAIT_MAX_S ? seconds : null
}

/**
 * Run an add, again after a short rate limit. A 429 the add reports is one
 * whose sticker is not in the pack (utils/sticker-upload.js looks), so a
 * repeat makes no duplicate.
 *
 * @param {() => Promise<Object>} add resolves to an uploadSticker / addSticker result
 * @param {Object} [options]
 * @param {(seconds: number) => Promise} [options.onWait] tells the user; a failure is ignored
 * @param {(ms: number) => Promise} [options.pause] resolves to false to give up waiting
 * @returns {Promise<Object>} the last result
 */
async function withRateWait (add, { onWait, pause = sleep } = {}) {
  let result = await add()
  let left = RATE_WAIT_MAX_S
  for (let retry = 0; retry < MAX_RETRIES; retry++) {
    const wait = shortRateWait(result)
    if (!wait || wait > left) break
    left -= wait
    metrics.track('sticker_rate_wait')
    if (onWait) await onWait(wait).catch(() => {})
    if (await pause((wait + 1) * 1000) === false) break
    result = await add()
  }
  return result
}

module.exports = { withRateWait, RATE_WAIT_MAX_S }
