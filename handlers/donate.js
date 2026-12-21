const Composer = require('telegraf/composer')
const Markup = require('telegraf/markup')
const { calculateStarPrice, CREDIT_PACKAGES, priceLocale } = require('../scenes/donate')
const log = require('../utils/logger').scope('donate')
const { syncBalance } = require('../utils/session-balance')
const { paysFor } = require('../utils/payment-match')
const stripBotSuffix = require('../utils/strip-bot-suffix')

const composer = new Composer()

const donateMenu = (ctx) => ctx.scene.enter('donate')

// A purchase started on a pack's boost screen carries the pack on its Payment
// (scenes/donate.js puts it in the package buttons), so the receipt can offer
// the boost for it. A top-up from /donate or /boost has no pack: the offer is
// for the selected pack, plus "My packs" for any other, so the credit just
// bought is a tap away. Only an offer: the credit is spent when the button is
// tapped (handlers/pack-boost.js), never by the payment itself. Anything going
// wrong here only drops the button — the payment is already credited and the
// receipt must still go out.
async function boostOffer (ctx, payment) {
  const { userInfo } = ctx.session
  const packId = payment.packId || userInfo.stickerSet?._id || userInfo.stickerSet

  let stickerSet = null
  if (packId) {
    try {
      stickerSet = await ctx.db.StickerSet.findById(packId)
    } catch (error) {
      // Bought for this pack: without it there is nothing to offer.
      if (payment.packId) throw error
    }
  }
  const boostable = !!stickerSet && !stickerSet.deleted && !stickerSet.boost && !stickerSet.hide && !stickerSet.inline &&
    String(stickerSet.owner) === String(userInfo._id)

  if (payment.packId && !boostable) return null

  const rows = []
  if (boostable) {
    rows.push([{
      ...Markup.callbackButton(ctx.i18n.t('donate.btn_boost_pack', { title: stripBotSuffix(stickerSet.title) }), `boost:yes:${stickerSet._id}`),
      style: 'primary'
    }])
  }
  if (!payment.packId) rows.push([Markup.callbackButton(ctx.i18n.t('cmd.start.commands.packs'), 'packs:0')])
  return Markup.inlineKeyboard(rows)
}

// Invoice payloads are Payment _ids; a malformed one must not throw a CastError.
const findPendingPayment = (ctx, id) => ctx.db.Payment.findOne({ _id: id, status: 'pending' }).catch(() => null)

// A second tap on the same package this soon is the same intent: no second
// invoice (and no second pending Payment). Per process, which is enough for a
// double tap.
const REPEAT_TAP_MS = 5000

// Same as scenes/index.js: how long a copy waits for its top-up.
const PENDING_COPY_TTL_MS = 60 * 60 * 1000
const lastTaps = new Map()

const isRepeatTap = (key, now = Date.now()) => {
  const last = lastTaps.get(key)
  if (last && now - last < REPEAT_TAP_MS) return true
  if (lastTaps.size > 10000) {
    for (const [k, at] of lastTaps) if (now - at >= REPEAT_TAP_MS) lastTaps.delete(k)
  }
  lastTaps.set(key, now)
  return false
}

// One pending Payment per tap on a package — i.e. per real purchase intent.
// donate:buy:<amount>[:<packId>] — the pack whose boost screen it came from.
composer.action(/^donate:buy:(\d+)(?::([0-9a-f]{24}))?$/, async (ctx) => {
  await ctx.answerCbQuery().catch(() => {})

  const amount = parseInt(ctx.match[1], 10)
  if (!CREDIT_PACKAGES[amount]) return
  if (isRepeatTap(`${ctx.from.id}:${amount}`)) return

  const price = calculateStarPrice(amount, priceLocale(ctx))

  // A failed invoice must not swallow the retry tap.
  try {
    await sendPackageInvoice(ctx, amount, price)
  } catch (error) {
    lastTaps.delete(`${ctx.from.id}:${amount}`)
    throw error
  }
})

const sendPackageInvoice = async (ctx, amount, price) => {
  const payment = await ctx.db.Payment.create({
    user: ctx.session.userInfo._id,
    amount,
    price,
    currency: 'XTR',
    paymentSystem: 'telegram',
    status: 'pending',
    ...(ctx.match[2] ? { packId: ctx.match[2] } : {})
  })

  await ctx.telegram.sendInvoice(ctx.chat.id, {
    title: ctx.i18n.t('donate.invoice_title', { amount }),
    description: ctx.i18n.t('donate.description', { amount }),
    payload: payment._id.toString(),
    provider_token: '',
    currency: 'XTR',
    prices: [{ label: 'Credits', amount: price }]
  })
}

async function onPreCheckout (ctx) {
  const payment = await findPendingPayment(ctx, ctx.preCheckoutQuery.invoice_payload)

  if (!payment) {
    return ctx.answerPreCheckoutQuery(false, ctx.i18n.t('donate.error.already_donated'))
  }

  if (!paysFor(payment, ctx.preCheckoutQuery)) {
    log.error('checkout does not match its payment:', payment._id.toString(), ctx.preCheckoutQuery.currency, ctx.preCheckoutQuery.total_amount)
    return ctx.answerPreCheckoutQuery(false, ctx.i18n.t('donate.error.not_charged'))
  }

  await ctx.answerPreCheckoutQuery(true)
}

composer.on('pre_checkout_query', onPreCheckout)

