const Scene = require('telegraf/scenes/base')
const Markup = require('telegraf/markup')
const { replyOrEditBanner } = require('../banners')

// Regional pricing tiers
const PRICING_TIERS = {
  // Tier 1 - Premium regions (×1.3)
  tier1: ['en', 'de', 'fr', 'ja'],
  // Tier 2 - Standard regions (×1.0)
  tier2: ['es', 'pt', 'tr', 'ar', 'zh'],
  // Tier 3 - Economy regions (×0.6)
  tier3: ['ru', 'uk', 'uz', 'kk', 'id', 'be', 'hy', 'az']
}

const TIER_MULTIPLIERS = {
  tier1: 1.3,
  tier2: 1.0,
  tier3: 0.6
}

// Base star prices; bigger packages cost less per credit.
const CREDIT_PACKAGES = {
  1: { stars: 25 }, // $0.33 base
  3: { stars: 60 }, // $0.78
  5: { stars: 100 }, // $1.30
  10: { stars: 175 }, // $2.28
  25: { stars: 375 } // $4.88
}

const PACKAGES = Object.keys(CREDIT_PACKAGES).map(Number)
const BASE_CREDIT_STARS = CREDIT_PACKAGES[1].stars

const getPricingTier = (locale) => {
  if (PRICING_TIERS.tier1.includes(locale)) return 'tier1'
  if (PRICING_TIERS.tier3.includes(locale)) return 'tier3'
  return 'tier2' // default
}

const calculateStarPrice = (credits, locale) => {
  const multiplier = TIER_MULTIPLIERS[getPricingTier(locale)]
  const stars = CREDIT_PACKAGES[credits] ? CREDIT_PACKAGES[credits].stars : credits * BASE_CREDIT_STARS
  return Math.round(stars * multiplier)
}

// The discount is worked out from the price itself, so two packages with the
// same price per credit carry the same label: 3 for 60 and 5 for 100 used to
// read "no discount" and "-20%". From base prices, not regional ones, whose
// rounding would make it drift by a percent between regions.
const discountLabel = (amount) => {
  const discount = Math.round((1 - CREDIT_PACKAGES[amount].stars / (amount * BASE_CREDIT_STARS)) * 100)
  return discount > 0 ? ` (-${discount}%)` : ''
}

// The price region is fixed the first time prices are shown and kept on the
// user: a later /lang changes the interface, not the price (it used to, 15 ⭐
// in Ukrainian against 33 ⭐ in English). It is seeded with the interface
// language — the price this person has been seeing — so nobody's price jumps
// on the first /donate after this change; Studio reads the same field.
const priceLocale = (ctx) => {
  const user = ctx.session.userInfo
  if (!user.priceLocale) {
    user.priceLocale = String(ctx.i18n?.locale() || user.locale || 'en').split('-')[0].toLowerCase()
  }
  return user.priceLocale
}

// The menu only offers packages. The invoice itself (and its pending Payment
// row) is created when the user taps one — see handlers/donate.js. Building
// five invoice links on every menu render created five pending Payments per
// view that nothing ever cleaned up.
const donateScene = new Scene('donate')

donateScene.enter(async (ctx) => {
  const locale = priceLocale(ctx)
  // Opened from a pack's boost screen: each package carries the pack, so its
  // Payment remembers it and the receipt offers the boost for that pack
  // (handlers/donate.js); "Back" returns to it.
  const packId = /^[0-9a-f]{24}$/.test(ctx.scene.state?.packId || '') ? ctx.scene.state.packId : null
  const suffix = packId ? `:${packId}` : ''

  const buttons = PACKAGES.map((amount) => {
    // A credit is one boost, hence ⚡. Language-neutral — the label used to be
    // "N Credits" in English for every locale.
    const price = calculateStarPrice(amount, locale)
    return [Markup.callbackButton(`⚡ ${amount} — ${price} ⭐${discountLabel(amount)}`, `donate:buy:${amount}${suffix}`)]
  })
  if (packId) buttons.push([Markup.callbackButton(ctx.i18n.t('donate.btn_back'), `pack_menu:${packId}`)])
  // Opened from a copy's paid type change: back to its question.
  else if (ctx.callbackQuery && ctx.session.pendingCopy) buttons.push([Markup.callbackButton(ctx.i18n.t('donate.btn_back'), 'copy:resume')])

  if (ctx.callbackQuery) await ctx.answerCbQuery().catch(() => {})

  await replyOrEditBanner(ctx, 'donate', ctx.i18n.t('donate.menu', {
    titleSuffix: ` :: @${ctx.options.username}`,
    balance: ctx.session.userInfo.balance,
    titleMax: ctx.config.charTitleMax,
    titleMaxBoost: ctx.config.premiumCharTitleMax
  }), {
    reply_markup: Markup.inlineKeyboard(buttons)
  })

  return ctx.scene.leave()
})

module.exports = donateScene
module.exports.calculateStarPrice = calculateStarPrice
module.exports.CREDIT_PACKAGES = CREDIT_PACKAGES
module.exports.discountLabel = discountLabel
module.exports.priceLocale = priceLocale
