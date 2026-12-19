// Telegram API retry + transient-403 short-circuit, patched at the
// Telegram.prototype level so every `ctx.reply*`, `ctx.editMessage*`,
// `ctx.telegram.*` call inherits the behavior automatically.
//
// Two problems this solves:
//   1. 429 rate limits — retries with jitter if retry_after is short
//      enough to tolerate in a handler; otherwise fails fast. Long waits
//      belong in a background Bull queue (utils/queues.js), not in a
//      Telegraf handler slot, because the polling batch has a finite
//      handlerTimeout and 29k+ pending updates is what happens when one
//      rate-limited user parks a handler for 44s.
//   2. 403 cascades — when a user blocks the bot, any subsequent reply
//      (error-handler fallback, scene-level "something went wrong"
//      follow-up, etc.) also 403s. We cache the chat_id briefly so the
//      second/third/Nth attempt short-circuits with a synthetic 403,
//      without hitting the network.
//
// Design principle: no hardcoded method names or error-description
// strings. Uniform rules driven by payload shape and HTTP semantics.
const { reportOverflow } = require('./button-width')
const { AsyncLocalStorage } = require('async_hooks')
const Telegram = require('telegraf/telegram')
const log = require('./logger').scope('retry-api')
const { redactErrorToken } = require('./telegram-error')
const { isTransientError } = require('./transient-error')
const { logEvent } = require('./error-line')

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

// ────────────────────────────────────────────────────────────────
// Tunables — env-configurable so ops can tweak without a redeploy.
// Defaults are what we actually want in prod for a bot at ~40 rps.
// ────────────────────────────────────────────────────────────────
const RETRY_MAX_WAIT_S = parseInt(process.env.RETRY_MAX_WAIT_S, 10) || 5
const RETRY_MAX_ATTEMPTS = parseInt(process.env.RETRY_MAX_ATTEMPTS, 10) || 3
// Copy-scope tunables — a bulk pack copy is inherently long (a 60-sticker
// pack is ~120 rate-limited calls) and runs to completion even past the
// 60s handlerTimeout: telegraf races the batch against the timeout only to
// advance polling, it never aborts the handler promise. So the copy simply
// WAITS OUT whatever cooldown Telegram asks for and then continues, instead
// of failing a sticker — that's what makes a copy complete rather than
// leaving "5 copied, 55 failed". maxWait is a generous safety cap (a per-user
// sticker-creation cooldown is minutes, not hours); anything beyond it is
// treated as a genuine failure and that one sticker is skipped.
const COPY_RETRY_MAX_WAIT_S = parseInt(process.env.COPY_RETRY_MAX_WAIT_S, 10) || 300
const COPY_RETRY_MAX_ATTEMPTS = parseInt(process.env.COPY_RETRY_MAX_ATTEMPTS, 10) || 2
const BLOCKED_CACHE_TTL_MS = parseInt(process.env.BLOCKED_CACHE_TTL_MS, 10) || 60 * 1000
const BLOCKED_CACHE_MAX = parseInt(process.env.BLOCKED_CACHE_MAX, 10) || 10000
const RETRY_JITTER_MAX_MS = parseInt(process.env.RETRY_JITTER_MAX_MS, 10) || 1500
const RATE_LIMIT_CACHE_MAX = parseInt(process.env.RATE_LIMIT_CACHE_MAX, 10) || 5000
// Telegram shows a chat action for ~5s, so one per chat per window is all
// the user can ever see.
const CHAT_ACTION_INTERVAL_MS = parseInt(process.env.CHAT_ACTION_INTERVAL_MS, 10) || 4000
const CHAT_ACTION_CACHE_MAX = 10000

