const os = require('os')
const { db } = require('../database')
const log = require('../utils/logger').scope('broadcast:worker')
const { runBroadcast } = require('./runner')
const { STATUS } = require('./status')
const { notifyAuthor } = require('./notify')

// Single-process worker. One tick claims at most one broadcast; while it's
// running, subsequent ticks short-circuit. Multiple campaigns are processed
// sequentially — they share the global rate-limiter anyway, so parallel
// dispatch would just mean fighting for the same 25 msg/s budget.

const TICK_INTERVAL_MS = parseInt(process.env.BROADCAST_TICK_INTERVAL_MS, 10) || 5000
const LOCK_TTL_MS = parseInt(process.env.BROADCAST_LOCK_TTL_MS, 10) || 5 * 60 * 1000
const LOCK_RENEW_MS = parseInt(process.env.BROADCAST_LOCK_RENEW_MS, 10) || 2 * 60 * 1000

// Process identifier for lock auditing. Includes hostname + pid so we can
// trace which replica owns a lock at any moment from the DB alone.
const PROCESS_ID = `${os.hostname()}#${process.pid}`

let tickTimer = null
let activeRun = null // Promise of the in-flight runBroadcast, if any
let claiming = false // synchronous guard around the awaited claim
let shuttingDown = false
let lastTick = null // the latest claim attempt, for stop() to wait out

// ───────────────────────────────────────────────────────────────────────
// Atomic claim — two attempts: a fresh queued broadcast, then a stale-lock
// takeover of one that was abandoned mid-send.
// ───────────────────────────────────────────────────────────────────────
const claimNext = async () => {
  const now = new Date()
  const lockedUntil = new Date(now.getTime() + LOCK_TTL_MS)

  // Aggregation-pipeline update preserves the original startedAt across
  // resume-from-paused (paused → queued → claimed again): $ifNull keeps the
  // first value seen, while still setting it on the very first claim.
  const fresh = await db.Broadcast.findOneAndUpdate(
    {
      status: STATUS.QUEUED,
      scheduledAt: { $lte: now },
      $or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }]
    },
    [{
      $set: {
        status: STATUS.SENDING,
        lockedBy: PROCESS_ID,
        lockedUntil,
        startedAt: { $ifNull: ['$startedAt', now] }
      }
    }],
    { sort: { scheduledAt: 1 }, returnDocument: 'after', updatePipeline: true }
  )
  if (fresh) return fresh

  // Stale-lock takeover — keep startedAt as-is, just refresh the lock. A
  // released lock is `null`, which `$lt` never matches — without the `$or` a
  // campaign left in `sending` with no lock was stranded forever.
  return db.Broadcast.findOneAndUpdate(
    { status: STATUS.SENDING, $or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }] },
    { $set: { lockedBy: PROCESS_ID, lockedUntil } },
    { sort: { startedAt: 1 }, returnDocument: 'after' }
  )
}

// Lock renewal: while a broadcast is running, keep extending lockedUntil so
// another replica doesn't preempt us. Stopped automatically when runBroadcast
// resolves (either way).
const startLockRenewal = (broadcastId, onLost) => {
  return setInterval(async () => {
    try {
      const { matchedCount } = await db.Broadcast.updateOne(
        { _id: broadcastId, lockedBy: PROCESS_ID },
        { $set: { lockedUntil: new Date(Date.now() + LOCK_TTL_MS) } }
      )
      if (!matchedCount) onLost()
    } catch (err) {
      log.error('lock renewal failed:', err.message)
    }
  }, LOCK_RENEW_MS)
}

const releaseLock = (broadcastId) =>
  db.Broadcast.updateOne(
    { _id: broadcastId, lockedBy: PROCESS_ID },
    { $set: { lockedBy: null, lockedUntil: null } }
  ).catch((err) => log.error('lock release failed:', err.message))

// ───────────────────────────────────────────────────────────────────────
// Tick
// ───────────────────────────────────────────────────────────────────────
const tick = async () => {
  if (activeRun || claiming || shuttingDown) return

  // claimNext() awaits, so without a synchronous guard two ticks could both
  // pass the activeRun check and claim two campaigns in parallel.
  claiming = true
  let broadcast
  try {
    broadcast = await claimNext()
  } catch (err) {
    log.error('claim failed:', err.message)
    return
  } finally {
    claiming = false
  }
  if (!broadcast) return

  // Another process took the campaign over after our renewals failed for the
  // whole TTL: stop, or both would send.
  let lockLost = false
  const renewal = startLockRenewal(broadcast._id, () => {
    if (!lockLost) log.error(`lost the lock on broadcast ${broadcast._id}, stopping`)
    lockLost = true
  })

  activeRun = (async () => {
    try {
      await runBroadcast(broadcast, { shouldStop: () => shuttingDown || lockLost })
    } catch (err) {
      log.error(`broadcast ${broadcast._id} crashed:`, err.stack || err.message)
      // Keep the materialized recipients: a crash here is usually a transient
      // Mongo error between batches, and the admin "Retry" button re-queues
      // the campaign from its checkpoint. The TTL index on BroadcastRecipient
      // reclaims the rows if nobody ever retries.
      await db.Broadcast.updateOne(
        // Only a running campaign can fail: a cancel or a pause stays.
        { _id: broadcast._id, status: STATUS.SENDING },
        { $set: { status: STATUS.FAILED, pausedReason: String(err.message || err).slice(0, 300) } }
      ).catch(() => {})
    } finally {
      clearInterval(renewal)
      await releaseLock(broadcast._id)
      activeRun = null
      // Says nothing unless the campaign is completed, paused or failed.
      // Awaited, so that a pause during a shutdown is told before the exit.
      await notifyAuthor(broadcast._id)
    }
  })()
}

// ───────────────────────────────────────────────────────────────────────
// Public lifecycle
// ───────────────────────────────────────────────────────────────────────
const start = () => {
  if (tickTimer) return
  log.info(`worker started (process=${PROCESS_ID}, interval=${TICK_INTERVAL_MS}ms)`)
  tickTimer = setInterval(() => {
    if (activeRun || claiming) return
    lastTick = tick().catch((err) => log.error('tick error:', err.message))
  }, TICK_INTERVAL_MS)
  // Don't pin the event loop open just for this housekeeping timer.
  tickTimer.unref()
}

// Graceful drain: stop accepting new claims, let the in-flight run finish its
// current batch (runner's sendLoop checks shouldStop between batches and
// re-queues the campaign), release its lock. bot.js awaits this from its
// SIGTERM/SIGINT handler — the only place process signals are handled.
//
// Idempotent AND awaitable: whoever calls second still waits for the same
// drain instead of short-circuiting on a flag and letting the process exit.
let stopPromise = null

const stop = () => {
  if (stopPromise) return stopPromise

  shuttingDown = true
  if (tickTimer) {
    clearInterval(tickTimer)
    tickTimer = null
  }

  stopPromise = (async () => {
    // A claim still in flight may be about to take a campaign.
    await lastTick
    if (activeRun) {
      log.info('waiting for in-flight broadcast to drain...')
      await activeRun.catch(() => {})
    }
    log.info('worker stopped')
  })()

  return stopPromise
}

module.exports = { start, stop, claimNext }
