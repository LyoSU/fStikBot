// A pack record the bot cannot add to: Telegram lets a bot change only the
// sets it made, whose names end in _by_<bot username>.
//
// Such records exist: the catalog keeps third-party packs (scenes/pack-catalog.js
// and scenes/pack-about.js, `thirdParty: true`, `create: false`), owned in our
// database by whoever published them. Once one of them became the pack a file
// goes to, the add ran createNewStickerSet with the foreign name and Telegram
// answered "invalid sticker set name is specified" (prod, 2026-12-09).
//
// Inline packs live in our database only and have no Telegram name to check.
// A pack with `create: true` is one the bot made, whatever its name says (a
// bot renamed since keeps its old suffix).

/**
 * @param {Object} [stickerSet] a StickerSet document
 * @param {string} [botUsername]
 * @returns {boolean}
 */
const isForeignPack = (stickerSet, botUsername) => {
  if (!stickerSet || stickerSet.inline) return false
  if (stickerSet.thirdParty === true) return true
  if (stickerSet.create !== false || !botUsername) return false
  return !String(stickerSet.name || '').toLowerCase().endsWith(`_by_${String(botUsername).toLowerCase()}`)
}

module.exports = { isForeignPack }
