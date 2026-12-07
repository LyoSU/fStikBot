const collections = require('./models')
const { connection } = require('./connection')
const { firstPlaceholderCheck } = require('../utils/placeholder-schedule')

const db = {
  connection
}

Object.keys(collections).forEach((collectionName) => {
  db[collectionName] = connection.model(collectionName, collections[collectionName])
})

// Truncate string to max length
const truncate = (str, maxLength) => {
  if (!str) return null
  return str.length > maxLength ? str.slice(0, maxLength) : str
}

db.User.getData = async (tgUser) => {
  let telegramId

  if (tgUser.telegram_id) telegramId = tgUser.telegram_id
  else telegramId = tgUser.id

  // Optimized: single populate call with select for only needed fields
  let user = await db.User.findOne({ telegram_id: telegramId })
    .populate({
      path: 'stickerSet',
      // publishDate/public are read by handlers/sticker.js to decide whether to
      // offer "add to catalog"; without them the check saw undefined and offered
      // it for packs that were already published.
      // placeholderFileUniqueId must survive this projection: uploadSticker's
      // placeholder cleanup reads it off the session doc, and without it the
      // guard sees "no placeholder" and silently skips the removal.
      select: '_id name title packType inline create emojiSuffix frameType boost hide owner ownerTelegramId passcode public publishDate placeholderFileUniqueId'
    })
    .populate({
      path: 'inlineStickerSet',
      select: '_id name title inline'
    })

  if (!user) {
    user = new db.User()
    user.telegram_id = tgUser.id
  }

  return user
}

db.StickerSet.newSet = async (stickerSetInfo) => {
  const oldStickerSet = await db.StickerSet.findOneAndDelete({ name: stickerSetInfo.name })

  if (oldStickerSet) {
    // Rows already deleted keep their date: a restore of the old pack reads them.
    await db.Sticker.updateMany(
      { stickerSet: oldStickerSet._id, deleted: { $ne: true } },
      { $set: { deleted: true, deletedAt: new Date() } }
    )
  }

  const stickerSet = new db.StickerSet()

  stickerSet.owner = stickerSetInfo.owner
  stickerSet.ownerTelegramId = stickerSetInfo.ownerTelegramId
  stickerSet.name = stickerSetInfo.name
  stickerSet.title = stickerSetInfo.title
  stickerSet.inline = stickerSetInfo.inline || false
  stickerSet.packType = stickerSetInfo.packType || 'regular'
  stickerSet.emojiSuffix = stickerSetInfo.emojiSuffix
  stickerSet.create = stickerSetInfo.create || false
  stickerSet.boost = stickerSetInfo.boost || false
  stickerSet.placeholderFileUniqueId = stickerSetInfo.placeholderFileUniqueId
  if (stickerSetInfo.placeholderFileUniqueId) {
    // First look by the sweeper (utils/placeholder-sweeper.js).
    stickerSet.placeholderCheckAt = firstPlaceholderCheck()
    stickerSet.placeholderChecks = 0
  }
  if (stickerSetInfo.moderated) stickerSet.moderated = stickerSetInfo.moderated
  if (stickerSetInfo.aiModeration) stickerSet.aiModeration = stickerSetInfo.aiModeration
  if (stickerSetInfo.about) stickerSet.about = stickerSetInfo.about
  // A new pack is a new page.
  stickerSet.contentUpdatedAt = new Date()
  try {
    await stickerSet.save()
  } catch (error) {
    // Two creates of one name at once (a double tap on the last step): the
    // first one's row is this pack, as long as it is the same owner's.
    if (error?.code !== 11000) throw error
    const existing = await db.StickerSet.findOne({ name: stickerSetInfo.name })
    if (!existing || String(existing.owner) !== String(stickerSetInfo.owner)) throw error
    return existing
  }

  // Increment user's pack count
  if (stickerSetInfo.owner && stickerSetInfo.create) {
    const countField = stickerSetInfo.inline
      ? 'packsCount.inline'
      : `packsCount.${stickerSetInfo.packType || 'regular'}`
    await db.User.updateOne(
      { _id: stickerSetInfo.owner },
      { $inc: { [countField]: 1 } }
    )
  }

  return stickerSet
}

/**
 * Records that the pack's page changed (contentUpdatedAt, the sitemap's
 * <lastmod> on fstik.app). Without timestamps, so `updatedAt`, which orders
 * the owner's pack list, stays as it was. Best-effort: a missed date never
 * fails the edit that made it.
 *
 * @param {ObjectId|string|Object} stickerSet the pack or its _id
 * @param {Date} [at]
 */
db.StickerSet.contentChanged = (stickerSet, at = new Date()) => {
  const _id = stickerSet?._id || stickerSet
  if (!_id) return Promise.resolve()
  return db.StickerSet.updateOne({ _id }, { $set: { contentUpdatedAt: at } }, { timestamps: false })
    .then(() => {}, () => {})
}

/**
 * Add a new sticker to the database
 * Uses optimized flat structure for new documents (backwards-compatible)
 *
 * @param {ObjectId|string} stickerSet - The sticker set ID
 * @param {string|string[]} emojisText - Emoji(s) associated with the sticker
 * @param {Object} info - Current sticker info from Telegram API
 * @param {Object} [originalFile] - Original file data (if different from current)
 * @returns {Promise<Document>} The created sticker document
 */
db.Sticker.addSticker = async (stickerSet, emojisText = '', info, originalFile = null) => {
  if (!info || !info.file_unique_id) {
    throw new Error('Sticker info with file_unique_id is required')
  }

  const emojis = Array.isArray(emojisText)
    ? emojisText.join(' ')
    : truncate(emojisText, 150)

  const stickerData = {
    stickerSet,
    fileUniqueId: info.file_unique_id,
    emojis,

    // New flat fields (optimized storage)
    fileId: info.file_id,
    stickerType: info.stickerType || null,
    caption: truncate(info.caption, 150)
  }

  // Store original only if provided AND different from current
  if (originalFile && originalFile.file_id && originalFile.file_id !== info.file_id) {
    stickerData.original = {
      fileId: originalFile.file_id,
      fileUniqueId: originalFile.file_unique_id,
      stickerType: originalFile.stickerType || null
    }
  }

  const sticker = new db.Sticker(stickerData)
  await sticker.save()
  await db.StickerSet.contentChanged(stickerSet)

  return sticker
}

module.exports = {
  db
}
