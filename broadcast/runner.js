const { db } = require('../database')
const log = require('../utils/logger').scope('broadcast:runner')
const audiences = require('./audiences')
const { sendToRecipient, SHORT_RETRY_AFTER_S } = require('./send')
const { shared: rateLimiter } = require('./rate-limiter')
const { classify, isSoftBan, isPauseTrigger, describe, CODE, SEND_SKIPPED } = require('./errors')
const { STATUS } = require('./status')

// Tunables
const BATCH_SIZE = parseInt(process.env.BROADCAST_BATCH_SIZE, 10) || 100
const MATERIALIZE_BATCH = parseInt(process.env.BROADCAST_MATERIALIZE_BATCH, 10) || 5000
const MATERIALIZE_CHECK_MS = 5000 // how often a cancel is looked for while collecting
const ERROR_SAMPLES_PER_BATCH = 5 // how many error samples to push per batch
const ERROR_SAMPLES_MAX = 20 // cap total samples kept on the document
// Anything above this threshold is treated as "Telegram wants us to stop",
// not "wait briefly" — the runner pauses the campaign and notifies the
// creator instead of holding the rate limiter for minutes.
const PAUSE_RETRY_AFTER_S = parseInt(process.env.BROADCAST_PAUSE_RETRY_AFTER_S, 10) || 60
// See triage().
const SYSTEMIC_MIN = 5
const TRANSIENT_RETRIES = 2
const TRANSIENT_DELAY_MS = 2000
const OUTAGE_DELAYS_MS = [5000, 15000, 30000, 60000, 120000]
const CLEANUP_BATCH = 5000

// Waits, but not past a shutdown.
const pausableDelay = async (ms, shouldStop) => {
  const until = Date.now() + ms
  while (Date.now() < until && !shouldStop()) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(500, Math.max(0, until - Date.now()))))
  }
}

const isSending = async (broadcastId) => {
  const doc = await db.Broadcast.findById(broadcastId).select('status').lean()
  return doc?.status === STATUS.SENDING
}

// ───────────────────────────────────────────────────────────────────────
// Materialization — runs once per broadcast, on first claim
// ───────────────────────────────────────────────────────────────────────
// Returns false when stopped early by a shutdown or the operator.
//
// Walks the audience cursor and bulk-inserts BroadcastRecipient rows. After
// this, the send loop iterates that collection by keyset on _id and is
// fully oblivious to the audience type.
const materialize = async (broadcast, shouldStop) => {
  const audience = audiences.get(broadcast.audience.type)
  if (!audience) throw new Error(`Unknown audience: ${broadcast.audience.type}`)

  // Re-read the flag: another replica may have finished materializing between
  // the claim and this call. Re-walking the audience would duplicate rows.
  const current = await db.Broadcast.findById(broadcast._id).select('progress.materialized').lean()
  if (current?.progress?.materialized) {
    broadcast.progress.materialized = true
    log.info(`broadcast ${broadcast._id} already materialized, skipping`)
    return true
  }

  log.info(`materializing broadcast ${broadcast._id} (audience=${broadcast.audience.type})`)

  // Quick count first → admins see "0 / N" immediately instead of "0 / 0"
  // while the cursor traversal runs. The post-walk update below corrects the
  // total to the actual number of inserted recipients (which can drift by a
  // few rows if users register/block during materialization).
  try {
    const estimate = await audience.count()
    if (estimate !== null) {
      await db.Broadcast.updateOne(
        { _id: broadcast._id },
        { $set: { 'progress.total': estimate } }
      )
      broadcast.progress.total = estimate
    }
  } catch (err) {
    log.warn(`pre-materialize count failed for ${broadcast._id}: ${err.message}`)
  }

  const stopped = async () => {
    if (!shouldStop() && await isSending(broadcast._id)) return false
    log.info(`broadcast ${broadcast._id} stopped while materializing`)
    return true
  }
  if (await stopped()) return false

  // Rows of a walk that was stopped halfway. The unique index would skip them
  // too, but only where ops have created it.
  await cleanupRecipients(broadcast._id)

  // Only for the card to show: failing to save it must not stop the campaign.
  const saveCollected = (collected) => db.Broadcast
    .updateOne({ _id: broadcast._id }, { $set: { 'progress.collected': collected } })
    .catch((err) => log.warn(`collected count not saved for ${broadcast._id}: ${err.message}`))
  await saveCollected(0)

  const cursor = audience.cursor()
  let buffer = []
  let total = 0

  const flush = async () => {
    if (!buffer.length) return
    try {
      await db.BroadcastRecipient.insertMany(buffer, { ordered: false })
    } catch (err) {
      // A retried materialization re-inserts rows the previous attempt already
      // wrote. With the unique (broadcastId, telegram_id) index those come back
      // as duplicate-key errors and are exactly what we want to ignore —
      // ordered:false means every non-duplicate row still landed.
      // err.code is only the first failure's: with a list, all of it counts.
      const isDuplicateOnly = err.writeErrors?.length
        ? err.writeErrors.every((e) => (e.code ?? e.err?.code) === 11000)
        : err.code === 11000
      if (!isDuplicateOnly) throw err
    }
    buffer = []
  }

  let checkedAt = Date.now()
  for await (const doc of cursor) {
    if (doc?.telegram_id) {
      buffer.push({ broadcastId: broadcast._id, telegram_id: doc.telegram_id })
      total++
    }
    // By the clock too: an "active" audience finds 5000 people in minutes.
    if (shouldStop() || buffer.length >= MATERIALIZE_BATCH || Date.now() - checkedAt >= MATERIALIZE_CHECK_MS) {
      checkedAt = Date.now()
      await flush()
      // The walk can take minutes. Leaving `materialized` false makes the next
      // claim walk again from the start.
      if (await stopped()) return false
      await saveCollected(total)
    }
  }
  if (await stopped()) return false
  await flush()

  await db.Broadcast.updateOne(
    { _id: broadcast._id, status: STATUS.SENDING },
    { $set: { 'progress.total': total, 'progress.materialized': true } }
  )

  broadcast.progress.total = total
  broadcast.progress.materialized = true

  // Audience drift check: warn loudly if the actual recipient count diverges
  // by >5% from what the operator saw at confirm-time. Doesn't block dispatch
  // — the operator may have scheduled the campaign days ago and accept drift.
  const snapshot = broadcast.audience && broadcast.audience.snapshotCount
  if (snapshot && Math.abs(total - snapshot) / snapshot > 0.05) {
    log.warn(
      `broadcast ${broadcast._id} audience drift: snapshot=${snapshot} actual=${total} ` +
      `(${(((total - snapshot) / snapshot) * 100).toFixed(1)}%)`
    )
  }

  log.info(`materialized broadcast ${broadcast._id}: ${total} recipients`)
  return true
}

