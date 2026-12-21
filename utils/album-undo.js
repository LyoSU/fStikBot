// What an album put into a pack, for its "Undo" button (handlers/album-undo.js).
//
// Kept in Redis, not in the session: a deploy must not turn the button into a
// dead one, and a video of the album lands from the convert worker's results,
// possibly in another process. Without Redis there is no button.
const crypto = require('crypto')
const { convertQueue } = require('./queues')
const log = require('./logger').scope('album-undo')

const PREFIX = 'fstik:album:'
const TTL_S = 6 * 60 * 60
const TIMEOUT_MS = 1500
// Tells "nothing of it is in the pack yet" (videos still converting) from
// "too long ago".
const SENTINEL = '-'

// The client, only when it can answer now: a disconnected ioredis queues
// commands until it reconnects.
const client = () => {
  const redis = convertQueue.disabled ? null : convertQueue.client
  return redis?.status === 'ready' ? redis : null
}

// Undo is an extra: a Redis failure gives `fallback`, never an error.
const ask = async (run, fallback) => {
  const redis = client()
  if (!redis) return fallback
  let timer
  try {
    return await Promise.race([
      run(redis),
      new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('Redis timeout')), TIMEOUT_MS) })
    ])
  } catch (err) {
    log.warn('failed:', err.message)
    return fallback
  } finally {
    clearTimeout(timer)
  }
}

const newId = () => crypto.randomBytes(8).toString('hex')

/** Notes stickers (row ids) as the album's; true when that was stored. */
const remember = (id, stickerIds) => ask(async (redis) => {
  await redis.sadd(PREFIX + id, SENTINEL, ...stickerIds.map(String))
  await redis.expire(PREFIX + id, TTL_S)
  return true
}, false)

/** The album's sticker row ids; null when it is too old, undefined when Redis can't say. */
const stickersOf = (id) => ask(async (redis) => {
  const members = await redis.smembers(PREFIX + id)
  return members.length ? members.filter((member) => member !== SENTINEL) : null
}, undefined)

/** From here on the album's videos still converting stay out of the pack. */
const cancel = (id) => ask((redis) => redis.set(`${PREFIX}${id}:off`, '1', 'EX', TTL_S), null)

const isCancelled = async (id) => !!id && await ask((redis) => redis.exists(`${PREFIX}${id}:off`), 0) === 1

module.exports = { newId, remember, stickersOf, cancel, isCancelled }