// ────────────────────────────────────────────────────────────────
// Copy scope
// ────────────────────────────────────────────────────────────────
// A bulk pack copy (scenes/pack-new.js) makes many sequential sticker
// calls under one user_id. Under the default fail-fast policy, a single
// long 429 caches that (method, user_id) cooldown and every remaining
// call short-circuits with a synthetic 429 — turning one stall into a
// wholesale "58 failed to copy". Calls made inside runInCopyScope() opt
// out of that cache (neither read nor write) and get a longer retry
// budget, so the copy paces itself instead of poisoning — or being
// poisoned by — the shared cooldown cache.
const copyScope = new AsyncLocalStorage()
// Calls made inside runWithOwnRetry are never retried here: their caller
// paces and retries them itself (the broadcast does, through its shared
// limiter). Retrying in both places let every send of a batch sleep out its
// own 429 and fire again together.
const ownRetryScope = new AsyncLocalStorage()

// ────────────────────────────────────────────────────────────────
// Blocked-chat cache
// ────────────────────────────────────────────────────────────────
// Any call with a chat_id or user_id that returns 403 caches that id
// for a short TTL. Subsequent targeted calls to the same id short-
// circuit with a synthetic 403 instead of hitting the network. The
// retry middleware clears the cache as soon as we see an incoming
// update from that chat — so a user who unblocks and writes back gets
// replies immediately, no TTL wait.
const blockedChats = new Map()

function cacheBlocked (chatId, description) {
  if (!chatId) return
  // LRU-ish eviction: when full, drop the oldest ~10%. Map iterates in
  // insertion order so this is O(k) without a separate heap.
  if (blockedChats.size >= BLOCKED_CACHE_MAX) {
    const toRemove = Math.floor(BLOCKED_CACHE_MAX * 0.1)
    const it = blockedChats.keys()
    for (let i = 0; i < toRemove; i++) {
      const key = it.next().value
      if (key === undefined) break
      blockedChats.delete(key)
    }
  }
  blockedChats.set(chatId, { expiresAt: Date.now() + BLOCKED_CACHE_TTL_MS, description })
}

function isBlockedCached (chatId) {
  if (!chatId) return false
  const entry = blockedChats.get(chatId)
  if (!entry) return false
  if (entry.expiresAt < Date.now()) {
    blockedChats.delete(chatId)
    return false
  }
  return true
}

function clearBlockedChat (chatId) {
  if (!chatId) return
  blockedChats.delete(chatId)
}

function buildBlockedError (chatId, method) {
  const err = new Error(`Forbidden: cached 403 for chat_id=${chatId} (${method})`)
  err.code = 403
  // Telegram's own words: not every 403 is a block, and the broadcast marks
  // the user as blocked by this text.
  err.description = blockedChats.get(chatId)?.description || 'Forbidden: bot was blocked by the user'
  err.on = { method }
  err.__cachedBlock = true
  return err
}

// ────────────────────────────────────────────────────────────────
// Rate-limit cooldown cache (method + scope id)
// ────────────────────────────────────────────────────────────────
// Symmetric to blockedChats: when a call returns 429 with retry_after
// larger than we can wait, we cache (method, scopeId) for retry_after
// seconds. Subsequent identical calls short-circuit with a synthetic
// 429 instead of hitting the network and producing another log line.
// This kills the classic post-restart "sendChatAction retry_after=7s"
// spam without a hardcoded method list — Telegram itself tells us
// which (method, target) pair is in cooldown.
//
// Scope id is REQUIRED to cache. Without one we'd key by method only,
// which collapses Telegram's per-chat / per-user / per-pack limits into
// a single global lock — one user's per-pack 429 would block every other
// user. See targetScopeId() for what counts as a scope.
const rateLimitedCalls = new Map()

function rateLimitKey (method, scopeId) {
  return `${method}:${scopeId}`
}

function cacheRateLimit (method, scopeId, retryAfterS) {
  // No scope = no caching. Method-only keys are too coarse: Telegram's
  // limits are per-chat / per-user / per-pack, never per-bot-method.
  // Caching globally turns a local stall into a system-wide lockout.
  // The cost of skipping is one extra network call next time; the upside
  // is no false-positive blocks.
  if (!scopeId) return

  if (rateLimitedCalls.size >= RATE_LIMIT_CACHE_MAX) {
    const toRemove = Math.floor(RATE_LIMIT_CACHE_MAX * 0.1)
    const it = rateLimitedCalls.keys()
    for (let i = 0; i < toRemove; i++) {
      const key = it.next().value
      if (key === undefined) break
      rateLimitedCalls.delete(key)
    }
  }
  rateLimitedCalls.set(rateLimitKey(method, scopeId), Date.now() + retryAfterS * 1000)
}