// ───────────────────────────────────────────────────────────────────────
// Per-batch dispatch
// ───────────────────────────────────────────────────────────────────────
const dispatchBatch = async (broadcast, recipients, shouldStop) => {
  return Promise.all(recipients.map(async (recipient) => {
    if (!(await rateLimiter.acquire(shouldStop))) {
      return { telegramId: recipient.telegram_id, ok: false, err: { code: SEND_SKIPPED } }
    }
    try {
      await sendToRecipient(broadcast, recipient.telegram_id, shouldStop)
      return { telegramId: recipient.telegram_id, ok: true }
    } catch (err) {
      return { telegramId: recipient.telegram_id, ok: false, err }
    }
  }))
}

// Only a 429 send.js could not absorb reaches the runner. One longer than
// this pauses the campaign; with SHORT_RETRY_AFTER_S=30 and
// PAUSE_RETRY_AFTER_S=60 the 31–60s window used to fall between the two and
// those recipients were lost for good.
const isLongRateLimit = (err) => {
  const retryAfter = err.parameters?.retry_after
  return !retryAfter || retryAfter > Math.min(PAUSE_RETRY_AFTER_S, SHORT_RETRY_AFTER_S)
}

// The same failure across at least half of the batch is not about the
// recipients. The minimum keeps a handful of odd users at the tail of a big
// audience from pausing the campaign; a campaign smaller than that (a test to
// a few admins) has to fail whole.
const isSystemic = (count, batchSize, total) =>
  count >= Math.min(SYSTEMIC_MIN, total || SYSTEMIC_MIN) && count * 2 >= batchSize

// Sends a shutdown skipped say nothing about Telegram: counted in, 49 timeouts
// out of 49 tries looked like half a batch and were written off.
const attempted = (results) =>
  results.filter((r) => r.ok || classify(r.err) !== CODE.NOT_SENT).length

