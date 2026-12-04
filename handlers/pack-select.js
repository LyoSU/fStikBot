const escapeHTML = require('../utils/html-escape')
const packLink = require('../utils/pack-link')
const coedit = require('../utils/coedit')
const { sendPackMenu, isOwner } = require('./pack-menu')
const { flushPendingStickers } = require('./sticker')
const stripBotSuffix = require('../utils/strip-bot-suffix')

// Select a pack by passcode: a co-edit link (/start s_<passcode>) or /public.
// Opening someone's co-edit link makes you a member with the pack's default role.
module.exports = async (ctx) => {
  const { userInfo } = ctx.session

  let passcode
  if (ctx.startPayload) passcode = ctx.startPayload.match(/^s_(.+)$/)?.[1]
  if (ctx.message?.text === '/public') passcode = 'public'

  // Without this guard findOne({ passcode: undefined }) matched the first pack
  // without a passcode — a stranger's pack, selected for the caller.
  let stickerSet = passcode
    ? await ctx.db.StickerSet.findOne({ passcode, deleted: { $ne: true } })
    : null

  // A hidden pack is only reachable by its owner — a co-edit link shouldn't
  // resurrect a pack the owner deliberately took out of the list.
  // A member the owner removed: this link no longer lets them in.
  const removed = stickerSet && !isOwner(ctx, stickerSet) && coedit.isRemoved(stickerSet, userInfo._id)
  if (!stickerSet || removed || (stickerSet.hide === true && !isOwner(ctx, stickerSet))) {
    if (!ctx.startPayload) return ctx.replyWithHTML(ctx.i18n.t('callback.pack.answerCbQuer.not_found'))
    // A dead invite link is often someone's first contact with the bot: say
    // so, then greet them as /start would instead of leaving a dead end.
    await ctx.replyWithHTML(ctx.i18n.t('coedit.link_dead'))
    return require('./start')(ctx)
  }

  let joinedText
  if (!isOwner(ctx, stickerSet) && passcode !== 'public') {
    const role = stickerSet.coedit?.defaultRole || coedit.DEFAULT_ROLE
    const added = await coedit.addMember(ctx.db, stickerSet, ctx.from, userInfo._id, role)

    if (added) {
      stickerSet = await ctx.db.StickerSet.findById(stickerSet._id)
      coedit.track(ctx.db, stickerSet, ctx.from, 'join')
      coedit.notify(ctx.db, ctx.telegram, stickerSet.owner, 'coedit.joined_notice', {
        name: escapeHTML(coedit.displayName(ctx.from)),
        title: escapeHTML(stripBotSuffix(stickerSet.title)),
        link: packLink(stickerSet)
      }, (t) => [[{ text: t('coedit.btn.manage'), callback_data: `coedit:${stickerSet._id}` }]])
      // One line in place of the menu's text: it used to repeat the role
      // under "You joined…, your role: …".
      joinedText = ctx.i18n.t('coedit.joined', {
        title: escapeHTML(stripBotSuffix(stickerSet.title)),
        link: packLink(stickerSet),
        role: coedit.roleLabel((key) => ctx.i18n.t(key), role)
      })
    }
  }

  if (stickerSet.inline) userInfo.inlineStickerSet = stickerSet
  userInfo.stickerSet = stickerSet

  await sendPackMenu(ctx, stickerSet, { text: joinedText })
  flushPendingStickers(ctx, stickerSet)
}