function isRateLimitCached (method, scopeId) {
  const key = rateLimitKey(method, scopeId)
  const expiresAt = rateLimitedCalls.get(key)
  if (!expiresAt) return false
  if (expiresAt < Date.now()) {
    rateLimitedCalls.delete(key)
    return false
  }
  return true
}

/**
 * Returns remaining cooldown in seconds for a (method, scopeId) pair, or
 * 0 if not cooled down. Intended for callers that want to SHORT-CIRCUIT
 * before starting expensive prep work (file download, sharp processing,
 * uploadStickerFile) that would only lead to another 429 on the real
 * action (addStickerToSet). Example: add-sticker.js checks this before
 * downloading a Telegram file that it would just re-upload anyway.
 *
 * @param {string} method
 * @param {number|string} [scopeId] chat_id, user_id, or sticker pack name
 * @returns {number} seconds remaining (0 if none)
 */
function getRateLimitRemaining (method, scopeId) {
  if (!scopeId) return 0
  const key = rateLimitKey(method, scopeId)
  const expiresAt = rateLimitedCalls.get(key)
  if (!expiresAt) return 0
  const remainingMs = expiresAt - Date.now()
  if (remainingMs <= 0) {
    rateLimitedCalls.delete(key)
    return 0
  }
  return Math.ceil(remainingMs / 1000)
}

function buildRateLimitError (method, scopeId) {
  const err = new Error(`Too Many Requests: cached 429 for ${method}@${scopeId}`)
  err.code = 429
  err.description = 'Too Many Requests: cached'
  err.on = { method }
  err.__cachedRateLimit = true
  return err
}

// ────────────────────────────────────────────────────────────────
// Bot-wide upload cooldown
// ────────────────────────────────────────────────────────────────
// The scope cache above deliberately never locks globally. Uploads are the
// exception prod logs proved: every new file (uploadStickerFile, sendDocument
// with a Buffer or URL, …) is a messages.uploadMedia under the bot's single
// MTProto account, and Telegram floods that bot-wide — 429s from different
// users and different methods all expired at the same second, cycling every
// ~5 min. Keyed per user, each new user still downloaded, uploaded and hit
// the same wall.
//
// One 429 says nothing about how wide the limit is, so the cooldown turns
// bot-wide only when upload 429s from two DIFFERENT scopes agree on the
// deadline within UPLOAD_DEADLINE_TOLERANCE_MS. Only calls that upload are
// blocked; file_id sends and everything else keep going.
const UPLOAD_DEADLINE_TOLERANCE_MS = parseInt(process.env.UPLOAD_DEADLINE_TOLERANCE_MS, 10) || 3000
const UPLOAD_EVIDENCE_MAX = 50

const uploadFloodEvidence = []
let uploadCooldownUntil = 0

// Payload fields that can carry a top-level `url` without being a file.
const NON_MEDIA_FIELDS = new Set(['reply_markup', 'link_preview_options'])

const isMediaValue = (value) => !!value && typeof value === 'object' &&
  (value.source != null || typeof value.url === 'string')

// Mirrors telegraf's includesMedia(): true when the call goes out as a
// multipart upload rather than a JSON request.
function hasUpload (data) {
  if (!data || typeof data !== 'object') return false
  return Object.entries(data).some(([key, value]) => {
    if (NON_MEDIA_FIELDS.has(key)) return false
    if (Array.isArray(value)) return value.some((item) => isMediaValue(item?.media))
    return isMediaValue(value) || isMediaValue(value?.media)
  })
}

