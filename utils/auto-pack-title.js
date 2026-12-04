const { countUncodeChars, substrUnicode } = require('.')

// Pack titles in the DB carry the bot's suffix: "Cats :: @fStikBot".
const stripBotSuffix = (title) => String(title || '').replace(/ :: @\w+$/, '')

// "Cats" → { base: "Cats", n: 1 }, "Cats 2" → { base: "Cats", n: 2 }.
const splitNumber = (title) => {
  const match = title.match(/^(.*\S)\s+(\d+)$/)
  return match ? { base: match[1], n: Number(match[2]) } : { base: title, n: 1 }
}

// `base` numbered `n`, cut so the whole stays within the title limit: the
// number is what tells two packs apart, so the base gives way, not the number.
const numbered = (ctx, base, n) => {
  const tail = n > 1 ? ` ${n}` : ''
  const room = ctx.config.charTitleMax - countUncodeChars(tail)
  const head = countUncodeChars(base) > room ? substrUnicode(base, 0, room).trimEnd() : base
  return head + tail
}

// The titles of the user's own live packs, lower-cased, without the suffix.
const takenTitles = async (ctx) => {
  try {
    const packs = await ctx.db.StickerSet.find({
      owner: ctx.session.userInfo.id,
      create: true,
      deleted: { $ne: true }
    }, { title: 1 })
    return new Set(packs.map((pack) => stripBotSuffix(pack.title).toLowerCase()))
  } catch (error) {
    return new Set()
  }
}

/**
 * `title`, or its next number if the user already has a pack called that:
 * two packs with one name can't be told apart in /packs or "where to add?".
 * @param {Object} [options]
 * @param {boolean} [options.next] start from the number after `title`'s own
 *   (the continuation of a full pack: "Cats" → "Cats 2")
 */
const freeTitle = async (ctx, title, { next = false } = {}) => {
  const taken = await takenTitles(ctx)
  const { base, n } = splitNumber(stripBotSuffix(title))
  let number = next ? n + 1 : n
  let candidate = numbered(ctx, base, number)
  while (taken.has(candidate.toLowerCase()) && number < 1000) {
    number++
    candidate = numbered(ctx, base, number)
  }
  return candidate
}

// The title a pack gets when the user doesn't pick one: "Lina — stickers" in
// their language, numbered if they already have one. Used by the one-tap pack
// and offered first at /new's title step.
const autoPackTitle = (ctx, packType) => {
  const name = ctx.from.first_name || ctx.from.username || 'fStik'
  const key = packType === 'custom_emoji' ? 'custom_emoji' : 'regular'
  return freeTitle(ctx, ctx.i18n.t(`scenes.new_pack.auto_title.${key}`, { name }))
}

module.exports = autoPackTitle
module.exports.freeTitle = freeTitle
module.exports.stripBotSuffix = stripBotSuffix