// Telegram refusing the post itself (bad button URL, revoked token, …) answers
// every recipient with the same unclassified error and lets nobody through.
// Returns that error text, or null.
const findRejectedPost = (results, total) => {
  if (results.some((r) => r.ok)) return null
  const counts = new Map()
  for (const r of results) {
    if (classify(r.err) !== CODE.OTHER) continue
    const text = describe(r.err)
    counts.set(text, (counts.get(text) || 0) + 1)
  }
  for (const [text, count] of counts) {
    if (isSystemic(count, attempted(results), total)) return text
  }
  return null
}

// Decide, per result, whether the recipient has to be sent to again, and
// whether the campaign has to pause.
//
// `retries` is what the send loop remembers between batches (newRetries):
// - a recipient gets TRANSIENT_RETRIES more tries after a transient failure
//   and is then counted failed, so one broken chat can't hold the campaign;
// - when most of the batch fails that way Telegram is down. Those rounds don't
//   use up anyone's tries, and after OUTAGE_DELAYS_MS runs out the campaign
//   pauses with nobody written off.
//
// A timed-out send may have been delivered, so it is never repeated on its
// own — only when most of the batch timed out, after a pause and a resume.
const newRetries = () => ({ tries: new Map(), outageRounds: 0 })

const triage = (results, retries, total) => {
  const codes = results.map((r) => (r.ok ? null : classify(r.err)))
  const count = (code) => codes.filter((c) => c === code).length

  const outage = isSystemic(count(CODE.TRANSIENT), attempted(results), total)
  const outagePause = outage && retries.outageRounds >= OUTAGE_DELAYS_MS.length
  const timeoutPause = isSystemic(count(CODE.TIMEOUT), attempted(results), total)
  const rejectedPost = findRejectedPost(results, total)

  const isPause = (r, code) => isPauseTrigger(code) ||
    (code === CODE.RATE_LIMIT && isLongRateLimit(r.err)) ||
    (code === CODE.TRANSIENT && outagePause) ||
    (code === CODE.TIMEOUT && timeoutPause) ||
    (code === CODE.OTHER && rejectedPost !== null && describe(r.err) === rejectedPost)

  const pauseIdx = results.findIndex((r, i) => codes[i] && isPause(r, codes[i]))
  const retry = results.map((r, i) => Boolean(codes[i]) && (
    isPause(r, codes[i]) ||
    codes[i] === CODE.RATE_LIMIT ||
    codes[i] === CODE.NOT_SENT ||
    (codes[i] === CODE.TRANSIENT && (outage || (retries.tries.get(r.telegramId) || 0) < TRANSIENT_RETRIES))
  ))

  // How long to wait before the next batch. An outage waits longer each time.
  let wait = 0
  results.forEach((r, i) => {
    if (!retry[i]) return retries.tries.delete(r.telegramId)
    if (codes[i] !== CODE.TRANSIENT) return
    wait = TRANSIENT_DELAY_MS
    if (!outage) retries.tries.set(r.telegramId, (retries.tries.get(r.telegramId) || 0) + 1)
  })
  if (outage) {
    wait = OUTAGE_DELAYS_MS[retries.outageRounds] || 0
    retries.outageRounds++
  } else if (results.some((r, i) => !retry[i])) {
    // Somebody got a final answer, so Telegram works. A batch of nothing but
    // rate limits proves nothing.
    retries.outageRounds = 0
  }

  return {
    retry,
    pauseReason: pauseIdx >= 0 ? buildPauseReason(results[pauseIdx].err) : null,
    wait,
    outage
  }
}

const buildPauseReason = (err) => {
  const code = classify(err)
  if (code === CODE.RATE_LIMIT) {
    const retryAfter = err && err.parameters && err.parameters.retry_after
    return `Telegram rate limit: retry_after=${retryAfter}s`
  }
  return `${code}: ${describe(err)}`
}