function noteUploadRateLimit (scopeId, retryAfterS) {
  if (!scopeId) return

  const now = Date.now()
  const deadline = now + retryAfterS * 1000

  for (let i = uploadFloodEvidence.length - 1; i >= 0; i--) {
    if (uploadFloodEvidence[i].deadline <= now) uploadFloodEvidence.splice(i, 1)
  }

  const match = uploadFloodEvidence.find((entry) =>
    entry.scopeId !== scopeId &&
    Math.abs(entry.deadline - deadline) <= UPLOAD_DEADLINE_TOLERANCE_MS
  )

  uploadFloodEvidence.push({ scopeId, deadline })
  if (uploadFloodEvidence.length > UPLOAD_EVIDENCE_MAX) uploadFloodEvidence.shift()

  if (!match) return

  const until = Math.max(match.deadline, deadline)
  if (until <= uploadCooldownUntil) return

  uploadCooldownUntil = until
  log.warn(
    `bot-wide upload cooldown for ${Math.ceil((until - now) / 1000)}s: ` +
    `upload 429s from @${match.scopeId} and @${scopeId} share a deadline`
  )
}

// ── Probe ───────────────────────────────────────────────────────
// Is the limit really bot-wide? On 2026-12-09 the cooldown above turned on 33
// times and refused about 7900 adds, while Telegram itself had refused 11
// uploads in those nine hours; for 43 minutes one user was limited over and
// over and everyone else's uploads went through. The shared deadlines are
// real, what they cover is not known. So while the cooldown is on, one gated
// upload in UPLOAD_PROBE_EVERY goes to Telegram anyway and the answer is
// logged (kind upload_probe): "ok" lines say the cooldown refused uploads
// Telegram would have taken. UPLOAD_PROBE_EVERY=0 turns the probe off.
const UPLOAD_PROBE_EVERY = parseInt(process.env.UPLOAD_PROBE_EVERY ?? '20', 10) || 0
// A probe is claimed at the add's pre-check and used by its upload a moment
// later (after the download); unused, it lapses.
const UPLOAD_PROBE_TTL_MS = 60 * 1000

const uploadProbes = new Map() // scopeId → expiresAt
let gatedUploads = 0

/**
 * Whether this scope's upload goes to Telegram although the bot-wide upload
 * cooldown is on. True for the scope holding a probe and, counting gated
 * uploads, for every UPLOAD_PROBE_EVERY-th one, which then holds it. Never for
 * a scope whose own 429 is part of the evidence: its answer is known.
 *
 * @param {number|string|null} scopeId
 * @returns {boolean}
 */
function claimUploadProbe (scopeId) {
  if (!UPLOAD_PROBE_EVERY || !scopeId) return false

  const now = Date.now()
  const held = uploadProbes.get(scopeId)
  if (held) {
    if (held > now) return true
    uploadProbes.delete(scopeId)
  }
  if (uploadFloodEvidence.some((entry) => entry.scopeId === scopeId && entry.deadline > now)) return false

  gatedUploads++
  if (gatedUploads % UPLOAD_PROBE_EVERY !== 0) return false

  for (const [id, expiresAt] of uploadProbes) {
    if (expiresAt <= now) uploadProbes.delete(id)
  }
  uploadProbes.set(scopeId, now + UPLOAD_PROBE_TTL_MS)
  return true
}

// One line per probe: what Telegram said to an upload the cooldown would have
// refused. `sameDeadline` on a 429 means this scope, picked by count and not
// by its load, was told to wait until the cooldown's own deadline.
function reportUploadProbe (method, scopeId, cooldownLeft, error) {
  uploadProbes.delete(scopeId)
  const retryAfter = error?.code === 429 ? getRetryAfter(error) : null
  const outcome = !error ? 'ok' : error.code === 429 ? 'limited' : 'failed'
  logEvent('upload_probe', outcome, {
    fields: {
      method,
      outcome,
      cooldownLeft,
      retryAfter: retryAfter || undefined,
      sameDeadline: retryAfter
        ? Math.abs(Date.now() + retryAfter * 1000 - uploadCooldownUntil) <= UPLOAD_DEADLINE_TOLERANCE_MS
        : undefined,
      code: error && error.code !== 429 ? error.code : undefined
    }
  })
}

