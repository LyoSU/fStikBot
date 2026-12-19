// Unit tests for applyBatchResults (broadcast/runner.js): what a batch of
// send results does to the counters, the checkpoint and the campaign status.
// The database and the sender are stubbed through require.cache.

const assert = require('assert')
const path = require('path')

const calls = []
const stub = (file, exports) => {
  const id = require.resolve(path.join(__dirname, '..', file))
  require.cache[id] = { id, filename: id, loaded: true, exports }
}
stub('database', {
  db: {
    Broadcast: { updateOne: async (filter, update) => { calls.push({ model: 'Broadcast', filter, update }); return { matchedCount: 1 } } },
    BroadcastRecipient: { updateMany: async (filter, update) => { calls.push({ model: 'BroadcastRecipient', filter, update }) } },
    User: { updateMany: async (filter, update) => { calls.push({ model: 'User', filter, update }) } }
  }
})
stub('broadcast/send', { sendToRecipient: async () => {}, SHORT_RETRY_AFTER_S: 30 })

const { applyBatchResults } = require('../broadcast/runner')
const { shared: rateLimiter } = require('../broadcast/rate-limiter')

let passed = 0
let failed = 0

async function test (name, fn) {
  calls.length = 0
  broadcast = { _id: 'b1', progress: { lastRecipientId: 'r0', total: 1000 } }
  rateLimiter.nextAvailable = 0
  rateLimiter.blockedUntil = 0
  try {
    await fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (error) {
    failed++
    console.log(`  FAIL  ${name}`)
    console.log(`        ${error.message}`)
  }
}

let broadcast
const recipients = (n) => Array.from({ length: n }, (_, i) => ({ _id: `r${i + 1}`, telegram_id: 100 + i }))
const ok = (i) => ({ telegramId: 100 + i, ok: true })
const rateLimited = (i, seconds) => ({ telegramId: 100 + i, ok: false, err: { code: 429, parameters: { retry_after: seconds } } })
const blocked = (i) => ({ telegramId: 100 + i, ok: false, err: { code: 403, description: 'Forbidden: bot was blocked by the user' } })
const badMedia = (i) => ({ telegramId: 100 + i, ok: false, err: { code: 400, description: 'Bad Request: wrong file_id' } })

const broadcastUpdate = () => calls.find((c) => c.model === 'Broadcast').update
const pauseUpdate = () => calls.find((c) => c.model === 'Broadcast' && c.update.$set?.status === 'paused')
const failure = (i, code, description) => ({ telegramId: 100 + i, ok: false, err: { code, description, message: description } })
const retriesWith = (tries, outageRounds = 0) => ({ tries: new Map(tries), outageRounds })
const times = (n, fn) => Array.from({ length: n }, (_, i) => fn(i))
const markedDone = () => calls.filter((c) => c.model === 'BroadcastRecipient').flatMap((c) => c.filter._id.$in)

;(async () => {
  await test('a clean batch advances the checkpoint to its last recipient', async () => {
    const result = await applyBatchResults(broadcast, recipients(3), [ok(0), ok(1), ok(2)])
    assert.strictEqual(result.nextLastRecipientId, 'r3')
    assert.strictEqual(result.pauseReason, null)
    assert.strictEqual(broadcastUpdate().$inc['progress.sent'], 3)
  })

  await test('a short 429 is retried: checkpoint stops before it, not counted failed', async () => {
    const result = await applyBatchResults(broadcast, recipients(4), [ok(0), rateLimited(1, 5), ok(2), blocked(3)])
    assert.strictEqual(result.pauseReason, null, 'must not pause')
    assert.strictEqual(result.nextLastRecipientId, 'r1')
    const { $inc } = broadcastUpdate()
    assert.strictEqual($inc['progress.sent'], 2)
    assert.strictEqual($inc['progress.failed'], 1, 'only the blocked user failed')
    assert.deepStrictEqual(markedDone(), ['r3', 'r4'])
  })

  await test('a short 429 cools the shared limiter', async () => {
    const before = Date.now()
    await applyBatchResults(broadcast, recipients(1), [rateLimited(0, 7)])
    assert.ok(rateLimiter.nextAvailable >= before + 7000)
  })

  await test('a short 429 on the first recipient keeps the old checkpoint', async () => {
    const result = await applyBatchResults(broadcast, recipients(2), [rateLimited(0, 5), ok(1)])
    assert.strictEqual(result.nextLastRecipientId, 'r0')
    assert.deepStrictEqual(markedDone(), ['r2'])
  })

  await test('invalid media still pauses the campaign', async () => {
    const result = await applyBatchResults(broadcast, recipients(3), [ok(0), badMedia(1), ok(2)])
    assert.ok(result.pauseReason)
    assert.strictEqual(pauseUpdate().filter.status, 'sending', 'a cancelled campaign must stay cancelled')
    assert.strictEqual(result.nextLastRecipientId, 'r1')
  })

  await test('a long 429 still pauses the campaign', async () => {
    const result = await applyBatchResults(broadcast, recipients(2), [ok(0), rateLimited(1, 120)])
    assert.ok(/rate limit/i.test(result.pauseReason))
  })

  await test('a pause after a short 429 pauses, checkpoint at the earlier stop', async () => {
    const result = await applyBatchResults(broadcast, recipients(4), [ok(0), rateLimited(1, 5), ok(2), badMedia(3)])
    assert.ok(result.pauseReason)
    assert.strictEqual(result.nextLastRecipientId, 'r1')
    assert.deepStrictEqual(markedDone(), ['r3'])
  })

  await test('a 502 is sent again, not written off', async () => {
    const result = await applyBatchResults(broadcast, recipients(3), [ok(0), failure(1, 502, 'Bad Gateway'), ok(2)])
    assert.strictEqual(result.nextLastRecipientId, 'r1')
    assert.ok(result.wait > 0)
    assert.strictEqual(broadcastUpdate().$inc['progress.failed'], 0)
    assert.deepStrictEqual(markedDone(), ['r3'])
  })

  await test('one chat that keeps failing is counted failed after two more tries', async () => {
    const result = await applyBatchResults(broadcast, recipients(3), [ok(0), failure(1, 502, 'Bad Gateway'), ok(2)], retriesWith([[101, 2]]))
    assert.strictEqual(result.nextLastRecipientId, 'r3')
    assert.strictEqual(result.wait, 0)
    assert.strictEqual(broadcastUpdate().$inc['errorCounts.transient'], 1)
  })

  await test('an outage is waited out, then pauses with nobody written off', async () => {
    const down = times(10, (i) => failure(i, 'ECONNRESET', 'socket hang up'))
    const waiting = await applyBatchResults(broadcast, recipients(10), down, retriesWith([], 4))
    assert.strictEqual(waiting.pauseReason, null)
    assert.strictEqual(waiting.outage, true)
    calls.length = 0
    const paused = await applyBatchResults(broadcast, recipients(10), down, retriesWith([], 5))
    assert.ok(paused.pauseReason)
    assert.strictEqual(paused.nextLastRecipientId, 'r0')
    assert.strictEqual(broadcastUpdate().$inc['progress.failed'], 0)
  })

  await test('a post Telegram rejects for everyone pauses the campaign', async () => {
    const result = await applyBatchResults(broadcast, recipients(10),
      [blocked(0), ...times(9, (i) => failure(i + 1, 400, 'Bad Request: BUTTON_URL_INVALID'))])
    assert.ok(/BUTTON_URL_INVALID/.test(result.pauseReason))
    assert.strictEqual(result.nextLastRecipientId, 'r1')
    assert.strictEqual(broadcastUpdate().$inc['progress.failed'], 1)
  })

  await test('a few odd errors among delivered messages do not pause', async () => {
    const result = await applyBatchResults(broadcast, recipients(10),
      times(10, (i) => i < 6 ? failure(i, 400, 'Bad Request: odd') : ok(i)))
    assert.strictEqual(result.pauseReason, null)
    assert.strictEqual(result.nextLastRecipientId, 'r10')
  })

  await test('a lone timeout is not sent again; a batch of them pauses', async () => {
    const lone = await applyBatchResults(broadcast, recipients(2), [ok(0), failure(1, 'SEND_TIMEOUT', 'no answer')])
    assert.strictEqual(lone.nextLastRecipientId, 'r2')
    const all = await applyBatchResults(broadcast, recipients(6), times(6, (i) => failure(i, 'SEND_TIMEOUT', 'no answer')))
    assert.ok(/timeout/.test(all.pauseReason))
  })

  await test('tries are counted per recipient, not per round', async () => {
    const retries = retriesWith([[101, 2]])
    const result = await applyBatchResults(broadcast, recipients(3), [ok(0), ok(1), failure(2, 502, 'Bad Gateway')], retries)
    assert.strictEqual(result.nextLastRecipientId, 'r2', 'the first failure of r3 is retried')
    assert.deepStrictEqual([...retries.tries], [[102, 1]], 'a delivered recipient is forgotten')
  })

  await test('an outage does not use up tries, and rate limits do not end it', async () => {
    const retries = retriesWith([], 2)
    await applyBatchResults(broadcast, recipients(6), times(6, (i) => failure(i, 502, 'Bad Gateway')), retries)
    assert.strictEqual(retries.outageRounds, 3)
    assert.strictEqual(retries.tries.size, 0)
    await applyBatchResults(broadcast, recipients(6), times(6, (i) => rateLimited(i, 5)), retries)
    assert.strictEqual(retries.outageRounds, 3)
    await applyBatchResults(broadcast, recipients(1), [ok(0)], retries)
    assert.strictEqual(retries.outageRounds, 0)
  })

  await test('a campaign to three people pauses when all three fail alike', async () => {
    const small = { _id: 'b2', progress: { lastRecipientId: null, total: 3 } }
    const result = await applyBatchResults(small, recipients(3), times(3, (i) => failure(i, 400, 'Bad Request: BUTTON_URL_INVALID')))
    assert.ok(result.pauseReason)
  })

  await test('sends skipped by a shutdown are neither counted nor lost', async () => {
    const result = await applyBatchResults(broadcast, recipients(3), [ok(0), failure(1, 'SEND_SKIPPED', ''), failure(2, 'SEND_SKIPPED', '')])
    assert.strictEqual(result.nextLastRecipientId, 'r1')
    assert.strictEqual(broadcastUpdate().$inc['progress.failed'], 0)
  })

  await test('timeouts cut short by a shutdown pause the campaign, nobody is written off', async () => {
    const results = times(10, (i) => i < 4 ? failure(i, 'SEND_TIMEOUT', '') : failure(i, 'SEND_SKIPPED', ''))
    const result = await applyBatchResults({ ...broadcast, progress: { lastRecipientId: null, total: 4 } }, recipients(10), results)
    assert.ok(result.pauseReason)
    assert.strictEqual(result.nextLastRecipientId, null)
    assert.strictEqual(broadcastUpdate().$inc['progress.failed'], 0)
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})()
