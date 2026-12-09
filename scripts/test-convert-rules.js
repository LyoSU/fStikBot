// Unit tests for utils/video-convert-rules.js and the queue helpers it feeds:
// the convert queue keeps the policy's order (Boost first, ru and heavy owners
// later) without letting any wait grow unbounded, "too busy" is decided at
// enqueue on the same rank as before, and a job the converter dropped as too
// old reads as load, not as a broken video.

process.env.LOG_LEVEL = 'error'
const assert = require('assert')
const {
  convertRank, convertDelay, convertPriority, queueTooBusy, isTooOld, convertFailure, jobFields
} = require('../utils/video-convert-rules')
const { runQueueJob, followQueueJob } = require('../utils/queue-job')

let passed = 0
let failed = 0

async function test (name, fn) {
  try {
    await fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (error) {
    failed++
    console.log(`  FAIL  ${name}`)
    console.log(`        ${error.stack}`)
  }
}

const T = Date.UTC(2026, 9, 26, 19, 0, 0)
const SECOND = 1000
const boost = { boost: true, locale: 'ru', videoPacks: 900 }
const plain = { locale: 'uk', videoPacks: 0 }
const heavy = { locale: 'uk', videoPacks: 300 }
const ru = { locale: 'ru', videoPacks: 300 }

// The order Bull serves: lowest priority first, ties by arrival.
const served = (jobs) => [...jobs].sort((a, b) => a.priority - b.priority || a.at - b.at).map((job) => job.name)

;(async () => {
  console.log('convert-rules')

  await test('added together, Boost goes first, then plain, heavy owners, ru', () => {
    const jobs = [
      { name: 'ru', at: T, priority: convertPriority(ru, T) },
      { name: 'heavy', at: T, priority: convertPriority(heavy, T) },
      { name: 'plain', at: T, priority: convertPriority(plain, T) },
      { name: 'boost', at: T, priority: convertPriority(boost, T) }
    ]
    assert.deepStrictEqual(served(jobs), ['boost', 'plain', 'heavy', 'ru'])
  })

  await test('a waiting job is overtaken only by jobs added within its own delay', () => {
    const worst = convertDelay(ru)
    const old = { name: 'old ru', at: T, priority: convertPriority(ru, T) }
    // A Boost video added just after the delay runs out comes after it.
    const late = { name: 'late boost', at: T + (worst + 1) * SECOND, priority: convertPriority(boost, T + (worst + 1) * SECOND) }
    const early = { name: 'early boost', at: T + (worst - 5) * SECOND, priority: convertPriority(boost, T + (worst - 5) * SECOND) }

    assert.deepStrictEqual(served([late, old, early]), ['early boost', 'old ru', 'late boost'])
  })

  await test('no tier waits unbounded: every delay is capped, Boost gives none', () => {
    assert.strictEqual(convertDelay(boost), 0)
    assert.ok(convertDelay({ locale: 'ru', videoPacks: 1e6 }) <= 5 * 60, 'the worst head start is a few minutes')
    assert.strictEqual(convertDelay({ locale: 'uk', videoPacks: 1e6 }), convertDelay({ locale: 'uk', videoPacks: 300 }))
    assert.ok(convertDelay(plain) < convertDelay(heavy) && convertDelay(heavy) < convertDelay(ru))
  })

  await test('priorities are small positive integers, never Bull\'s "no priority" 0', () => {
    const p = convertPriority(boost, T)
    assert.ok(Number.isInteger(p) && p > 0 && p < 2 ** 31)
    assert.strictEqual(convertPriority(boost, Date.UTC(2026, 0, 1)), 1)
  })

  await test('too busy is judged at enqueue on the policy\'s rank, as before', () => {
    assert.strictEqual(convertRank(boost), 5)
    assert.strictEqual(convertRank({ locale: 'ru', videoPacks: 9 }), 43)
    assert.strictEqual(queueTooBusy(201, convertRank(ru)), true)
    assert.strictEqual(queueTooBusy(201, convertRank(heavy)), true)
    assert.strictEqual(queueTooBusy(201, convertRank(plain)), false)
    assert.strictEqual(queueTooBusy(200, convertRank(ru)), false)
  })

  await test('a job dropped as too old is load: high-load text, timeout metric, no log chat', () => {
    for (const reason of ['host ::: too_old: waited 700000 ms, limit 600000 ms', 'host ::: Job timeout - older than 600000ms', 'timeout']) {
      assert.deepStrictEqual(convertFailure(reason), {
        code: 'too_old', level: 'warn', i18nKey: 'sticker.add.error.timeout', metric: 'timeout', logChat: false
      })
    }
    assert.deepStrictEqual(convertFailure('host ::: ffmpeg exited with code 1'), {
      code: 'failed', level: 'error', i18nKey: 'sticker.add.error.convert', metric: 'convert', logChat: true
    })
    assert.strictEqual(isTooOld(undefined), false)
  })

  await test('a file the converter could not read is the file: its own words, a warning, no log chat', () => {
    assert.deepStrictEqual(convertFailure('05e1453a7060 ::: Source file is corrupt or incomplete (ffprobe could not read it)'), {
      code: 'bad_input', level: 'warn', i18nKey: 'sticker.add.error.invalid_file', metric: 'convert', logChat: false
    })
  })

  await test('a file the converter could not download says so', () => {
    for (const reason of ['05e1453a7060 ::: Failed to download file: HTTP 404', '3534f3271ebb ::: Download timeout (socket idle)', 'host ::: Download wall-clock timeout after 60000ms']) {
      assert.deepStrictEqual(convertFailure(reason), {
        code: 'download', level: 'warn', i18nKey: 'error.download', metric: 'convert', logChat: false
      })
    }
    // An ffmpeg failure that only mentions a download is still a failure.
    assert.strictEqual(convertFailure('host ::: ffmpeg error (exit 234): ...').code, 'failed')
  })

  await test('a queue line names the job, its priority and its wait', () => {
    assert.deepStrictEqual(jobFields({ id: 123456789, opts: { priority: 26000000 }, timestamp: 1000, processedOn: 61000 }), {
      jobId: '123456789', priority: 26000000, waitMs: 60000
    })
    assert.deepStrictEqual(jobFields({ id: 1, opts: {} }), { jobId: '1', priority: undefined, waitMs: undefined })
  })

  // A Bull-like queue: global events from an emitter, jobs by id.
  const EventEmitter = require('events')
  const fakeQueue = (jobs = {}) => Object.assign(new EventEmitter(), {
    name: 'convert',
    getJob: async (id) => jobs[id] || null
  })
  const doneJob = (returnvalue) => ({ isCompleted: async () => true, isFailed: async () => false, returnvalue })

  await test('a job kept for a returning waiter stays in Redis; others go at once', async () => {
    const added = []
    let next = 1
    const queue = fakeQueue()
    queue.add = async (data, opts) => {
      added.push(opts)
      const job = { id: next++, opts: {}, queue }
      setImmediate(() => queue.emit('global:completed', job.id, JSON.stringify({ content: 'x' })))
      return job
    }

    const kept = await runQueueJob(queue, {}, { timeoutMs: 1000, priority: 7, keepSeconds: 600 })
    await runQueueJob(queue, {}, { timeoutMs: 1000 })

    assert.deepStrictEqual(kept, { result: { content: 'x' } })
    assert.deepStrictEqual(added[0], { priority: 7, attempts: 1, removeOnComplete: { age: 600 }, removeOnFail: { age: 600 } })
    assert.strictEqual(added[1].removeOnComplete, true)
    assert.strictEqual(added[1].removeOnFail, true)
  })

  await test('following a found job: its result, or its failure with the converter\'s reason', async () => {
    const queue = fakeQueue({ 2: doneJob({ content: 'y' }), 4: doneJob({}) })
    const ok = await followQueueJob(queue, { id: 2, opts: {}, queue }, { timeoutMs: 1000 })
    assert.deepStrictEqual(ok, { result: { content: 'y' } })

    const pending = followQueueJob(queue, { id: 3, opts: {}, queue }, { timeoutMs: 1000 })
    setImmediate(() => queue.emit('global:failed', 3, 'h ::: too_old: waited'))
    const old = await pending
    assert.strictEqual(old.error, 'failed')
    assert.ok(isTooOld(old.cause.message))

    const empty = await followQueueJob(queue, { id: 4, opts: {}, queue }, { timeoutMs: 1000 })
    assert.deepStrictEqual(empty, { error: 'failed' })
  })

  await test('waits share one pair of listeners, and a timed-out wait leaves nothing behind', async () => {
    const { waitForJob, pendingWaits } = require('../utils/queue-job')
    const queue = fakeQueue()
    const waits = Array.from({ length: 20 }, (_, i) => waitForJob({ id: 100 + i, queue }, 20))
    assert.strictEqual(queue.listenerCount('global:completed'), 1)
    assert.strictEqual(queue.listenerCount('global:failed'), 1)
    assert.strictEqual(pendingWaits(queue), 20)
    const outcomes = await Promise.all(waits)
    assert.ok(outcomes.every((o) => o.error === 'timeout'))
    assert.strictEqual(pendingWaits(queue), 0, 'a job that never ends keeps no waiter')
  })

  await test('two waits on one job both get its result; an unrelated event changes nothing', async () => {
    const { waitForJob, pendingWaits } = require('../utils/queue-job')
    const queue = fakeQueue()
    const a = waitForJob({ id: 7, queue }, 1000)
    const b = waitForJob({ id: 7, queue }, 1000)
    queue.emit('global:completed', 8, '{}')
    assert.strictEqual(pendingWaits(queue), 2)
    queue.emit('global:completed', 7, JSON.stringify({ content: 'z' }))
    assert.deepStrictEqual(await a, { result: { content: 'z' } })
    assert.deepStrictEqual(await b, { result: { content: 'z' } })
    assert.strictEqual(pendingWaits(queue), 0)
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed) process.exit(1)
})()