/**
 * Seconds left on the bot-wide upload cooldown, or 0 when none is active.
 * For callers that want to skip download/convert work for a file that would
 * have to be uploaded.
 *
 * @returns {number}
 */
function getUploadCooldownRemaining () {
  const remainingMs = uploadCooldownUntil - Date.now()
  return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0
}

function buildUploadCooldownError (method, seconds) {
  const err = new Error(`Too Many Requests: retry after ${seconds}`)
  err.code = 429
  err.description = err.message
  err.parameters = { retry_after: seconds }
  err.on = { method }
  err.__cachedRateLimit = true
  return err
}

// Extract the rate-limit scope id from a Bot API payload.
// Telegram applies three layers of limits on sticker ops in parallel:
// per-bot (global), per-user-owner, and per-pack. We cache on whichever
// is visible in the payload, in order of narrowness:
//   - chat_id → per-chat limits  (sendMessage, sendChatAction, …)
//   - user_id → per-user limits  (createNewStickerSet, addStickerToSet,
//                                 replaceStickerInSet,
//                                 setStickerSetThumbnail)
//   - name    → per-pack limits  (setStickerSetTitle, deleteStickerSet,
//                                 getStickerSet, …)
// Payloads with neither (deleteStickerFromSet({sticker}),
// setStickerEmojiList({sticker}), getCustomEmojiStickers({ids})) give us
// no honest scope — those identify objects, not a rate-limit boundary —
// so we return null and cacheRateLimit() skips them. One extra network
// call beats a false-positive global lock.
function targetScopeId (data) {
  if (!data || typeof data !== 'object') return null
  return data.chat_id || data.user_id || data.name || null
}

// Total bytes of top-level uploads ({ source: Buffer }) in a payload. The Bot
// API server keeps its own flood bucket for multipart uploads over 100 KB,
// keyed by exact file size — so the size is what tells that 429 apart from a
// Telegram-side FLOOD_WAIT in the logs.
function uploadBytes (data) {
  if (!data || typeof data !== 'object') return 0
  let total = 0
  for (const value of Object.values(data)) {
    if (value && Buffer.isBuffer(value.source)) total += value.source.length
  }
  return total
}

// "addStickerToSet @123 name=foo_by_bot upload=49197B" — enough context in a
// 429 log line to see WHO hit the limit and with WHAT, not just which method.
function describeCall (method, data) {
  const parts = [method]
  const scopeId = targetScopeId(data)
  if (scopeId) parts.push(`@${scopeId}`)
  if (data?.name && data.name !== scopeId) parts.push(`name=${data.name}`)
  const bytes = uploadBytes(data)
  if (bytes) parts.push(`upload=${bytes}B`)
  return parts.join(' ')
}

// ────────────────────────────────────────────────────────────────
// Chat action throttle
// ────────────────────────────────────────────────────────────────
// A batch of files fires one sendChatAction per file, all at once — 20
// "typing…" calls for one chat bought a 19s 429 and nothing visible.
// Repeats inside the window resolve locally, as Telegram would (true).
const chatActionSentAt = new Map()

function isChatActionRepeat (chatId) {
  const now = Date.now()
  const last = chatActionSentAt.get(chatId)
  if (last && now - last < CHAT_ACTION_INTERVAL_MS) return true
  if (chatActionSentAt.size >= CHAT_ACTION_CACHE_MAX) {
    for (const [id, at] of chatActionSentAt) {
      if (now - at >= CHAT_ACTION_INTERVAL_MS) chatActionSentAt.delete(id)
    }
    if (chatActionSentAt.size >= CHAT_ACTION_CACHE_MAX) chatActionSentAt.clear()
  }
  chatActionSentAt.set(chatId, now)
  return false
}

// ────────────────────────────────────────────────────────────────
// Retry
// ────────────────────────────────────────────────────────────────