// Convert raw send results into Mongo updates + side effects:
//   - increment counters
//   - record up to N error samples (capped at ERROR_SAMPLES_MAX via $slice)
//   - flag unreachable users (bulk update on User.blocked)
//   - pause the campaign when triage() says so
//
// The checkpoint `lastRecipientId` stops right before the first recipient that
// has to be sent to again. The batch was sent concurrently, so recipients
// after that one may already be handled: those are counted now and marked
// `done`, and only the ones triage() picked are sent again. They used to get
// the post a second time.
const applyBatchResults = async (broadcast, recipients, results, retries = newRetries()) => {
  const { retry, pauseReason, wait, outage } = triage(results, retries, broadcast.progress.total)
  const stopIdx = retry.indexOf(true)
  const stopped = stopIdx >= 0
  const processable = results.filter((result, index) => !retry[index])
  const doneAfterStop = stopped
    ? recipients.filter((recipient, index) => index > stopIdx && !retry[index]).map((recipient) => recipient._id)
    : []

  for (const result of results) {
    const retryAfter = !result.ok && classify(result.err) === CODE.RATE_LIMIT && result.err.parameters?.retry_after
    // Cool the shared limiter so the retried recipients and later batches wait.
    if (retryAfter) rateLimiter.cooldown(retryAfter)
  }

  const inc = { 'progress.sent': 0, 'progress.failed': 0 }
  const samples = []
  const softBans = []

  for (const r of processable) {
    if (r.ok) {
      inc['progress.sent'] += 1
      continue
    }

    inc['progress.failed'] += 1
    const code = classify(r.err)
    inc[`errorCounts.${code}`] = (inc[`errorCounts.${code}`] || 0) + 1

    if (isSoftBan(code)) softBans.push(r.telegramId)

    if (samples.length < ERROR_SAMPLES_PER_BATCH) {
      samples.push({
        telegram_id: r.telegramId,
        code,
        message: describe(r.err),
        at: new Date()
      })
    }
  }

  // Checkpoint advances only past results we definitively processed. If pause
  // hit at index 0, lastRecipientId stays unchanged — the whole batch retries.
  const checkpointIdx = (stopped ? stopIdx : results.length) - 1
  const nextLastRecipientId = checkpointIdx >= 0
    ? recipients[checkpointIdx]._id
    : broadcast.progress.lastRecipientId

  const update = { $inc: inc, $set: {} }
  if (nextLastRecipientId) update.$set['progress.lastRecipientId'] = nextLastRecipientId
  if (samples.length) {
    update.$push = { errorSamples: { $each: samples, $slice: -ERROR_SAMPLES_MAX } }
  }
  if (!Object.keys(update.$set).length) delete update.$set

  if (doneAfterStop.length) {
    await db.BroadcastRecipient.updateMany({ _id: { $in: doneAfterStop } }, { $set: { done: true } })
  }

  // One write for the results and the pause, so a crash can't keep the one
  // without the other. The operator may have cancelled while the batch was in
  // flight: a pause must not bring the campaign back, the results still count.
  let saved = false
  if (pauseReason) {
    const { matchedCount } = await db.Broadcast.updateOne(
      { _id: broadcast._id, status: STATUS.SENDING },
      { ...update, $set: { ...update.$set, status: STATUS.PAUSED, pausedReason: pauseReason } }
    )
    saved = matchedCount > 0
  }
  if (!saved) await db.Broadcast.updateOne({ _id: broadcast._id }, update)

  // The next batch that stops at its first recipient falls back to this. Left
  // at the value the run started with, it sent a resumed campaign back to the
  // place it was resumed from, and everyone since got the post again.
  broadcast.progress.lastRecipientId = nextLastRecipientId

  if (softBans.length) {
    await db.User.updateMany(
      { telegram_id: { $in: softBans } },
      { $set: { blocked: true } }
    ).catch((err) => log.error('failed to flag soft-banned users:', err.message))
  }

  return { pauseReason, nextLastRecipientId, wait, outage }
}

