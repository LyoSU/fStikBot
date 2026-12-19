// End-to-end tests for runBroadcast (broadcast/runner.js) over a small
// in-memory database: cancelling at awkward moments, cleanup, shutdown. Plus
// the request timeout in broadcast/send.js.

process.env.BROADCAST_MATERIALIZE_BATCH = '2'
process.env.BROADCAST_BATCH_SIZE = '3'
process.env.BROADCAST_RATE_PER_SEC = '1000'
process.env.BROADCAST_SEND_TIMEOUT_MS = '30'
process.env.MAIN_BOT_TOKEN = '1:test'

const assert = require('assert')
const path = require('path')

const stub = (file, exports) => {
  const id = require.resolve(path.join(__dirname, '..', file))
  require.cache[id] = { id, filename: id, loaded: true, exports }
}

let doc, rows, onSend, onInsert, deleteFails

const query = (value) => {
  const q = { select: () => q, sort: () => q, limit: (n) => { value = value.slice(0, n); return q }, lean: async () => value }
  return q
}
const setPath = (target, key, value) => {
  const keys = key.split('.')
  const last = keys.pop()
  keys.reduce((node, k) => node[k], target)[last] = value
}

const db = {
  Broadcast: {
    findById: () => query(doc && { ...doc, progress: { ...doc.progress } }),
    updateOne: async (filter, update) => {
      if (filter.status && filter.status !== doc.status) return { matchedCount: 0 }
      for (const [key, value] of Object.entries(update.$set || {})) setPath(doc, key, value)
      for (const [key, value] of Object.entries(update.$inc || {})) {
        setPath(doc, key, (key.split('.').reduce((node, k) => node?.[k], doc) || 0) + value)
      }
      return { matchedCount: 1 }
    }
  },
  BroadcastRecipient: {
    insertMany: async (docs) => {
      for (const d of docs) rows.push({ ...d, _id: rows.length + 1 })
      onInsert()
    },
    find: (filter) => query(rows.filter((r) => !r.done && (!filter._id || r._id > filter._id.$gt))),
    updateMany: async (filter) => { for (const r of rows) if (filter._id.$in.includes(r._id)) r.done = true },
    deleteMany: async (filter) => {
      if (deleteFails) throw new Error('connection timed out')
      rows = rows.filter((r) => !filter._id.$in.includes(r._id))
    }
  },
  User: { updateMany: async () => {} }
}
stub('database', { db })
stub('broadcast/audiences', {
  get: () => ({ count: async () => 5, cursor: () => [1, 2, 3, 4, 5].map((id) => ({ telegram_id: id })) })
})
stub('utils/telegram', { get: () => ({ callApi: (method, payload) => onSend(payload.chat_id) }) })

const { runBroadcast } = require('../broadcast/runner')
const { sendToRecipient } = require('../broadcast/send')