/**
 * Wrap a Telegram API call with 429 retry. Uniform rule for all methods:
 *   - retry_after > maxWait → throw immediately (fail fast, let caller
 *     decide. Long waits belong in a background queue.)
 *   - retry_after ≤ maxWait → retry up to maxRetries with jitter
 *
 * Default maxWait is short (5s) because we're assumed to be in a
 * Telegraf handler. Background workers (Bull consumers) should pass
 * a longer maxWait and higher maxRetries — they're not in the polling
 * batch so they can afford to wait.
 *
 * @param {Function} fn
 * @param {Object}   [options]
 * @param {number}   [options.maxRetries=3]
 * @param {number}   [options.maxWait=5]   seconds
 * @param {string}   [options.method]      for logs
 * @param {Function} [options.onWait]      called with (retryAfterSeconds)
 *   right before each wait — lets a long-running caller (e.g. a pack copy)
 *   surface "waiting Ns for Telegram" to the user instead of a frozen UI.
 */
async function withRetry (fn, options = {}) {
  const {
    maxRetries = RETRY_MAX_ATTEMPTS,
    maxWait = RETRY_MAX_WAIT_S,
    method = 'unknown',
    onWait
  } = options

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn()
    } catch (error) {
      const retryAfter = getRetryAfter(error)

      if (!retryAfter) throw error

      if (retryAfter > maxWait) {
        log.warn(
          `429 on ${method}, retry_after=${retryAfter}s > maxWait=${maxWait}s — failing fast`
        )
        throw error
      }

      if (attempt >= maxRetries) throw error

      const waitMs = retryAfter * 1000 + Math.floor(Math.random() * RETRY_JITTER_MAX_MS)
      log.info(
        `429 on ${method}, waiting ${(waitMs / 1000).toFixed(1)}s ` +
        `(attempt ${attempt + 1}/${maxRetries})`
      )
      if (typeof onWait === 'function') {
        try { await onWait(retryAfter) } catch (_) { /* indicator is best-effort */ }
      }
      await delay(waitMs)
    }
  }
  // Unreachable — the loop either returns or throws. Explicit throw
  // makes control flow obvious to readers and linters.
  throw new Error('withRetry: exhausted retries without result')
}

// ────────────────────────────────────────────────────────────────
// Transient failures on reads
// ────────────────────────────────────────────────────────────────
// A 502/504 or a dropped connection leaves the outcome unknown, so only a
// call that changes nothing may be sent again:
// - every get* (getFile, getStickerSet, getChatMember, …), by the Bot API's
//   own naming, not a method list;
// - uploadStickerFile, which only returns a file_id — when its file is a
//   Buffer. telegraf 3 swaps a file path in the payload for a read stream
//   (core/network/client.js attachFormMedia), so a second send of the same
//   payload would carry an empty, already read stream.
// Writes are never repeated here: a repeated addStickerToSet is a duplicate
// sticker. Prod 2026-11-17: 660+ adds failed on a 502/504 from getFile /
// getStickerSet alone.
let transientDelaysMs = (process.env.TRANSIENT_RETRY_DELAYS_MS || '1000,3000')
  .split(',').map(Number).filter((ms) => Number.isFinite(ms) && ms >= 0)

const isSafeToRepeat = (method, data) => /^get[A-Z]/.test(method) ||
  (method === 'uploadStickerFile' && Buffer.isBuffer(data?.sticker?.source))

async function withTransientRetry (fn, method) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn()
    } catch (error) {
      if (attempt >= transientDelaysMs.length || !isTransientError(error)) throw error
      log.warn(`${method}: ${error.code || error.type || error.name} from Telegram, retry ${attempt + 1}`)
      await delay(transientDelaysMs[attempt])
    }
  }
}

// ────────────────────────────────────────────────────────────────
// Error helpers
// ────────────────────────────────────────────────────────────────

function isRateLimitError (error) {
  return error?.code === 429 ||
         error?.response?.error_code === 429 ||
         /too many requests/i.test(error?.description || '') ||
         /too many requests/i.test(error?.response?.description || '')
}