// ───────────────────────────────────────────────────────────────────────
// Main send loop
// ───────────────────────────────────────────────────────────────────────
// True when everyone has been dealt with, false when stopped before that.
const sendLoop = async (broadcast, shouldStop) => {
  let lastId = broadcast.progress.lastRecipientId
  const retries = newRetries()

  while (true) {
    // Graceful shutdown: stop at a batch boundary and hand the campaign back
    // to the queue. The checkpoint is already persisted, so the next boot
    // resumes exactly here; before this the whole in-flight batch was re-sent
    // and the lock lingered until its TTL expired.
    if (shouldStop()) {
      await db.Broadcast.updateOne(
        { _id: broadcast._id, status: STATUS.SENDING },
        { $set: { status: STATUS.QUEUED } }
      )
      log.info(`broadcast ${broadcast._id} re-queued for shutdown`)
      return false
    }

    // Cheap status check — one indexed read per batch (100 sends).
    // Lets cancel/pause from the admin UI take effect within seconds.
    const fresh = await db.Broadcast.findById(broadcast._id).select('status').lean()
    if (!fresh) {
      log.warn(`broadcast ${broadcast._id} disappeared mid-flight`)
      return false
    }
    if (fresh.status !== STATUS.SENDING) {
      log.info(`broadcast ${broadcast._id} stopped: status=${fresh.status}`)
      return false
    }

    // A cooldown left by the previous campaign can last an hour. Wait for it
    // here, where a cancel and a shutdown are noticed, not inside the batch.
    const cooldown = rateLimiter.cooldownLeft()
    if (cooldown > 0) {
      await pausableDelay(Math.min(cooldown, 5000), shouldStop)
      continue
    }

    const filter = { broadcastId: broadcast._id, done: { $ne: true } }
    if (lastId) filter._id = { $gt: lastId }

    const recipients = await db.BroadcastRecipient
      .find(filter)
      .sort({ _id: 1 })
      .limit(BATCH_SIZE)
      .lean()

    if (!recipients.length) return true

    const results = await dispatchBatch(broadcast, recipients, shouldStop)
    const { pauseReason, nextLastRecipientId, wait, outage } =
      await applyBatchResults(broadcast, recipients, results, retries)

    if (pauseReason) {
      log.warn(`broadcast ${broadcast._id} paused: ${pauseReason}`)
      return false
    }

    // Mirror in-memory cursor with the persisted checkpoint, so subsequent
    // batches resume from the same place even if pause split the batch.
    lastId = nextLastRecipientId || lastId

    if (outage) log.warn(`broadcast ${broadcast._id}: Telegram is failing, next try in ${wait / 1000}s`)
    if (wait) await pausableDelay(wait, shouldStop)
  }
}

// ───────────────────────────────────────────────────────────────────────
// Public entry: run one broadcast end-to-end
// ───────────────────────────────────────────────────────────────────────
const runBroadcast = async (broadcast, { shouldStop = () => false } = {}) => {
  log.info(`starting broadcast ${broadcast._id} "${broadcast.name}"`)

  let drained = false
  let ready = broadcast.progress.materialized
  if (!ready) {
    try {
      ready = await materialize(broadcast, shouldStop)
    } catch (err) {
      const doc = await db.Broadcast.findById(broadcast._id).select('status').lean()
      if (doc?.status !== STATUS.CANCELLED) throw err
      log.warn(`broadcast ${broadcast._id} cancelled while materializing: ${err.message}`)
    }
  }

  if (ready) {
    drained = await sendLoop(broadcast, shouldStop)
  } else {
    // Still `sending` means a shutdown stopped it: hand it back to the queue.
    await db.Broadcast.updateOne(
      { _id: broadcast._id, status: STATUS.SENDING },
      { $set: { status: STATUS.QUEUED } }
    )
  }

  // Conditional, so a cancel that landed meanwhile stays a cancel. Only after a
  // drained queue: a campaign handed back by a shutdown may be `sending` again
  // by now, in the process that took it over.
  if (drained) {
    await db.Broadcast.updateOne(
      { _id: broadcast._id, status: STATUS.SENDING },
      { $set: { status: STATUS.COMPLETED, completedAt: new Date() } }
    )
  }

  const finalDoc = await db.Broadcast.findById(broadcast._id).select('status progress').lean()
  if (!finalDoc) return

  if (finalDoc.status === STATUS.COMPLETED) {
    log.info(`broadcast ${broadcast._id} completed: ${finalDoc.progress.sent}/${finalDoc.progress.total}`)
  }

  // Cancelled too: the admin handler cleans up at once, but rows inserted by a
  // materialization still running at that moment came after it.
  if (finalDoc.status === STATUS.COMPLETED || finalDoc.status === STATUS.CANCELLED) {
    // The campaign is over either way; leftovers fall to the TTL index.
    await cleanupRecipients(broadcast._id, shouldStop).catch((err) => {
      log.warn(`recipient cleanup failed for ${broadcast._id}: ${err.message}`)
    })
  }
}

// Delete a campaign's materialized queue. In batches: one deleteMany over a
// million rows outlives the connection's 30s socket timeout. A shutdown leaves
// the rest to the TTL index.
const cleanupRecipients = async (broadcastId, shouldStop = () => false) => {
  while (!shouldStop()) {
    const rows = await db.BroadcastRecipient.find({ broadcastId }).select('_id').limit(CLEANUP_BATCH).lean()
    if (!rows.length) return
    await db.BroadcastRecipient.deleteMany({ _id: { $in: rows.map((row) => row._id) } })
  }
}

module.exports = { runBroadcast, cleanupRecipients, applyBatchResults }
