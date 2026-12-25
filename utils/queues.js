// Bull queue handles for offloaded background work.
//
// Redis is opt-in (see utils/redis.js): when REDIS_HOST isn't set,
// queues become stubs that reject add() with a clear "not configured"
// error. This stops Bull from silently retrying a localhost connection
// forever — features that need queues (video convert, remove-bg, video
// notes) degrade visibly to users instead of hanging their updates.
const Queue = require('bull')

const REDIS_ENABLED = !!process.env.REDIS_HOST

// Keep this config minimal: Bull manages its own three clients (cmd,
// subscriber, bclient) with their own retry/blocking behaviour, and a set of
// extra ioredis options (maxRetriesPerRequest, retryStrategy, keepAlive) once
// came with lost job events.
//
// keepAlive alone is needed. The subscriber only listens, so when the Redis
// host goes down without closing the connection, nothing tells it: with the
// system default the first probe goes out after 2 h. On 2026-12-25 the host
// rebooted and for 2 h the bot heard of no finished job (about 950 video
// stickers got no answer). The converter has had the same 10 s all along.
const KEEP_ALIVE_MS = 10 * 1000

const bullRedisConfig = REDIS_ENABLED
  ? {
      host: process.env.REDIS_HOST,
      port: process.env.REDIS_PORT,
      password: process.env.REDIS_PASSWORD,
      keepAlive: KEEP_ALIVE_MS
    }
  : null

// Stub that mimics the Bull queue surface we actually use:
// add, getWaiting(Count), getRanges, getJobCounts, getJob, on. Enqueue rejects loudly;
// introspection returns empty. Nothing silently succeeds — callers that
// depend on queue completion (video/removebg paths) will see a reply-level
// error in the user-facing flow instead of a stalled handler.
function makeStubQueue (name) {
  const err = () => {
    const e = new Error(`queue[${name}] disabled: REDIS_HOST not set`)
    e.code = 'QUEUE_DISABLED'
    return e
  }
  return {
    name,
    disabled: true,
    add: () => Promise.reject(err()),
    getWaiting: () => Promise.resolve([]),
    getWaitingCount: () => Promise.resolve(0),
    getRanges: () => Promise.resolve([]),
    getJobCounts: () => Promise.resolve({ waiting: 0, active: 0, completed: 0, failed: 0, delayed: 0 }),
    getJob: () => Promise.resolve(null),
    on: () => {},
    close: () => Promise.resolve()
  }
}

// Waits share one pair of listeners per queue (utils/queue-job.js), so a few
// listeners is the norm; a count near this limit is a leak.
const MAX_LISTENERS = 50

function makeRealQueue (name) {
  const queue = new Queue(name, { redis: bullRedisConfig })
  queue.setMaxListeners(MAX_LISTENERS)
  return queue
}

const make = REDIS_ENABLED ? makeRealQueue : makeStubQueue

if (!REDIS_ENABLED) {
  console.log('[queues] REDIS_HOST not set — queues disabled (video/removebg features unavailable)')
}

const convertQueue = make('convert')
const removebgQueue = make('removebg')
const videoNoteQueue = make('videoNote')

module.exports = {
  convertQueue,
  removebgQueue,
  videoNoteQueue
}
