const moment = require('moment')
const { db } = require('../database')

// Registry of broadcast audiences. Each entry exposes:
//   - label:  human-readable name for the wizard inline keyboard
//   - count:  () => Promise<number|null> — total recipients matching now,
//                                          null when it takes too long to tell
//   - cursor: () => AsyncIterable        — { telegram_id } docs; null means
//                                          "still looking"
//
// `count` is used at the confirmation step in the wizard. It can be expensive
// on big collections, so it's wrapped in a small TTL cache + server-side
// maxTimeMS kill-switch. Adding a new audience = one entry here + a button in
// scenes/broadcast.js.

// User-document fields we project — _id is dropped because the recipient
// collection has its own _id, and storing the user's _id is wasted bytes.
const PROJECTION = { telegram_id: 1, _id: 0 }

// ───────────────────────────────────────────────────────────────────────
// Count cache
// ───────────────────────────────────────────────────────────────────────
// Wizard interactions cluster (operator picks audience A, glances, picks B,
// goes back, picks A again). Without caching, each pick re-runs a multi-
// second count. With a 5-minute TTL the operator pays the cost once per
// audience per session; everything else is instant. Bounded to one entry
// per audience key (~7 entries max), so no eviction needed.
const COUNT_CACHE_TTL_MS = parseInt(process.env.BROADCAST_COUNT_CACHE_TTL_MS, 10) || 5 * 60 * 1000
// Hard ceiling on count queries. Tells Mongo to abort instead of letting the
// connection's 30s socketTimeout silently kill it from the client side.
const COUNT_MAX_TIME_MS = parseInt(process.env.BROADCAST_COUNT_MAX_TIME_MS, 10) || 15000

const countCache = new Map()

const withCache = (key, computeFn) => async () => {
  const cached = countCache.get(key)
  if (cached && cached.expires > Date.now()) return cached.value

  const value = await computeFn()
  countCache.set(key, { value, expires: Date.now() + COUNT_CACHE_TTL_MS })
  return value
}

// ───────────────────────────────────────────────────────────────────────
// Simple find-based audiences
// ───────────────────────────────────────────────────────────────────────
// Nobody unreachable or banned, whatever the audience.
const REACHABLE = { blocked: { $ne: true }, banned: { $ne: true } }

// The count leaves `banned` out: the other two fields are all in this index,
// while `banned` would have to be read from every user document, which for
// 330k users does not fit in the time limit. The few banned users are still
// skipped when the audience is collected.
const LOCALE_INDEX = { locale: 1, blocked: 1 }

// The driver leaves the page size to the server, which fills 16 MB at a time.
const FIND_PAGE = 1000

const findAudience = (key, label, locale) => ({
  label,
  count: withCache(`count:${key}`, async () => {
    return db.User
      .countDocuments({ locale, blocked: REACHABLE.blocked })
      .hint(LOCALE_INDEX)
      .maxTimeMS(COUNT_MAX_TIME_MS)
  }),
  cursor: () => db.User.find({ ...REACHABLE, locale }).select(PROJECTION).lean().cursor({ batchSize: FIND_PAGE })
})

// ───────────────────────────────────────────────────────────────────────
// "Active with packs" audiences
// ───────────────────────────────────────────────────────────────────────
// Seen within a month, joined over three months ago, owns two packs or more.
//
// Walks the users of the locale and picks the active ones here. One query
// asking Mongo for them reads tens of thousands of documents between two
// matches, and grouping all 34M packs by owner first is slower still: either
// outlives the connection's 30s socket timeout. A page of USER_PAGE takes
// seconds whatever it holds. The whole walk is long, 25 minutes for English.
const USER_PAGE = 2000
const OWNER_PAGE = 500

// Those of the users who own two packs or more.
const withPacks = async (users) => {
  const owners = await db.StickerSet.aggregate([
    { $match: { owner: { $in: users.map((user) => user._id) } } },
    { $group: { _id: '$owner', packs: { $sum: 1 } } },
    { $match: { packs: { $gte: 2 } } }
  ]).option({ hint: { owner: 1 } })
  const ids = new Set(owners.map((owner) => String(owner._id)))
  return users.filter((user) => ids.has(String(user._id)))
}

// Yields null after a page with nobody in it, so that the caller can notice a
// cancel or a shutdown.
async function * activeUsers (locale) {
  const monthAgo = moment().subtract(1, 'month').toDate()
  const threeMonthsAgo = moment().subtract(3, 'months').toDate()
  const cursor = db.User
    .find({ locale, blocked: REACHABLE.blocked })
    .hint(LOCALE_INDEX)
    .select({ telegram_id: 1, banned: 1, updatedAt: 1, createdAt: 1 })
    .lean()
    .cursor({ batchSize: USER_PAGE })

  let active = []
  let read = 0
  for await (const user of cursor) {
    if (!user.banned && user.updatedAt >= monthAgo && user.createdAt <= threeMonthsAgo) active.push(user)
    if (active.length >= OWNER_PAGE) {
      yield * await withPacks(active)
      active = []
    }
    if (++read % USER_PAGE === 0) yield null
  }
  if (active.length) yield * await withPacks(active)
}

const activeAudience = (label, locale) => ({
  label,
  // Counting is the same walk as collecting.
  count: async () => null,
  cursor: () => activeUsers(locale)
})

// ───────────────────────────────────────────────────────────────────────
// Registry
// ───────────────────────────────────────────────────────────────────────
const OTHER_LOCALES = { $nin: ['en', 'ru', 'uk'] }

const AUDIENCES = {
  all: findAudience('all', '🌐 All users (excl. RU)', { $ne: 'ru' }),
  ru: findAudience('ru', '🇷🇺 Russian', 'ru'),
  uk: findAudience('uk', '🇺🇦 Ukrainian', 'uk'),
  en: findAudience('en', '🇬🇧 English', 'en'),
  other: findAudience('other', '🌐 Other locales', OTHER_LOCALES),
  en_active: activeAudience('🇬🇧 Active EN (≥2 packs)', 'en'),
  other_active: activeAudience('🌐 Active other-lang (≥2 packs)', OTHER_LOCALES)
}

const list = () => Object.entries(AUDIENCES).map(([key, { label }]) => ({ key, label }))

const get = (key) => AUDIENCES[key] || null

module.exports = { list, get }