const PAYMENT_NOT_RECORDED = Symbol('payment not recorded')

// The pending → paid flip and the credit commit together: a process dying
// between them can't leave a paid payment with nothing on the balance, and a
// death before the commit leaves it pending, where an audit finds it. The flip
// matches only `pending`, so a duplicated update can't credit twice; the price
// is part of the match, so a Payment changed since the check isn't credited.
// Returns null when no pending payment matched. withTransaction reruns the
// callback on a transient error, so its result starts empty on every attempt.
async function flipAndCredit (ctx, successfulPayment) {
  const session = await ctx.db.connection.startSession()
  try {
    let credited = null
    await session.withTransaction(async () => {
      credited = null
      const payment = await ctx.db.Payment.findOneAndUpdate(
        { _id: successfulPayment.invoice_payload, status: 'pending', currency: 'XTR', price: successfulPayment.total_amount },
        { $set: { status: 'paid', user: ctx.session.userInfo._id, resultData: successfulPayment } },
        { returnDocument: 'after', session }
      )
      if (!payment) return
      const user = await ctx.db.User.findByIdAndUpdate(
        ctx.session.userInfo._id,
        { $inc: { balance: payment.amount } },
        { returnDocument: 'after', projection: { balance: 1 }, session }
      )
      if (!user) throw new Error('payer not found')
      credited = { payment, user }
    })
    return credited
  } finally {
    await session.endSession()
  }
}

// Mounted before the scenes in bot/commands.js, not on this composer.
async function onSuccessfulPayment (ctx) {
  const { successful_payment: successfulPayment } = ctx.message

  // Credits only for Stars, and exactly the invoice's price: anything else is
  // set aside as `mismatch` for a look by hand, credited with nothing.
  const pending = await findPendingPayment(ctx, successfulPayment.invoice_payload)
  if (pending && !paysFor(pending, successfulPayment)) {
    log.error('payment does not match its invoice:', pending._id.toString(), successfulPayment.currency, successfulPayment.total_amount)
    await ctx.db.Payment.updateOne(
      { _id: pending._id, status: 'pending' },
      { $set: { status: 'mismatch', user: ctx.session.userInfo._id, resultData: successfulPayment } }
    ).catch((error) => log.error('could not mark payment mismatch:', pending._id.toString(), error))
    return ctx.replyWithHTML(ctx.i18n.t('donate.error.charged'))
  }

  // `user` is set to the payer — an invoice can be forwarded, and refunds
  // (handlers/admin) go to payment.user, so it must be whoever actually paid.
  const credited = await flipAndCredit(ctx, successfulPayment).catch((error) => {
    // A malformed payload isn't one of our invoices.
    if (error.name === 'CastError') return null
    log.error('payment may not be credited, check the audit before crediting by hand:', successfulPayment.invoice_payload, 'charge:', successfulPayment.telegram_payment_charge_id, 'user:', ctx.session.userInfo._id, error)
    return PAYMENT_NOT_RECORDED
  })

  if (credited === PAYMENT_NOT_RECORDED) {
    // The transaction rolled back, so the Stars are taken and nothing is
    // credited. Marked so it can be found and credited by hand; if the commit
    // did land after all, the status is no longer pending and this matches nothing.
    await ctx.db.Payment.updateOne(
      { _id: successfulPayment.invoice_payload, status: 'pending' },
      { $set: { status: 'credit_failed', user: ctx.session.userInfo._id, resultData: successfulPayment } }
    ).catch((error) => log.error('could not mark payment credit_failed:', successfulPayment.invoice_payload, error))
    return ctx.replyWithHTML(ctx.i18n.t('donate.error.charged'))
  }

  if (!credited) {
    return ctx.replyWithHTML(ctx.i18n.t('donate.error.already_donated'))
  }

  const { payment: updated, user: updatedUser } = credited

  syncBalance(ctx.session.userInfo, updatedUser.balance)

  const offer = await boostOffer(ctx, updated).catch((error) => {
    log.warn('could not offer the boost after payment:', error?.message)
    return null
  })

  // A top-up started from a copy's paid type change: back to that copy first
  // (scenes/index.js keeps it as pendingCopy, copy:resume picks it up).
  const copyWait = ctx.session.pendingCopy
  let markup = offer
  if (copyWait && Date.now() - copyWait.at < PENDING_COPY_TTL_MS) {
    // The copy is what the credit was bought for: no boost offer next to it.
    markup = Markup.inlineKeyboard([Markup.callbackButton(ctx.i18n.t('donate.btn_resume_copy'), 'copy:resume')])
  }

  return ctx.replyWithHTML(ctx.i18n.t('donate.update', {
    amount: updated.amount,
    balance: updatedUser.balance
  }), markup ? { reply_markup: markup } : {})
}

// "/start donate" and "/start boost" are routed in bot/commands.js.
composer.hears(['/donate', '/boost'], Composer.privateChat(donateMenu))

// donate:topup:<packId> comes from a pack's boost screen; the plain one from
// places without a pack (and from messages sent before the id was added).
composer.action(/^donate:topup(?::(.+))?$/, (ctx) => ctx.scene.enter('donate', { packId: ctx.match[1] || null }))

module.exports = composer
module.exports.onPreCheckout = onPreCheckout
module.exports.onSuccessfulPayment = onSuccessfulPayment
module.exports.isRepeatTap = isRepeatTap
