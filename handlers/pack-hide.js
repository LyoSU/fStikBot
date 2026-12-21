const { editPackMenu, isOwner } = require('./pack-menu')
const { flushPendingStickers } = require('./sticker')

// hide_pack:<id> toggles a pack between the list and "Hidden".
module.exports = async (ctx) => {
  const stickerSet = await ctx.db.StickerSet.findById(ctx.match[2]).catch(() => null)

  // A stale menu of a deleted pack must not bring it back as the selected one.
  if (!stickerSet || stickerSet.deleted) {
    return ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.not_found'))
  }

  if (!isOwner(ctx, stickerSet)) {
    return ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.not_owner'))
  }

  const hide = stickerSet.hide !== true
  // Conditional on the current value, so a double tap can't count twice.
  const updated = await ctx.db.StickerSet.findOneAndUpdate(
    { _id: stickerSet._id, hide: hide ? { $ne: true } : true },
    { $set: { hide } },
    { returnDocument: 'after' }
  )
  if (!updated) return ctx.answerCbQuery()

  // The cached per-type count is reset rather than adjusted: /packs recounts a
  // zero, while +1/-1 on a count that was never cached made it wrong for good.
  const countType = updated.inline ? 'inline' : (updated.packType || 'regular')
  await ctx.db.User.updateOne({ _id: updated.owner }, { $set: { [`packsCount.${countType}`]: 0 } })
  if (ctx.session.userInfo.packsCount) ctx.session.userInfo.packsCount[countType] = 0

  // Hiding the selected pack: switch to the most recent visible pack of the
  // same kind, so the next photo doesn't go into a pack the user put away.
  // persistUserIfDirty (bot/middleware.js) saves the change.
  const selected = ctx.session.userInfo.stickerSet
  if (hide && selected && String(selected._id || selected) === String(updated._id)) {
    const next = await ctx.db.StickerSet.findOne({
      _id: { $ne: updated._id },
      owner: ctx.session.userInfo.id,
      create: true,
      hide: { $ne: true },
      deleted: { $ne: true },
      ...(updated.inline
        ? { inline: true }
        : { inline: { $ne: true }, packType: updated.packType === 'custom_emoji' ? 'custom_emoji' : { $in: ['regular', null] } })
    }).sort({ updatedAt: -1 })

    ctx.session.userInfo.stickerSet = next || null
  } else if (!hide) {
    // A restored pack opens on the "selected" menu, so it has to be the
    // selected one: otherwise the next photo goes to another pack.
    if (updated.inline) {
      ctx.session.userInfo.inlineType = 'packs'
      ctx.session.userInfo.inlineStickerSet = updated
    }
    ctx.session.userInfo.stickerSet = updated
  }

  await ctx.answerCbQuery(ctx.i18n.t(hide ? 'callback.pack.answerCbQuer.hidden' : 'callback.pack.answerCbQuer.restored'))
  // Just hidden: "My packs" leads to the packs still there, not to the hidden ones.
  await editPackMenu(ctx, updated, hide ? { back: `packs:list:${countType}:0` } : {})
  // Like opening a pack from /packs: files held for a pack go to this one.
  if (!hide) flushPendingStickers(ctx, updated)
}
