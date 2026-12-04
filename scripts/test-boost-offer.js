// A purchase started from a pack's boost screen ends with a button that
// boosts that pack — an offer only, the credit is spent on the tap. And a
// boost drops the bot suffix from the title at once, quietly on failure.
// No network, no database.

process.env.LOG_LEVEL = 'silent'
process.env.BOT_TOKEN = process.env.BOT_TOKEN || '0:test'

const assert = require('assert')
const { onSuccessfulPayment } = require('../handlers/donate')
const { dropBotSuffix } = require('../handlers/pack-boost')

let failed = 0
const test = async (name, fn) => {
  try {
    await fn()
    console.log(`  PASS  ${name}`)
  } catch (error) {
    failed++
    console.log(`  FAIL  ${name}\n        ${error.stack}`)
  }
}

function paymentContext ({ packId, pack }) {
  const payment = { _id: 'p1', amount: 3, price: 60, currency: 'XTR', status: 'pending', packId }
  const user = { _id: 'u1', balance: 0 }
  const replies = []
  const ctx = {
    replies,
    session: { userInfo: { _id: 'u1', balance: 0 } },
    message: { successful_payment: { invoice_payload: 'p1', currency: 'XTR', total_amount: 60 } },
    i18n: { t: (key, params) => (params?.title ? `${key}:${params.title}` : key) },
    replyWithHTML: async (text, extra) => { replies.push({ text, extra }) },
    db: {
      connection: { startSession: async () => ({ withTransaction: (fn) => fn(), endSession: async () => {} }) },
      Payment: {
        findOne: async () => (payment.status === 'pending' ? payment : null),
        updateOne: async () => null,
        findOneAndUpdate: async (query, update) => {
          if (payment.status !== query.status) return null
          Object.assign(payment, update.$set)
          return payment
        }
      },
      User: {
        findByIdAndUpdate: async (id, update) => {
          user.balance += update.$inc.balance
          return user
        }
      },
      StickerSet: { findById: async () => pack || null }
    }
  }
  return { ctx, user }
}

;(async () => {
  console.log('boost offer test')

  await test('a purchase from a pack offers its boost and spends nothing', async () => {
    const pack = { _id: 's1', owner: 'u1', title: 'Cats :: @fStikBot', boost: false }
    const { ctx, user } = paymentContext({ packId: 's1', pack })
    await onSuccessfulPayment(ctx)
    assert.strictEqual(user.balance, 3)
    const [reply] = ctx.replies
    assert.strictEqual(reply.text, 'donate.update')
    const button = reply.extra.reply_markup.inline_keyboard[0][0]
    assert.strictEqual(button.callback_data, 'boost:yes:s1')
    assert.strictEqual(button.text, 'donate.btn_boost_pack:Cats')
  })

  await test('no offer without a pack, for a boosted one or a foreign one', async () => {
    for (const setup of [
      { packId: undefined },
      { packId: 's1', pack: { _id: 's1', owner: 'u1', title: 'x', boost: true } },
      { packId: 's1', pack: { _id: 's1', owner: 'u2', title: 'x', boost: false } },
      { packId: 's1', pack: null }
    ]) {
      const { ctx, user } = paymentContext(setup)
      await onSuccessfulPayment(ctx)
      assert.strictEqual(user.balance, 3)
      assert.strictEqual(ctx.replies.length, 1)
      assert.deepStrictEqual(ctx.replies[0].extra, {})
    }
  })

  await test('a failing pack lookup still sends the receipt', async () => {
    const { ctx, user } = paymentContext({ packId: 's1' })
    ctx.db.StickerSet.findById = () => { throw new Error('db down') }
    await onSuccessfulPayment(ctx)
    assert.strictEqual(user.balance, 3)
    assert.strictEqual(ctx.replies[0].text, 'donate.update')
  })

  const boostContext = (setTitle) => {
    const calls = { api: [], saved: [] }
    return {
      calls,
      options: { username: 'fStikBot' },
      telegram: { callApi: async (method, data) => { calls.api.push([method, data]); return setTitle(data) } },
      db: { StickerSet: { updateOne: async (query, update) => { calls.saved.push(update.$set.title) } } }
    }
  }

  await test('a boost drops the bot suffix', async () => {
    const ctx = boostContext(() => true)
    const pack = { _id: 's1', name: 'cats_by_fStikBot', title: 'Cats :: @fStikBot' }
    await dropBotSuffix(ctx, pack)
    assert.deepStrictEqual(ctx.calls.api, [['setStickerSetTitle', { name: 'cats_by_fStikBot', title: 'Cats' }]])
    assert.deepStrictEqual(ctx.calls.saved, ['Cats'])
    assert.strictEqual(pack.title, 'Cats')
  })

  await test('a failed rename keeps the title, without throwing', async () => {
    const ctx = boostContext(() => { throw Object.assign(new Error('x'), { description: 'Bad Request' }) })
    const pack = { _id: 's1', name: 'cats_by_fStikBot', title: 'Cats :: @fStikBot' }
    await dropBotSuffix(ctx, pack)
    assert.strictEqual(pack.title, 'Cats :: @fStikBot')
    assert.deepStrictEqual(ctx.calls.saved, [])
  })

  await test('a title without our suffix is left alone', async () => {
    const ctx = boostContext(() => true)
    await dropBotSuffix(ctx, { _id: 's1', name: 'a', title: 'Cats :: @OtherBot' })
    await dropBotSuffix(ctx, { _id: 's1', name: 'a', title: 'Cats' })
    assert.deepStrictEqual(ctx.calls.api, [])
  })

  const { CREDIT_PACKAGES, discountLabel, priceLocale } = require('../scenes/donate')
  const { isRepeatTap } = require('../handlers/donate')

  await test('equal price per credit means an equal discount label', async () => {
    const perCredit = (amount) => CREDIT_PACKAGES[amount].stars / amount
    const amounts = Object.keys(CREDIT_PACKAGES).map(Number)
    for (const a of amounts) {
      for (const b of amounts) {
        if (perCredit(a) === perCredit(b)) assert.strictEqual(discountLabel(a), discountLabel(b), `${a} vs ${b}`)
      }
    }
    assert.strictEqual(discountLabel(1), '')
    assert.strictEqual(discountLabel(3), ' (-20%)')
  })

  await test('the price region is fixed once, /lang does not move it', async () => {
    const ctx = { from: { language_code: 'en-US' }, session: { userInfo: { locale: 'en' } } }
    assert.strictEqual(priceLocale(ctx), 'en')
    ctx.session.userInfo.locale = 'uk'
    ctx.from.language_code = 'uk'
    assert.strictEqual(priceLocale(ctx), 'en')
    const noCode = { from: {}, session: { userInfo: { locale: 'uk' } } }
    assert.strictEqual(priceLocale(noCode), 'uk')
  })

  await test('a second tap on the same package within seconds is dropped', async () => {
    assert.strictEqual(isRepeatTap('7:5', 1000), false)
    assert.strictEqual(isRepeatTap('7:5', 3000), true)
    assert.strictEqual(isRepeatTap('7:10', 3000), false)
    assert.strictEqual(isRepeatTap('7:5', 7000), false)
  })

  if (failed) process.exit(1)
  console.log('boost offer test OK')
  process.exit(0)
})()
