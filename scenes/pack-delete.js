const Scene = require('telegraf/scenes/base')
const Markup = require('telegraf/markup')
const { match } = require('telegraf-i18n')
const { escapeHTML } = require('../utils')
const { humanizeTelegramError } = require('../utils/telegram-error')
const packLink = require('../utils/pack-link')
const stripBotSuffix = require('../utils/strip-bot-suffix')
const { clearKeyboard } = require('../utils/scene-exit')

// If the pack we just deleted was the selected one, drop it — otherwise the
// next sticker is uploaded into a set that no longer exists and the user only
// finds out via a raw Telegram error.
const clearSelectedPack = (ctx, deletedId) => {
  const selected = ctx.session?.userInfo?.stickerSet
  if (!selected) return
  const selectedId = selected._id || selected
  if (selectedId.toString() !== deletedId.toString()) return

  ctx.session.userInfo.stickerSet = null
  if (ctx.session.userInfo.inlineStickerSet) {
    const inlineId = ctx.session.userInfo.inlineStickerSet._id || ctx.session.userInfo.inlineStickerSet
    if (inlineId.toString() === deletedId.toString()) ctx.session.userInfo.inlineStickerSet = null
  }
}

// file_unique_ids of the pack's stickers in Telegram's order, without the
// placeholder; from our own rows when Telegram can't be read.
const packOrder = async (ctx, id, name) => {
  const stickerSet = await ctx.db.StickerSet.findById(id).select('placeholderFileUniqueId').lean()
  const placeholder = stickerSet?.placeholderFileUniqueId
  try {
    const set = await ctx.telegram.callApi('getStickerSet', { name })
    return set.stickers.map((sticker) => sticker.file_unique_id).filter((uid) => uid !== placeholder)
  } catch (error) {
    const rows = await ctx.db.Sticker.find({ stickerSet: id, deleted: { $ne: true }, placeholder: { $ne: true } })
      .sort({ _id: 1 }).select('fileUniqueId').lean()
    return rows.map((row) => row.fileUniqueId).filter((uid) => uid !== placeholder)
  }
}

// The confirm keyboard goes away, and the way on is the list of the packs
// that are left.
const replyDeleted = async (ctx, text) => {
  await clearKeyboard(ctx)
  return ctx.replyWithHTML(text, {
    reply_markup: Markup.inlineKeyboard([
      [Markup.callbackButton(ctx.i18n.t('cmd.start.commands.packs'), 'packs:null')]
    ])
  })
}

const packDelete = new Scene('packDelete')

packDelete.enter(async (ctx) => {
  const stickerSet = await ctx.db.StickerSet.findById(ctx.match[1])

  if (!stickerSet) return ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.not_found'))

  if (stickerSet.owner.toString() !== ctx.session.userInfo.id.toString()) {
    await ctx.answerCbQuery(ctx.i18n.t('coedit.no_rights'))
    return ctx.scene.leave()
  }

  await ctx.deleteMessage().catch(() => {})

  ctx.session.scene = {
    id: 'packDelete',
    data: {
      id: stickerSet._id,
      name: stickerSet.name,
      title: stickerSet.title
    }
  }

  await ctx.replyWithHTML(ctx.i18n.t('scenes.delete_pack.enter', {
    link: packLink(stickerSet),
    title: escapeHTML(stripBotSuffix(stickerSet.title))
  }), {
    disable_web_page_preview: true,
    // The confirmation used to be typed by hand; the keyboard had only Cancel.
    reply_markup: Markup.keyboard([
      [{ text: ctx.i18n.t('scenes.delete_pack.confirm'), style: 'danger' }],
      [{ text: ctx.i18n.t('scenes.btn.cancel') }]
    ]).resize()
  })
})

packDelete.hears(match('scenes.delete_pack.confirm'), async (ctx) => {
  if (!ctx.session.scene?.data) return ctx.scene.leave()

  const { id, name, title } = ctx.session.scene.data
  const successText = title
    ? `${ctx.i18n.t('scenes.delete_pack.success').trimEnd()}\n\n📦 <b>${escapeHTML(stripBotSuffix(title))}</b>`
    : ctx.i18n.t('scenes.delete_pack.success')

  // The order the pack has now, for a restore: read before it is gone.
  const order = await packOrder(ctx, id, name)

  try {
    await ctx.telegram.callApi('deleteStickerSet', { name })
  } catch (error) {
    const description = error?.description || error?.message || ''

    if (description.includes('STICKERSET_INVALID')) {
      // Pack already gone in Telegram — clean DB and treat as success.
      await ctx.db.StickerSet.deleteOne({ _id: id })
      clearSelectedPack(ctx, id)
      await replyDeleted(ctx, successText)
      return ctx.scene.leave()
    }

    return ctx.replyWithHTML(humanizeTelegramError(ctx, error), {
      reply_markup: Markup.keyboard([
        [
          { text: ctx.i18n.t('scenes.btn.cancel') }
        ]
      ]).resize()
    })
  }

  const deletedAt = new Date()
  await ctx.db.StickerSet.updateOne({ _id: id }, { deleted: true, ownerDeletedAt: deletedAt, deletedOrder: order })
  await ctx.db.Sticker.updateMany({
    stickerSet: id, deleted: { $ne: true }
  }, {
    $set: { deleted: true, deletedAt }
  })

  clearSelectedPack(ctx, id)

  await replyDeleted(ctx, successText)

  // Without this the scene stayed active after a successful delete, so the
  // next message was still read as a delete confirmation.
  return ctx.scene.leave()
})

module.exports = packDelete
