// Shared 429 cooldown for the sticker-creation pipeline.
//
// Adding one sticker is two rate-limited calls under the owner's user_id:
// uploadStickerFile (messages.uploadMedia) and addStickerToSet /
// createNewStickerSet. retry-api caches each (method, user_id) cooldown on its
// own, so checking only addStickerToSet let a user whose uploadStickerFile was
// in cooldown re-download and re-upload the file on every attempt — deepening
// the very flood wait they were stuck in.
//
// On top of that, uploads are flooded bot-wide (see retry-api's upload
// cooldown), which matters only when the file really has to be uploaded.
const { getRateLimitRemaining, getUploadCooldownRemaining, claimUploadProbe } = require('./retry-api')

const STICKER_METHODS = ['uploadStickerFile', 'addStickerToSet', 'createNewStickerSet']

/**
 * Longest remaining cooldown (seconds) that would make this user's sticker
 * add fail right now, or 0 when none is active.
 *
 * @param {number} userId
 * @param {Object}  [options]
 * @param {boolean} [options.upload=false] the add will upload a file, so the
 *   bot-wide upload cooldown applies too
 * @param {boolean} [options.probe=false] the caller is about to upload for
 *   real, so it may be let through as a probe of that cooldown
 * @returns {number}
 */
function getStickerCooldown (userId, { upload = false, probe = false } = {}) {
  const own = Math.max(0, ...STICKER_METHODS.map((method) => getRateLimitRemaining(method, userId)))
  if (own > 0 || !upload) return own

  const botWide = getUploadCooldownRemaining()
  // An add about to upload may be the one that goes through as a probe of
  // the bot-wide cooldown (retry-api.js): then nothing is in its way here.
  if (botWide > 0 && probe && claimUploadProbe(userId)) return 0
  return botWide
}

/**
 * A 429-shaped error for a cooldown we already know about, so callers can
 * route it through the same rendering as a real Telegram 429
 * (matchTelegramErrorReason / extractRetryAfterSeconds).
 *
 * @param {number} seconds
 * @returns {Error}
 */
function buildCooldownError (seconds) {
  const err = new Error(`Too Many Requests: retry after ${seconds}`)
  err.code = 429
  err.description = err.message
  err.parameters = { retry_after: seconds }
  err.__cachedRateLimit = true
  return err
}

module.exports = {
  getStickerCooldown,
  buildCooldownError
}
