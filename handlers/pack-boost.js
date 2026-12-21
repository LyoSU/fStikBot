const Composer = require('telegraf/composer')
const Markup = require('telegraf/markup')
const rateLimit = require('telegraf-ratelimit')
const escapeHTML = require('../utils/html-escape')
const packLink = require('../utils/pack-link')
const { syncBalance } = require('../utils/session-balance')
const { editPackMenu, isOwner } = require('./pack-menu')
const stripBotSuffix = require('../utils/strip-bot-suffix')
const log = require('../utils/logger').scope('boost')

const composer = new Composer()

// Every boost screen edits the pack menu it was opened from and returns to it:
// "No" used to delete the menu and "Yes" left text without buttons, although
// the success text sends the user to "Rename" in that very menu.
const loadOwnedPack = async (ctx, id) => {
  const stickerSet = await ctx.db.StickerSet.findById(id).catch(() => null)

  // A pack made elsewhere has no menu: the bot can't edit it, a boost would be
  // a credit for nothing.
  if (!stickerSet || stickerSet.deleted || stickerSet.thirdParty) {
    await ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.not_found'))
    return null
  }
  if (!isOwner(ctx, stickerSet)) {
    await ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.not_owner'))
    return null
  }
  return stickerSet
}

// A boosted pack needs no suffix, so it goes at once instead of waiting for
// the next rename. Quietly: on failure the title keeps the suffix and the
// next rename drops it as before.
const dropBotSuffix = async (ctx, stickerSet) => {
  const suffix = ` :: @${ctx.options.username}`
  const title = String(stickerSet.title || '')
  if (!title.endsWith(suffix) || title.length === suffix.length) return

  const clean = title.slice(0, -suffix.length)
  try {
    await ctx.telegram.callApi('setStickerSetTitle', { name: stickerSet.name, title: clean })
  } catch (error) {
    log.warn('could not drop the bot suffix:', stickerSet.name, error?.description || error?.message)
    return
  }

  stickerSet.title = clean
  await ctx.db.StickerSet.updateOne(
    { _id: stickerSet._id },
    { $set: { title: clean, contentUpdatedAt: new Date() } }
  ).catch((error) => log.warn('could not save the title without the suffix:', stickerSet.name, error?.message))
}

composer.action(/^boost:(yes|no):(.+)$/, rateLimit({
  window: 3000,
  limit: 1,
  onLimitExceeded: (ctx) => ctx.answerCbQuery(ctx.i18n.t('error.rate_limit'))
}), async (ctx) => {
  const stickerSet = await loadOwnedPack(ctx, ctx.match[2])
  if (!stickerSet) return

  if (ctx.match[1] === 'no') {
    await ctx.answerCbQuery()
    return editPackMenu(ctx, stickerSet)
  }

  if (stickerSet.boost) {
    await ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.boosted'))
    return editPackMenu(ctx, stickerSet)
  }

  // Charge first, atomically and only when the balance covers it — the
  // session balance can be stale.
  const charged = await ctx.db.User.findOneAndUpdate(
    { _id: ctx.session.userInfo._id, balance: { $gte: 1 } },
    { $inc: { balance: -1 } },
    { returnDocument: 'after', projection: { balance: 1 } }
  )
  if (!charged) {
    // An old "Boost" button with the credits gone. The alert used to say
    // "top up in /donate", which can't be tapped in an alert, and left the
    // button in place; the screen turns into its no-credits state instead,
    // with "Buy a boost" right there.
    const user = await ctx.db.User.findById(ctx.session.userInfo._id, { balance: 1 }).catch(() => null)
    syncBalance(ctx.session.userInfo, user ? user.balance : 0)
    await ctx.answerCbQuery(ctx.i18n.t('scenes.boost.error.no_credits'))
    return showBoostScreen(ctx, stickerSet)
  }

  const boosted = await ctx.db.StickerSet.updateOne(
    { _id: stickerSet._id, boost: { $ne: true } },
    { $set: { boost: true } }
  )
  if (!boosted.modifiedCount) {
    // Someone boosted it in the meantime — give the credit back.
    await ctx.db.User.updateOne({ _id: ctx.session.userInfo._id }, { $inc: { balance: 1 } })
    return ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.boosted'))
  }

  syncBalance(ctx.session.userInfo, charged.balance)
  stickerSet.boost = true

  await ctx.answerCbQuery()
  await dropBotSuffix(ctx, stickerSet)
  return editPackMenu(ctx, stickerSet, {
    notice: ctx.i18n.t('scenes.boost.success', {
      title: escapeHTML(stripBotSuffix(stickerSet.title)),
      link: packLink(stickerSet),
      titleSuffix: escapeHTML(` :: @${ctx.options.username}`),
      titleMax: ctx.config.charTitleMax,
      titleMaxBoost: ctx.config.premiumCharTitleMax
    })
  })
})

// pack_menu:<id> — back to the pack menu from a screen that replaced it.
composer.action(/^pack_menu:(.+)$/, async (ctx) => {
  const stickerSet = await loadOwnedPack(ctx, ctx.match[1])
  if (!stickerSet) return
  await ctx.answerCbQuery()
  return editPackMenu(ctx, stickerSet)
})

composer.action(/^boost:(.+)$/, async (ctx) => {
  const stickerSet = await loadOwnedPack(ctx, ctx.match[1])
  if (!stickerSet) return
  await ctx.answerCbQuery()
  return showBoostScreen(ctx, stickerSet)
})

// The boost screen in place of the message tapped: the pack menu, or this
// screen itself when a stale "Boost" found no credits.
async function showBoostScreen (ctx, stickerSet) {
  const { balance } = ctx.session.userInfo
  const back = Markup.callbackButton(ctx.i18n.t('scenes.boost.btn.no'), `pack_menu:${stickerSet._id}`)

  // With no credits a "Boost" button could only fail; offer the purchase. The
  // pack id rides along, so the receipt can offer the boost for this pack.
  const buttons = balance >= 1
    ? [
        { ...Markup.callbackButton(ctx.i18n.t('scenes.boost.btn.yes'), `boost:yes:${stickerSet._id}`), style: 'primary' },
        Markup.callbackButton(ctx.i18n.t('scenes.boost.btn.no'), `boost:no:${stickerSet._id}`)
      ]
    : [
        { ...Markup.callbackButton(ctx.i18n.t('scenes.boost.btn.buy'), `donate:topup:${stickerSet._id}`), style: 'primary' },
        back
      ]

  // One line of what the credit buys: people were asked to pay not knowing.
  const text = ctx.i18n.t('scenes.boost.sure', {
    title: escapeHTML(stripBotSuffix(stickerSet.title)),
    link: packLink(stickerSet),
    balance,
    titleSuffix: escapeHTML(` :: @${ctx.options.username}`),
    titleMaxBoost: ctx.config.premiumCharTitleMax
  })
  const extra = {
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: Markup.inlineKeyboard([buttons])
  }

  return ctx.editMessageText(text, extra).catch(() => ctx.replyWithHTML(text, extra))
}

module.exports = composer
module.exports.dropBotSuffix = dropBotSuffix
