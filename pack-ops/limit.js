// How a commit backs off a Telegram limit (a 429) it can't wait out in place.
//
// Telegram's limits on sticker calls are per user, and a call made while one
// is on can keep it on: two commits of one owner that each came back as soon
// as their own retry_after was over took turns hitting it every 8-9 s, and
// neither got through in over 7 minutes (prod 2026-12-04, createNewStickerSet,
// retry_after=8 every time). So:
//   - the wait grows with each limit the commit hits in a row (`limitHits`)
//     without getting anything done between them;
//   - the owner's other commits wait as long (the worker's deferOwner), so the
//     owner makes one call per wait, not one per commit;
//   - after LIMIT_MAX_HITS in a row the commit ends as failed (TELEGRAM_LIMIT),
//     a code, never Telegram's words; Studio offers to publish again.

const { getRetryAfter } = require('../utils/retry-api')

// A 429 that doesn't say how long: tried again after this.
const LIMIT_DEFAULT_S = 60
// Waits double from retry_after up to this, unless retry_after alone is longer.
const LIMIT_MAX_WAIT_S = 15 * 60
// Limits in a row, with no progress between them, that the commit waits out;
// the next one fails it.
// From a retry_after of 8 s that is 8+16+…+900 s, about half an hour.
const LIMIT_MAX_HITS = 8
// The failed commit's error code.
const TELEGRAM_LIMIT = 'telegram_limit'

// Seconds to wait after the `hits`-th limit in a row: retry_after, doubled for
// each earlier one, plus a second so the next call lands after it is over.
function limitWaitS (retryAfterS, hits) {
  const base = retryAfterS > 0 ? retryAfterS : LIMIT_DEFAULT_S
  const grown = base * 2 ** Math.max(0, hits - 1)
  return Math.min(grown, Math.max(LIMIT_MAX_WAIT_S, base)) + 1
}

/**
 * Counts a limit the commit hit and says what happens to it.
 *
 * @param {Object} commit gets its `limitHits` updated
 * @param {Object} options
 * @param {Error} options.err the 429
 * @param {boolean} options.progressed something got done since the last limit
 * @param {Date} options.now
 * @returns {{ until: Date, hits: number } | { giveUp: true, hits: number }}
 */
function backOff (commit, { err, progressed, now }) {
  const hits = progressed ? 1 : (commit.limitHits || 0) + 1
  commit.limitHits = hits
  if (hits > LIMIT_MAX_HITS) return { giveUp: true, hits }
  return { until: new Date(now.getTime() + limitWaitS(getRetryAfter(err), hits) * 1000), hits }
}

module.exports = {
  backOff,
  limitWaitS,
  LIMIT_DEFAULT_S,
  LIMIT_MAX_HITS,
  LIMIT_MAX_WAIT_S,
  TELEGRAM_LIMIT
}