function getRetryAfter (error) {
  return error?.parameters?.retry_after ||
         error?.response?.parameters?.retry_after ||
         null
}

// ────────────────────────────────────────────────────────────────
// Prototype patch — install retry + blocked-cache on every Telegram
// instance. One-shot, non-reentrant.
// ────────────────────────────────────────────────────────────────

function patchTelegramPrototype () {
  if (!Telegram || !Telegram.prototype) return
  if (Telegram.prototype.__retryPatched) return

  const originalCallApi = Telegram.prototype.callApi

  Telegram.prototype.callApi = function patchedCallApi (method, data = {}, ...rest) {
    // A button label a phone would cut off, in a keyboard built at run time.
    if (data && data.reply_markup) {
      try { reportOverflow(method, data.reply_markup) } catch (_) { /* a check, never a failure */ }
    }
    const scopeId = targetScopeId(data)
    const copyStore = copyScope.getStore()
    const inCopyScope = !!copyStore
    // The caller waits out 429s itself: a cached one would only tell it to wait
    // without saying how long.
    const ownRetry = !!ownRetryScope.getStore()

    // Short-circuit: recently-seen 403 for this chat_id/user_id.
    if (scopeId && isBlockedCached(scopeId)) {
      return Promise.reject(buildBlockedError(scopeId, method))
    }

    // Short-circuit: server-confirmed 429 cooldown for (method, scope)
    // still in its retry_after window — skip the network and the log.
    // Bypassed inside a copy scope: the copy owns its retry budget and
    // must not be short-circuited by a cooldown a sibling call left.
    if (!inCopyScope && !ownRetry && isRateLimitCached(method, scopeId)) {
      return Promise.reject(buildRateLimitError(method, scopeId))
    }

    const isChatAction = method === 'sendChatAction'
    if (isChatAction && scopeId && isChatActionRepeat(scopeId)) return Promise.resolve(true)

    // Short-circuit: this call uploads a file while the bot-wide upload
    // cooldown is on. Same copy-scope bypass as above.
    const isUpload = hasUpload(data)
    // Above 0: this upload is a probe of the cooldown (see claimUploadProbe).
    let probedCooldown = 0
    if (!inCopyScope && isUpload) {
      probedCooldown = getUploadCooldownRemaining()
      if (probedCooldown > 0 && !claimUploadProbe(scopeId)) {
        return Promise.reject(buildUploadCooldownError(method, probedCooldown))
      }
    }

    const description = describeCall(method, data)
    // A chat action is stale by the time a retry could land: never wait.
    const retryOptions = inCopyScope
      ? {
          method: description,
          maxWait: copyStore.maxWait || COPY_RETRY_MAX_WAIT_S,
          maxRetries: copyStore.maxRetries ?? COPY_RETRY_MAX_ATTEMPTS,
          onWait: copyStore.onWait
        }
      : isChatAction || ownRetry
        ? { method: description, maxRetries: 0 }
        : { method: description }

    // Every error leaves callApi without the bot token: a network error's
    // message holds the request URL, token included, and it went from here
    // to logs, the chat and stored commits (see redactErrorToken).
    const send = () => originalCallApi.call(this, method, data, ...rest).catch((error) => { throw redactErrorToken(error) })
    return withRetry(
      isSafeToRepeat(method, data) ? () => withTransientRetry(send, method) : send,
      retryOptions
    ).then((result) => {
      if (probedCooldown > 0) reportUploadProbe(method, scopeId, probedCooldown)
      return result
    }).catch((error) => {
      if (probedCooldown > 0) reportUploadProbe(method, scopeId, probedCooldown, error)

      // 403 on a private chat (positive id = user_id / DM chat_id) →
      // cache briefly: "blocked by user", "user deactivated", "chat not
      // found". Groups/supergroups have negative ids and 403 there is
      // usually "not enough rights" (bot demoted) — caching would
      // silently skip all sends for TTL, so we skip groups entirely.
      if (error?.code === 403 && scopeId > 0) cacheBlocked(scopeId, error.description)

      // 429 that withRetry already decided to fail-fast on (retry_after
      // exceeds maxWait) → cache so siblings don't each re-hit the wall.
      // cacheRateLimit() refuses to cache scopeless calls (see comment
      // there) so we don't need to gate on scopeId here. Skipped inside a
      // copy scope so one long 429 can't poison the shared cooldown cache
      // and cascade-fail the rest of the copy.
      if (error?.code === 429) {
        const retryAfter = getRetryAfter(error)
        if (retryAfter && (retryAfter > RETRY_MAX_WAIT_S || isChatAction)) {
          if (!inCopyScope && !ownRetry) cacheRateLimit(method, scopeId, retryAfter)
          // Upload 429s feed bot-wide flood detection from every scope, the
          // copy included — its evidence can't short-circuit the copy itself.
          if (isUpload) noteUploadRateLimit(scopeId, retryAfter)
        }
      }

      throw error
    })
  }

  Object.defineProperty(Telegram.prototype, '__retryPatched', {
    value: true,
    writable: false,
    enumerable: false,
    configurable: false
  })
}

