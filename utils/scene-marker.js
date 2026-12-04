// Which mode (scene) a user is in, kept in Redis so it outlives the process.
//
// Sessions are in memory (bot/session-store.js): a deploy or a crash wipes
// them, while the mode's reply keyboard stays on the user's screen. A photo
// sent next under /clear's "Done" then went into the selected pack as a
// sticker. The marker lets the first update after a restart know a mode was
// on (scenes/index.js decides what to do with it).
//
// Per session key: `{ c: sceneId, e: expiresAt }` with a Redis TTL of the
// time left. Written from the session store's set (after every update) only
// when the scene changes or its deadline moves by more than REFRESH_S;
// deleted when the scene is left. Read once per fresh in-memory session.
// Without REDIS_HOST it does nothing; a Redis failure never holds an update.
const log = require('./logger').scope('scene-marker')

const PREFIX = 'fstik:scene:'
const REFRESH_S = 60
const READ_TIMEOUT_MS = 300
// Only private-chat sessions run modes (bot/session-store.js getSessionKey).
const KEY_RE = /^user:\d+$/

const nowSeconds = () => Math.floor(Date.now() / 1000)

/**
 * @param {Object} opts
 * @param {Function} opts.redis () => ioredis-like client or null
 * @param {number} opts.sessionTtl seconds a scene without its own deadline
 *   (a wizard) lives: the in-memory session's TTL
 * @param {number} [opts.readWindow] seconds after process start during which
 *   markers are read; null reads always
 */
function createSceneMarker ({
  redis,
  sessionTtl,
  readWindow = null,
  uptime = () => process.uptime(),
  now = nowSeconds,
  timeoutMs = READ_TIMEOUT_MS,
  logger = log
}) {
  let warned = false
  const warnOnce = (err) => {
    if (warned) return
    warned = true
    logger.warn('Redis unavailable, modes will not survive a restart:', err?.message || err)
  }

  // The client, only when it can answer now: a disconnected ioredis queues
  // commands until it reconnects, and nothing here is worth waiting for.
  const client = () => {
    let c = null
    try { c = redis() } catch (err) { warnOnce(err) }
    return c && c.status === 'ready' ? c : null
  }

  // What the marker should say for this session: null when no live scene.
  const wanted = (session) => {
    const scenes = session?.__scenes
    if (!scenes?.current) return null
    const t = now()
    if (scenes.expires && scenes.expires < t) return null
    return { current: scenes.current, expires: scenes.expires || t + sessionTtl }
  }

  /**
   * Bring the marker in line with the session. Called after every update;
   * fire-and-forget. `session.__sceneMark` holds what was last written
   * (null: nothing; undefined: not known yet).
   */
  const sync = (key, session) => {
    if (!session || !KEY_RE.test(key || '')) return
    const want = wanted(session)
    const had = session.__sceneMark
    if (!want && !had) return
    if (want && had && had.current === want.current && Math.abs(had.expires - want.expires) <= REFRESH_S) return

    const c = client()
    if (!c) return
    session.__sceneMark = want
    const op = want
      ? c.set(PREFIX + key, JSON.stringify({ c: want.current, e: want.expires }), 'EX', Math.max(1, want.expires - now()))
      : c.del(PREFIX + key)
    Promise.resolve(op).catch((err) => {
      warnOnce(err)
      // Unknown now: the next update writes (or deletes) again.
      if (session.__sceneMark === want) session.__sceneMark = { current: '?', expires: 0 }
    })
  }

  /**
   * The marker for a session that has just been created in memory, once.
   * @returns {Promise<{current: string, expires: number}|null>}
   */
  const load = async (key, session) => {
    if (!session || session.__sceneMark !== undefined) return null
    session.__sceneMark = null
    if (!KEY_RE.test(key || '')) return null
    // Past this, every marker the previous process wrote has expired.
    if (readWindow !== null && uptime() > readWindow) return null
    const c = client()
    if (!c) return null

    let timer
    try {
      const raw = await Promise.race([
        c.get(PREFIX + key),
        new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('read timeout')), timeoutMs) })
      ])
      if (!raw) return null
      const { c: current, e: expires } = JSON.parse(raw)
      if (typeof current !== 'string' || !(expires > now())) return null
      const marker = { current, expires }
      session.__sceneMark = marker
      return marker
    } catch (err) {
      warnOnce(err)
      // Unread, maybe there: the next sync deletes it rather than leave a
      // stale mode for the next restart.
      session.__sceneMark = { current: '?', expires: 0 }
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  return { sync, load }
}

module.exports = { createSceneMarker, PREFIX, REFRESH_S }
