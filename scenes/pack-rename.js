const Scene = require('telegraf/scenes/base')
const Markup = require('telegraf/markup')
const {
  escapeHTML,
  countUncodeChars,
  substrUnicode
} = require('../utils')
const stripBotSuffix = require('../utils/strip-bot-suffix')
const { buildPackMenu } = require('../handlers/pack-menu')
const { cancelButton, settleQuestion } = require('../utils/wizard-question')
const { askOnCard } = require('../utils/scene-exit')

const packRename = new Scene('packRename')

const linkFor = (ctx, stickerSet) => {
  const prefix = stickerSet.packType === 'custom_emoji' ? ctx.config.emojiLinkPrefix : ctx.config.stickerLinkPrefix
  return `${prefix}${stickerSet.name}`
}

// Loads the pack and checks the caller owns it. Null on a bad id or a pack
// that isn't theirs.
const loadOwnedPack = async (ctx, id) => {
  if (!id) return null
  const stickerSet = await ctx.db.StickerSet.findById(id).catch(() => null)
  if (!stickerSet || String(stickerSet.owner) !== String(ctx.session.userInfo._id)) return null
  return stickerSet
}

// Says the limit up front, and for a pack without a boost where the
// " :: @bot" tail comes from: people renamed it again and again to drop it.
const question = (ctx, stickerSet) => {
  const boosted = !!stickerSet.boost || !!stickerSet.inline
  const max = boosted ? ctx.config.premiumCharTitleMax : ctx.config.charTitleMax
  let text = ctx.i18n.t('scenes.rename.enter_name', {
    title: escapeHTML(stripBotSuffix(stickerSet.title)),
    link: linkFor(ctx, stickerSet)
  }) + ctx.i18n.t('scenes.rename.max', { max })
  if (!boosted) text += '\n' + ctx.i18n.t('scenes.rename.suffix', { botUsername: ctx.options.username })
  const row = boosted ? [cancelButton(ctx)] : [Markup.callbackButton(ctx.i18n.t('callback.pack.btn.boost'), `boost:${stickerSet._id}`), cancelButton(ctx)]
  return {
    text,
    extra: {
      // The pack's big link preview used to dwarf this one-line question.
      disable_web_page_preview: true,
      reply_markup: Markup.inlineKeyboard([row])
    }
  }
}

packRename.enter(async (ctx) => {
  const stickerSet = await ctx.db.StickerSet.findById(ctx.match[2]).catch(() => null)

  if (!stickerSet || stickerSet.deleted) {
    await ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.not_found'))
    return ctx.scene.leave()
  }

  if (String(stickerSet.owner) !== String(ctx.session.userInfo._id)) {
    await ctx.answerCbQuery(ctx.i18n.t('coedit.no_rights'))
    return ctx.scene.leave()
  }

  // The target lives in the scene's own state. It used to be written into
  // userInfo.stickerSet, which silently switched the user's selected pack to
  // the one being renamed — and, if that write didn't persist before the next
  // update, renamed the previously selected pack instead.
  ctx.session.scene = { ...(ctx.session.scene || {}), rename: { id: String(stickerSet._id) } }
  await ctx.answerCbQuery().catch(() => {})

  // The card becomes the question; Cancel turns it back (scenes/index.js).
  const { text, extra } = question(ctx, stickerSet)
  await askOnCard(ctx, text, extra)
})

// Asked again when something other than a title arrives (scenes/index.js guard).
packRename.prompt = async (ctx) => {
  const stickerSet = await loadOwnedPack(ctx, ctx.session.scene?.rename?.id)
  return stickerSet ? question(ctx, stickerSet) : null
}

packRename.on('text', async (ctx) => {
  const stickerSet = await loadOwnedPack(ctx, ctx.session.scene?.rename?.id)

  if (!stickerSet) {
    await settleQuestion(ctx)
    await ctx.scene.leave()
    return ctx.replyWithHTML(ctx.i18n.t('coedit.no_rights'))
  }

  const titleSuffix = stickerSet.boost ? '' : ` :: @${ctx.options.username}`
  const charTitleMax = stickerSet.boost ? ctx.config.premiumCharTitleMax : ctx.config.charTitleMax

  let newTitle = ctx.message.text
  const cut = countUncodeChars(newTitle) > charTitleMax

  if (cut) newTitle = substrUnicode(newTitle, 0, charTitleMax)

  newTitle += titleSuffix

  try {
    await ctx.telegram.callApi('setStickerSetTitle', {
      name: stickerSet.name,
      title: newTitle
    })
  } catch (error) {
    const description = error?.description || error?.message || ''
    if (description.includes('STICKERSET_INVALID')) {
      await settleQuestion(ctx)
      await ctx.scene.leave()
      return ctx.replyWithHTML(ctx.i18n.t('callback.pack.answerCbQuer.not_found'))
    }
    // Anything else (e.g. a title Telegram rejects) — stay in the scene so the
    // user can simply send another title.
    return ctx.replyWithHTML(ctx.i18n.t('error.unknown'))
  }

  stickerSet.title = newTitle
  stickerSet.contentUpdatedAt = new Date()
  await stickerSet.save()

  // The question (the card it was asked in, as a rule) turns back into the
  // card instead of a second card below it.
  const asked = ctx.session.scene?.askId
  if (ctx.session.scene) ctx.session.scene.askId = null
  await settleQuestion(ctx)
  await ctx.scene.leave()

  // Back to the pack's card, with the new title in it as Telegram has it: an
  // unboosted pack keeps " :: @bot", and a card without it read as if the
  // tail were gone. A title cut to the limit says so.
  let notice = ctx.i18n.t('scenes.rename.success')
  if (cut) notice += '\n' + ctx.i18n.t('scenes.rename.cut', { max: charTitleMax })
  const { text, extra } = await buildPackMenu(ctx, stickerSet, { notice, rawTitle: true })
  const edited = asked && await ctx.telegram.editMessageText(ctx.chat.id, asked, null, text, extra).catch(() => null)
  if (edited) return edited
  if (asked) await ctx.telegram.editMessageReplyMarkup(ctx.chat.id, asked, null, { inline_keyboard: [] }).catch(() => {})
  return ctx.replyWithHTML(text, extra)
})

module.exports = packRename