let passed = 0
let failed = 0
const test = async (name, fn) => {
  doc = {
    _id: 'b1',
    name: 'test',
    status: 'sending',
    audience: { type: 'x' },
    message: { type: 'text', data: { text: 'hi' } },
    progress: { total: 0, sent: 0, failed: 0, materialized: false, lastRecipientId: null },
    errorCounts: {}
  }
  rows = []
  deleteFails = false
  onInsert = () => {}
  onSend = async () => true
  try {
    await fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (error) {
    failed++
    console.log(`  FAIL  ${name}\n        ${error.message}`)
  }
}
const run = (options) => runBroadcast({ ...doc, progress: { ...doc.progress } }, options)

;(async () => {
  await test('a campaign is sent, completed and cleaned up', async () => {
    await run()
    assert.strictEqual(doc.status, 'completed')
    assert.strictEqual(doc.progress.sent, 5)
    assert.strictEqual(rows.length, 0)
  })

  await test('a failed cleanup does not undo a completed campaign', async () => {
    deleteFails = true
    await run()
    assert.strictEqual(doc.status, 'completed')
  })

  await test('a cancel while the audience is collected sends nothing and leaves no rows', async () => {
    let sent = 0
    onSend = async () => { sent++ }
    onInsert = () => { doc.status = 'cancelled' }
    await run()
    assert.strictEqual(doc.status, 'cancelled')
    assert.strictEqual(sent, 0)
    assert.strictEqual(rows.length, 0)
  })

  await test('a cancel during a batch wins over the pause that batch asks for', async () => {
    onSend = async () => {
      doc.status = 'cancelled'
      throw Object.assign(new Error('x'), { code: 400, description: 'Bad Request: wrong file_id' })
    }
    await run()
    assert.strictEqual(doc.status, 'cancelled')
  })

  await test('a shutdown while the audience is collected goes back to the queue', async () => {
    await run({ shouldStop: () => true })
    assert.strictEqual(doc.status, 'queued')
    assert.strictEqual(doc.progress.materialized, false)
  })

  await test('a 502 is retried until delivered, once per recipient', async () => {
    const delivered = []
    let broke = false
    onSend = async (id) => {
      if (id === 3 && !broke) {
        broke = true
        throw Object.assign(new Error('Bad Gateway'), { code: 502 })
      }
      delivered.push(id)
    }
    await run()
    assert.deepStrictEqual(delivered.sort(), [1, 2, 3, 4, 5])
    assert.strictEqual(doc.progress.sent, 5)
    assert.strictEqual(doc.progress.failed, 0)
  })

  await test('the card can show how many are collected so far', async () => {
    await run()
    assert.ok(doc.progress.collected > 0)
    assert.ok(doc.progress.collected <= doc.progress.total)
  })

  await test('a campaign handed back by a shutdown is not completed by the old process', async () => {
    // The new process has claimed it by the time the old one looks again.
    let stop = false
    let sends = 0
    onSend = async () => { if (++sends === 3) stop = true; return true }
    const updateOne = db.Broadcast.updateOne
    db.Broadcast.updateOne = async (filter, update) => {
      const result = await updateOne(filter, update)
      if (update.$set?.status === 'queued') doc.status = 'sending'
      return result
    }
    try {
      await run({ shouldStop: () => stop })
    } finally {
      db.Broadcast.updateOne = updateOne
    }
    assert.strictEqual(doc.status, 'sending')
    assert.ok(rows.length > 0, 'the rest of the recipients are kept')
  })

  await test('a lost progress note does not stop the campaign', async () => {
    const updateOne = db.Broadcast.updateOne
    db.Broadcast.updateOne = async (filter, update) => {
      if (update.$set && 'progress.collected' in update.$set) throw new Error('mongo is away')
      return updateOne(filter, update)
    }
    try {
      await run()
    } finally {
      db.Broadcast.updateOne = updateOne
    }
    assert.strictEqual(doc.status, 'completed')
  })

  await test('a resumed campaign does not go back to where it was resumed', async () => {
    // Paused after the first recipient, resumed; the third batch then starts
    // with a failure.
    doc.progress.materialized = true
    doc.progress.total = 9
    doc.progress.lastRecipientId = 1
    rows = Array.from({ length: 9 }, (_, i) => ({ _id: i + 1, telegram_id: i + 1 }))
    const delivered = []
    let broke = false
    onSend = async (id) => {
      if (id === 8 && !broke) {
        broke = true
        throw Object.assign(new Error('Bad Gateway'), { code: 502 })
      }
      delivered.push(id)
    }
    await run()
    assert.deepStrictEqual(delivered.sort(), [2, 3, 4, 5, 6, 7, 8, 9])
  })

  await test('a shutdown does not wait out a rate limit', async () => {
    let stop = false
    onSend = async (id) => {
      if (id !== 1) return true
      setTimeout(() => { stop = true }, 50)
      throw Object.assign(new Error('x'), { code: 429, description: 'Too Many Requests', parameters: { retry_after: 20 } })
    }
    const started = Date.now()
    await run({ shouldStop: () => stop })
    assert.ok(Date.now() - started < 3000)
    assert.strictEqual(doc.status, 'queued')
    assert.strictEqual(doc.progress.failed, 0)
    const { shared } = require('../broadcast/rate-limiter')
    shared.nextAvailable = shared.blockedUntil = 0
  })

  await test('a request Telegram never answers is given up on', async () => {
    onSend = () => new Promise(() => {})
    await assert.rejects(sendToRecipient(doc, 1), { code: 'SEND_TIMEOUT' })
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})()