patchTelegramPrototype()

// ────────────────────────────────────────────────────────────────
// Middleware
// ────────────────────────────────────────────────────────────────

// Clears the blocked-chat cache the moment we see an update from that chat,
// so users who unblock don't have to wait out the TTL.
function retryMiddleware () {
  return async (ctx, next) => {
    const mcm = ctx?.update?.my_chat_member
    const isKick = mcm?.new_chat_member?.status === 'kicked'

    if (ctx.from?.id && !isKick) clearBlockedChat(ctx.from.id)
    if (ctx.chat?.id && ctx.chat.id !== ctx.from?.id && !isKick) {
      clearBlockedChat(ctx.chat.id)
    }

    return next()
  }
}

/**
 * Run `fn` inside a copy scope. Every Telegram call made during `fn` and
 * its awaited descendants (AsyncLocalStorage propagates across awaits)
 * uses bulk-copy retry semantics: longer maxWait, more attempts, and it
 * neither reads nor writes the rate-limit cooldown cache. Use it to wrap
 * the individual sticker uploads/adds of a pack copy so one long 429
 * doesn't cascade-fail every remaining sticker.
 *
 * @param {Function} fn async function to run in scope
 * @param {Object}   [options]
 * @param {Function} [options.onWait] called with (retryAfterSeconds) before
 *   each 429 wait, so the caller can show a "waiting Ns" indicator.
 * @param {number}   [options.maxWait]    seconds; overrides the copy cap for
 *   a caller that has a user waiting on one call (not a background copy)
 * @param {number}   [options.maxRetries] overrides the copy attempt count
 * @returns {*} whatever `fn` returns (its promise, forwarded)
 */
function runInCopyScope (fn, options = {}) {
  return copyScope.run({ copy: true, onWait: options.onWait, maxWait: options.maxWait, maxRetries: options.maxRetries }, fn)
}

/** Run `fn` with no retry from this module on its Telegram calls (see ownRetryScope). */
const runWithOwnRetry = (fn) => ownRetryScope.run(true, fn)

/**
 * True when called (directly or through awaits) from inside runInCopyScope.
 * Callers that pre-check the cooldown cache must skip that check here — the
 * copy deliberately ignores the cache and waits cooldowns out instead.
 *
 * @returns {boolean}
 */
function isInCopyScope () {
  return !!copyScope.getStore()
}

module.exports = {
  withRetry,
  runInCopyScope,
  runWithOwnRetry,
  isInCopyScope,
  isRateLimitError,
  getRetryAfter,
  retryMiddleware,
  clearBlockedChat,
  getRateLimitRemaining,
  getUploadCooldownRemaining,
  claimUploadProbe,
  _blockedCacheSize: () => blockedChats.size,
  _rateLimitCacheSize: () => rateLimitedCalls.size,
  _resetChatActions: () => chatActionSentAt.clear(),
  _setTransientDelays: (delays) => { transientDelaysMs = delays }
}
