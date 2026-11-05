// Pure checks always; with TEST_REPLSET_URI also a real transaction.

const assert = require('assert')
const { parseCsv, problemWith, run } = require('./credit-lost-payments')

const row = { verdict: 'lost', date: '2026-11-03T00:00:00Z', charge: 'ch1', stars: '33', credits: '1', payer_telegram_id: '777' }
const pending = { status: 'pending', currency: 'XTR', price: 33, amount: 1 }

assert.deepStrictEqual(parseCsv('a,b\n1,2\n3,4\n'), [{ a: '1', b: '2' }, { a: '3', b: '4' }])
assert.strictEqual(problemWith(row, pending, { _id: 1 }), null)
assert.match(problemWith(row, null, { _id: 1 }), /not found/)
assert.match(problemWith(row, { ...pending, status: 'paid' }, { _id: 1 }), /is paid/)
assert.match(problemWith(row, { ...pending, price: 15 }, { _id: 1 }), /price/)
assert.match(problemWith(row, { ...pending, amount: 2 }, { _id: 1 }), /credits/)
assert.match(problemWith(row, { ...pending, currency: 'USD' }, { _id: 1 }), /Stars/)
assert.match(problemWith(row, pending, null), /payer/)

async function real () {
  const { MongoClient, ObjectId } = require('mongodb')
  const client = await MongoClient.connect(process.env.TEST_REPLSET_URI)
  const db = client.db(`credit_test_${Date.now()}`)
  try {
    const paymentId = new ObjectId()
    const refunded = new ObjectId()
    await db.createCollection('users')
    await db.createCollection('payments')
    const { insertedId: userId } = await db.collection('users').insertOne({ telegram_id: 777, balance: 5 })
    await db.collection('payments').insertMany([
      { _id: paymentId, ...pending },
      { _id: refunded, ...pending, status: 'refunded' }
    ])
    const rows = [
      { ...row, payload: String(paymentId) },
      { ...row, payload: String(refunded) },
      { ...row, verdict: 'ok', payload: String(new ObjectId()) }
    ]
    const silent = () => {}

    const dry = await run({ client, db, rows, apply: false, log: silent })
    assert.deepStrictEqual(dry, { credited: 0, wouldCredit: 1, skipped: 1 })
    assert.strictEqual((await db.collection('users').findOne({ _id: userId })).balance, 5)

    const first = await run({ client, db, rows, apply: true, log: silent })
    assert.deepStrictEqual(first, { credited: 1, wouldCredit: 0, skipped: 1 })
    assert.strictEqual((await db.collection('users').findOne({ _id: userId })).balance, 6)
    const paid = await db.collection('payments').findOne({ _id: paymentId })
    assert.strictEqual(paid.status, 'paid')
    assert.strictEqual(String(paid.user), String(userId))
    assert.strictEqual(paid.resultData.telegram_payment_charge_id, 'ch1')

    const again = await run({ client, db, rows, apply: true, log: silent })
    assert.deepStrictEqual(again, { credited: 0, wouldCredit: 0, skipped: 2 })
    assert.strictEqual((await db.collection('users').findOne({ _id: userId })).balance, 6)
    console.log('real transaction OK')
  } finally {
    await db.dropDatabase()
    await client.close()
  }
}

;(process.env.TEST_REPLSET_URI ? real() : Promise.resolve(console.log('no TEST_REPLSET_URI, real part skipped')))
  .then(() => console.log('credit-lost-payments test OK'))
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })
