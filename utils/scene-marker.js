// Which mode (scene) a user is in, kept in Redis so it outlives the process.
//
// Sessions are in memory (bot/session-store.js): a deploy or a crash wipes
// them, while the mode's reply keyboard stays on the user's screen. A photo
// sent next under /clear's "Done" then went into the selected pack as a
// sticker. The marker lets the first update after a restart know a mode was
// on (scenes/index.js decides what to do with it).
//
// Per session key: `{ c: sceneId, e: expiresAt }`, kept in Redis as long as
// the in-memory session would live (sessionTtl after the last write), not
// only until the mode's deadline: a mode that ended stays in the session
// until the next message, which is answered instead of acted on, and after a
// restart the same message must get the same answer. Written from the session store's set (after every update) only
// when the scene changes or its deadline moves by more than REFRESH_S;
// deleted when the scene is left. Read once per fresh in-memory session.
// Without REDIS_HOST it does nothing; a Redis failure never holds an update.
//
// The deadline written is REFRESH_S ahead of the one in memory: memory moves
// it on every update but Redis only past REFRESH_S, and the marker must never
// expire before the mode does.
const log = require('./logger').scope('scene-marker')

const PREFIX = 'fstik:scene:'
const REFRESH_S = 60
const READ_TIMEOUT_MS = 300
// Right after a start every user's first update reads at once.
const STARTUP_READ_TIMEOUT_MS = 1500
const STARTUP_S = 60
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
  startupTimeoutMs = STARTUP_READ_TIMEOUT_MS,
  logger = log
}) {
  let warned = false
  const warnOnce = (err) => {
    if (warned) return
    warned = true
    logger.warn('Redis unavailable, modes will not survive a restart:', err?.message || err)
  }

  // A marker that may exist but was not read (Redis not ready, a slow read):
  // the next sync deletes it unless a scene is written over it.
  const UNKNOWN = { current: '?', expires: 0 }
  // Sessions whose marker is being read: later updates of the same session
  // wait for that read, so the first one applies it before they go on.
  const reading = new WeakMap()

  const configured = () => {
    try { return redis() } catch (err) { warnOnce(err); return null }
  }
  // The client, only when it can answer now: a disconnected ioredis queues
  // commands until it reconnects, and nothing here is worth waiting for.
  const client = () => {
    const c = configured()
    return c && c.status === 'ready' ? c : null
  }

  // What the marker should say for this session: null when no scene. A scene
  // past its deadline is still marked while the session holds it.
  const wanted = (session) => {
    const scenes = session?.__scenes
    if (!scenes?.current) return null
    return { current: scenes.current, expires: scenes.expires || now() + sessionTtl }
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
    const ahead = want && want.expires + REFRESH_S
    const ttl = want && Math.max(1, ahead - now(), sessionTtl + REFRESH_S)
    const op = want
      ? c.set(PREFIX + key, JSON.stringify({ c: want.current, e: ahead }), 'EX', ttl)
      : c.del(PREFIX + key)
    Promise.resolve(op).catch((err) => {
      warnOnce(err)
      // Unknown now: the next update writes (or deletes) again.
      if (session.__sceneMark === want) session.__sceneMark = UNKNOWN
    })
  }

  const read = async (key, session) => {
    session.__sceneMark = null
    if (!KEY_RE.test(key || '')) return null
    // Past this, every marker the previous process wrote has expired.
    if (readWindow !== null && uptime() > readWindow) return null
    if (!configured()) return null
    const c = client()
    if (!c) {
      // Redis is there but not ready: a marker may exist, so a session that
      // leaves (or never enters) a mode must still delete it.
      session.__sceneMark = UNKNOWN
      return null
    }

    let timer
    const timedOut = new Error('read timeout')
    try {
      const raw = await Promise.race([
        c.get(PREFIX + key),
        new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(timedOut), uptime() < STARTUP_S ? startupTimeoutMs : timeoutMs)
        })
      ])
      if (!raw) return null
      const { c: current, e: expires } = JSON.parse(raw)
      // A deadline in the past is returned too: the mode ended, and the
      // message is answered as such (scenes/index.js).
      if (typeof current !== 'string' || typeof expires !== 'number') return null
      // What sync would have written for this deadline: Redis already holds
      // it REFRESH_S ahead.
      session.__sceneMark = { current, expires: expires - REFRESH_S }
      return { current, expires }
    } catch (err) {
      // Slow, not failing (a backlog after a restart): the marker is most
      // likely there and right. Left alone — deleting it would lose the mode
      // for good; a mode entered and left later overwrites and deletes it.
      if (err === timedOut) return null
      warnOnce(err)
      // Unread, maybe there: the next sync deletes it rather than leave a
      // stale mode for the next restart.
      session.__sceneMark = UNKNOWN
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * The marker for a session that has just been created in memory, once.
   * An update that arrives while the read is running waits for it and gets
   * null: the first update has restored the mode by then, and a mode it
   * leaves is not brought back.
   * @returns {Promise<{current: string, expires: number}|null>}
   */
  const load = async (key, session) => {
    if (!session) return null
    const running = reading.get(session)
    if (running) {
      await running.catch(() => {})
      return null
    }
    if (session.__sceneMark !== undefined) return null
    const pending = read(key, session)
    reading.set(session, pending)
    try {
      return await pending
    } finally {
      reading.delete(session)
    }
  }

  return { sync, load }
}

module.exports = { createSceneMarker, PREFIX, REFRESH_S }
