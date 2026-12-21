// In-memory Telegraf session.
//
// For a single-process bot (PM2, 6h restarts) Redis sessions were net
// negative: free-tier latency spikes, +1 network write per update, extra
// failure surface. Only which mode (scene) is on is kept across a restart,
// in a small Redis marker (see sceneMarker below).
//
// Redis is still used for multi-process state that genuinely needs
// persistence (broadcast campaigns — see utils/messaging.js).
const session = require('telegraf/session')
const { createSceneMarker } = require('../utils/scene-marker')

const SESSION_TTL_SECONDS = 60 * 60 // 1 hour — telegraf checks expires on read

function getSessionKey (ctx) {
  if ((ctx.from && ctx.chat && ctx.chat.id === ctx.from.id) || (!ctx.chat && ctx.from)) {
    return `user:${ctx.from.id}`
  }
  if (ctx.from && ctx.chat) {
    return `${ctx.from.id}:${ctx.chat.id}`
  }
  return undefined
}

// telegraf/session stores `{ session, expires }`; the default `new Map()`
// never evicts. Wrap it so idle keys get collected and the Map doesn't
// grow unbounded over a long-running process.
const MEM_MAX = 50000
const MEM_SWEEP_MS = 5 * 60 * 1000

function createMemoryStore () {
  const data = new Map()
  const interval = setInterval(() => {
    const now = Date.now()
    for (const [key, entry] of data) {
      if (entry && entry.expires && entry.expires < now) data.delete(key)
    }
    if (data.size > MEM_MAX) {
      // Drop oldest entries by insertion order until under limit.
      const excess = data.size - MEM_MAX
      let i = 0
      for (const key of data.keys()) {
        if (i++ >= excess) break
        data.delete(key)
      }
    }
  }, MEM_SWEEP_MS)
  if (interval.unref) interval.unref()
  return data
}

const store = createMemoryStore()

// The current mode (scene) also goes to Redis, so a restart doesn't drop it
// silently (utils/scene-marker.js). The bot's Redis is Bull's: no client of
// our own. Markers live at most SESSION_TTL_SECONDS and a minute, so after
// that long up there is nothing left from the previous process to read.
const sceneMarker = createSceneMarker({
  redis: () => {
    if (!process.env.REDIS_HOST) return null
    const { convertQueue } = require('../utils/queues')
    return convertQueue.disabled ? null : convertQueue.client
  },
  sessionTtl: SESSION_TTL_SECONDS,
  readWindow: SESSION_TTL_SECONDS + 5 * 60
})

// telegraf/session saves the session after every update: that is when the
// marker is brought in line with it.
//
// A missing (or expired) session is created here, at once, rather than by
// telegraf on save: updates that arrive together for a cold session (an
// album, a double tap right after a restart) used to get one `{}` each, each
// restored the mode on its own, and the slowest one's save won — a mode left
// by "Done" came back with it. Now they share one session object.
const sessionStore = {
  get: (key) => {
    const now = Date.now()
    let entry = store.get(key)
    if (!entry || (entry.expires && entry.expires < now)) {
      entry = { session: {}, expires: now + SESSION_TTL_SECONDS * 1000 }
      store.set(key, entry)
    }
    return entry
  },
  set: (key, value) => {
    store.set(key, value)
    sceneMarker.sync(key, value && value.session)
  }
}

function sessionMiddleware () {
  return session({ store: sessionStore, getSessionKey, ttl: SESSION_TTL_SECONDS })
}

// The live session of a user in a chat, for work that ends outside an update
// (a converted video); undefined when there is none. Never creates one.
function peekSession (userId, chatId) {
  const entry = store.get(getSessionKey({ from: { id: userId }, chat: { id: chatId } }))
  return entry && !(entry.expires && entry.expires < Date.now()) ? entry.session : undefined
}

module.exports = {
  sessionMiddleware,
  peekSession,
  getSessionKey,
  sceneMarker,
  _sessionCount: () => store.size
}
