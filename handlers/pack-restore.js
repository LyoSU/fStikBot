const { sendPackMenu } = require('./pack-menu')
const { flushPendingStickers } = require('./sticker')
const telegramApi = require('../utils/telegram-api')
const { createFreshReader, createFreshUids } = require('../pack-ops/fresh')

// The pack's file_unique_ids as Telegram's servers have them now: an array,
// false when the pack is gone, null when that can't be told. The Bot API goes
// on listing a pack, or a sticker, deleted in a Telegram app or @Stickers for
// 15 minutes (utils/telegram-api.js stickerSetExists), and this handler writes
// its list into the database: a sticker just deleted in the app came back as
// live, and a deleted pack was "restored" and selected. Replaced in tests.
const deps = {
  freshUids: (telegram, name, expected) =>
    createFreshUids(createFreshReader(telegram, telegramApi.getClient, telegramApi.Api))(name, expected)
      .catch((error) => (error?.code === 400 ? false : null))
}

module.exports = async (ctx, next) => {
  let messageText = ctx.i18n.t('callback.pack.error.restore')

  let restored = false
  const findStickerSet = await ctx.db.StickerSet.findOne({
    name: ctx.match[2],
    owner: ctx.session.userInfo.id,
    thirdParty: false
  })

  if (!findStickerSet) {
    return next()
  }

  const getStickerSet = await ctx.telegram.getStickerSet(ctx.match[2]).catch(() => null)

  const fresh = getStickerSet
    ? await deps.freshUids(ctx.telegram, getStickerSet.name, getStickerSet.stickers.map((s) => s.file_unique_id))
    : null
  if (fresh) {
    // A sticker the server no longer has is left out, so its row is archived
    // below. One added outside the bot minutes ago is not in the Bot API's
    // list yet and has no file_id to store: the next resync picks it up.
    const live = new Set(fresh)
    getStickerSet.stickers = getStickerSet.stickers.filter((s) => live.has(s.file_unique_id))
  }

  if (!getStickerSet || fresh === false) {
    return ctx.replyWithHTML(ctx.i18n.t('callback.pack.error.restore'), {
      reply_to_message_id: ctx.message.message_id,
      allow_sending_without_reply: true
    })
  }

  if (getStickerSet.name.endsWith(`_by_${ctx.options.username}`)) {
    if (findStickerSet) {
      findStickerSet.title = getStickerSet.title
      if (findStickerSet.create === true) {
        if (findStickerSet.hide === true) {
          findStickerSet.hide = false
          // Reset the cached pack count so /packs recounts it (see pack-hide.js).
          const countType = findStickerSet.inline ? 'inline' : (findStickerSet.packType || 'regular')
          await ctx.db.User.updateOne({ _id: findStickerSet.owner }, { $set: { [`packsCount.${countType}`]: 0 } })
          if (ctx.session.userInfo.packsCount) ctx.session.userInfo.packsCount[countType] = 0
        } else {
          const packOwner = await ctx.db.User.findById(findStickerSet.owner)
          if (!packOwner) {
            findStickerSet.owner = ctx.session.userInfo.id
          }
        }
        await findStickerSet.save()
        restored = true
      }
    }

    if (restored) {
      // The pack's rows are made to match the set: present stickers first,
      // then the rest marked deleted. Marking everything deleted first left a
      // live pack looking empty when the update stopped halfway, and the
      // lookup went by file alone, so it could take another pack's row for
      // the same file and move it here.
      const fileUniqueIds = getStickerSet.stickers.map(s => s.file_unique_id)
      const existingStickers = await ctx.db.Sticker.find({
        stickerSet: findStickerSet._id,
        fileUniqueId: { $in: fileUniqueIds }
      }).sort({ deleted: 1, _id: -1 }).lean()
      // One row per file: a live one, else the newest.
      const stickerMap = new Map()
      for (const row of existingStickers) {
        if (!stickerMap.has(row.fileUniqueId)) stickerMap.set(row.fileUniqueId, row)
      }

      // Prepare bulk operations
      const bulkOps = getStickerSet.stickers.map(sticker => {
        const existing = stickerMap.get(sticker.file_unique_id)

        if (existing) {
          // Update existing sticker
          return {
            updateOne: {
              filter: { _id: existing._id },
              update: {
                $set: {
                  deleted: false,
                  deletedAt: null,
                  fileId: sticker.file_id,
                  stickerType: sticker.type || null
                }
              }
            }
          }
        } else {
          // Insert new sticker
          return {
            insertOne: {
              document: {
                fileUniqueId: sticker.file_unique_id,
                emojis: sticker.emoji + findStickerSet.emojiSuffix,
                deleted: false,
                deletedAt: null,
                fileId: sticker.file_id,
                stickerType: sticker.type || null,
                stickerSet: findStickerSet._id
              }
            }
          }
        }
      })

      if (bulkOps.length > 0) {
        const result = await ctx.db.Sticker.bulkWrite(bulkOps, { ordered: false })
        if (result.hasWriteErrors && result.hasWriteErrors()) {
          console.error('Partial bulk write failure:', result.getWriteErrors())
        }
      }

      // Whatever the set no longer has, including other rows for a file the
      // set holds once, goes to the archive with its TTL timestamp.
      // Rows just inserted are for files that had none, so they match neither.
      const kept = [...stickerMap.values()].map((row) => row._id)
      await ctx.db.Sticker.updateMany(
        {
          stickerSet: findStickerSet._id,
          deleted: { $ne: true },
          $or: [
            { fileUniqueId: { $nin: fileUniqueIds } },
            { fileUniqueId: { $in: [...stickerMap.keys()] }, _id: { $nin: kept } }
          ]
        },
        { $set: { deleted: true, deletedAt: new Date() } }
      )

      // The pack menu under it names the pack; the notice doesn't repeat it.
      messageText = ctx.i18n.t('callback.pack.answerCbQuer.restored')
    }
  }

  // Sending your own pack's link means "this one": restored and selected, the
  // pack menu says so, and files held for a pack go into it.
  if (restored && !findStickerSet.deleted && !findStickerSet.inline) {
    ctx.session.userInfo.stickerSet = findStickerSet
    await sendPackMenu(ctx, findStickerSet, { notice: messageText })
    return flushPendingStickers(ctx, findStickerSet)
  }

  await ctx.replyWithHTML(messageText, {
    reply_to_message_id: ctx.message.message_id,
    allow_sending_without_reply: true
  })
}

module.exports._deps = deps
