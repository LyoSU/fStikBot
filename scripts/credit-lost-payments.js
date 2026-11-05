// Credits the payments the audit (scripts/audit-star-payments.js) found `lost`:
// Stars charged, payment still pending, nothing on the balance. Only for what
// the owner decided to credit. Prints what it would do; writes only with --apply.
//
// Usage:
//   MONGODB_URI=... node scripts/credit-lost-payments.js --csv report.csv [--apply]
//
// Safe to repeat: the payment flips from pending to paid in one transaction with
// the credit, as handlers/donate.js does, so a credited payment no longer matches.
// It sends nobody a message. Output carries no ids.

const fs = require('fs')

function parseCsv (text) {
  const [header, ...lines] = text.trim().split('\n').map((line) => line.split(','))
  return lines.map((cells) => Object.fromEntries(header.map((name, index) => [name, cells[index]])))
}

// Why this row must not be credited; null when it may.
function problemWith (row, payment, user) {
  if (!payment) return 'payment not found'
  if (payment.status !== 'pending') return `payment is ${payment.status}`
  if (payment.currency !== 'XTR') return 'not a Stars payment'
  if (payment.price !== Number(row.stars)) return 'price differs from the charge'
  if (payment.amount !== Number(row.credits)) return 'credits differ from the audit'
  if (!user) return 'payer not found'
  return null
}

async function creditOne ({ client, db, row, payment, user }) {
  const session = client.startSession()
  let credited = false
  try {
    await session.withTransaction(async () => {
      credited = false
      const flipped = await db.collection('payments').findOneAndUpdate(
        { _id: payment._id, status: 'pending' },
        {
          $set: {
            status: 'paid',
            user: user._id,
            // /refund finds a payment by this charge id.
            resultData: {
              currency: 'XTR',
              total_amount: Number(row.stars),
              telegram_payment_charge_id: row.charge,
              creditedByHand: true
            }
          }
        },
        { session }
      )
      if (!flipped) return
      await db.collection('users').updateOne({ _id: user._id }, { $inc: { balance: payment.amount } }, { session })
      credited = true
    })
  } finally {
    await session.endSession()
  }
  return credited
}

async function run ({ client, db, rows, apply, log = console.log }) {
  const { ObjectId } = require('mongodb')
  const lost = rows.filter((row) => row.verdict === 'lost')
  const summary = { credited: 0, wouldCredit: 0, skipped: 0 }

  for (const row of lost) {
    const payment = await db.collection('payments').findOne({ _id: new ObjectId(row.payload) })
    const user = await db.collection('users').findOne({ telegram_id: Number(row.payer_telegram_id) }, { projection: { _id: 1 } })
    const problem = problemWith(row, payment, user)
    const label = `${row.date.slice(0, 10)} ${row.stars} Stars, ${row.credits} credit(s)`

    if (problem) {
      summary.skipped++
      log(`SKIP ${label}: ${problem}`)
    } else if (!apply) {
      summary.wouldCredit++
      log(`WOULD CREDIT ${label}`)
    } else if (await creditOne({ client, db, row, payment, user })) {
      summary.credited++
      log(`CREDITED ${label}`)
    } else {
      summary.skipped++
      log(`SKIP ${label}: no longer pending`)
    }
  }
  return summary
}

async function main () {
  const { MongoClient } = require('mongodb')
  const args = process.argv.slice(2)
  const csv = args[args.indexOf('--csv') + 1]
  if (!args.includes('--csv') || !csv) throw new Error('--csv report.csv is required')
  if (!process.env.MONGODB_URI) throw new Error('Set MONGODB_URI')

  const client = await MongoClient.connect(process.env.MONGODB_URI)
  try {
    const db = client.db(process.env.MONGODB_DB || 'fStikBot')
    const summary = await run({ client, db, rows: parseCsv(fs.readFileSync(csv, 'utf8')), apply: args.includes('--apply') })
    console.log(JSON.stringify(summary))
  } finally {
    await client.close()
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message)
    process.exit(1)
  })
}

module.exports = { parseCsv, problemWith, run }
