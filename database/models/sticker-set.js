const mongoose = require('mongoose')

const stickerSetsSchema = mongoose.Schema({
  owner: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
    // Note: No separate index needed - covered by compound indexes below
  },
  ownerTelegramId: {
    type: Number,
    index: true
  },
  passcode: {
    type: String,
    index: true
  },
  // Co-editors (see utils/coedit.js). `name` is a display snapshot taken when
  // they joined.
  editors: [{
    _id: false,
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    telegramId: Number,
    name: String,
    role: { type: String, enum: ['editor', 'contributor'], default: 'editor' },
    addedAt: Date
  }],
  coedit: {
    defaultRole: { type: String, enum: ['editor', 'contributor'], default: 'editor' },
    // Pre-member-list co-editors have been adopted into `editors`.
    migrated: Boolean,
    // Members the owner removed; the current link doesn't let them back in.
    // Emptied when the link is replaced.
    removed: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }]
  },
  name: {
    type: String,
    unique: true,
    required: true
  },
  title: {
    type: String,
    required: true
  },
  inline: {
    type: Boolean,
    default: false
  },
  // Sticker format flags. Source of truth is per-sticker Telegram data
  // (sticker.is_animated / is_video) — the top-level StickerSet.is_animated /
  // is_video were removed in Bot API 7.2. Without these fields mongoose would
  // silently strip them on save.
  animated: {
    type: Boolean,
    default: false
  },
  video: {
    type: Boolean,
    default: false
  },
  packType: {
    type: String,
    default: 'regular'
  },
  boost: {
    type: Boolean,
    default: false
  },
  frameType: String,
  emojiSuffix: String,
  // file_unique_id of the bootstrap placeholder sticker Telegram forces us to
  // create a set with. Kept until the first real sticker is added (Telegram
  // forbids deleting the last sticker of a set); cleared once the placeholder
  // is actually removed. Absent/null means "no pending placeholder".
  placeholderFileUniqueId: String,
  // When utils/placeholder-sweeper.js looks at the placeholder next, and how
  // many looks it has had. Set only while a placeholder is pending; a sticker
  // added outside the bot (straight from a Telegram app) never runs the
  // add-path cleanup, so without the sweeper its placeholder stayed for good.
  placeholderCheckAt: Date,
  placeholderChecks: Number,
  create: {
    type: Boolean,
    default: false
  },
  thirdParty: {
    type: Boolean,
    default: false
  },
  hide: {
    type: Boolean,
    default: false
  },
  deleted: {
    type: Boolean,
    default: false
  },
  // (Not `deletedAt`: the API restamps that when it sees a pack gone in Telegram.)
  // Set only when the owner deleted the pack (the bot's "Delete pack" or Studio),
  // never for an admin removal or a pack Telegram dropped: it is what makes a
  // deleted pack restorable for 30 days. `deletedOrder` is its stickers'
  // file_unique_ids in Telegram's order at that moment, without the placeholder.
  ownerDeletedAt: Date,
  deletedOrder: [String],
  // Set on the old document when Studio restored it as a new pack (`restoredTo`).
  restoredAt: Date,
  restoredTo: { type: mongoose.Schema.Types.ObjectId },
  public: {
    type: Boolean,
    default: false
  },
  publishDate: {
    type: Date
  },
  // When the pack's page on fstik.app last changed: stickers added, removed
  // or re-emojied, the title, the catalogue description or tags. Set through
  // db.StickerSet.contentChanged (database/index.js) by those writers only;
  // fstikbot-api's sitemap gives it as <lastmod>. Not `updatedAt`: that moves
  // on every write (moderation, the pack list's "last used", bookkeeping).
  contentUpdatedAt: Date,
  about: {
    description: String,
    // As the author wrote them, cleaned, deduplicated, at most 20
    // (utils/tag-normalize.js); `tagKeys` are what they are grouped and
    // searched by, and stay here: the catalogue (Atlas) copies `tags` only.
    tags: [String],
    tagKeys: [String],
    languages: [String],
    safe: {
      type: Boolean,
      default: false
    },
    verified: {
      type: Boolean,
      default: false
    }
  },
  reaction: {
    like: {
      type: Number,
      default: 0
    },
    dislike: {
      type: Number,
      default: 0
    },
    total: {
      type: Number,
      default: 0
    }
  },
  installations: {
    day: {
      type: Number,
      default: 0
    },
    week: {
      type: Number,
      default: 0
    },
    month: {
      type: Number,
      default: 0
    },
    total: {
      type: Number,
      default: 0
    }
  },
  moderated: {
    type: Boolean,
    default: false
  },
  aiModeration: {
    checked: {
      type: Boolean,
      default: false
    },
    isFlagged: {
      type: Boolean,
      default: false
    },
    categoryScores: {
      type: Object
    }
  },
  stickerChannel: {
    messageId: Number
  }
}, {
  timestamps: true
})

// Compound indexes for /packs query performance
// Covers: find({ owner, create, hide, inline/packType }).sort({ updatedAt: -1 })
stickerSetsSchema.index({ owner: 1, create: 1, hide: 1, inline: 1, packType: 1, updatedAt: -1 })
// For inline queries: find({ owner, inline }).sort({ updatedAt: -1 })
stickerSetsSchema.index({ owner: 1, inline: 1, updatedAt: -1 })
// Note: { owner: 1, hide: 1 } removed - covered by the main compound index above
// Packs shared with a user (/packs "Shared" tab).
// Covers: find({ 'editors.user', create, deleted }).sort({ updatedAt: -1 }) and exists({ 'editors.user' }).
// Partial: only packs that have editors are indexed — a tiny fraction of the
// collection, so the index stays small and plain pack writes don't pay for it.
// An equality match on 'editors.user' satisfies the $exists filter, so the
// planner picks it up without extra predicates in the queries.
stickerSetsSchema.index(
  { 'editors.user': 1, updatedAt: -1 },
  { partialFilterExpression: { 'editors.user': { $exists: true } } }
)

// The placeholder sweeper's queue: find({ placeholderCheckAt: { $lte: now } })
// .sort({ placeholderCheckAt: 1 }). Partial — only packs with a pending check.
stickerSetsSchema.index(
  { placeholderCheckAt: 1 },
  { partialFilterExpression: { placeholderCheckAt: { $exists: true } } }
)

// The fstik-nsfw moderation queue (LyoSU/fstik-nsfw, src/queue.ts). Both are
// partial, so each holds only the sets its lane can take, not all 34M packs.
// Intake: find({ public: true, 'moderation.checkedAt': null, ... }).sort({ _id: -1 }).
// "Never verified" must be queried as null, not $exists: false, or the planner
// cannot bound it; without this index the lane, once empty, walked every
// public set per claim and stalled moderation for two days in December 2026.
stickerSetsSchema.index(
  { 'moderation.checkedAt': 1, _id: -1 },
  { name: 'moderation_intake', partialFilterExpression: { public: true } }
)
// Recheck: find({ 'moderation.checkedAt': { $lt: cutoff }, ... }).sort({ 'moderation.checkedAt': 1 }).
stickerSetsSchema.index(
  { 'moderation.checkedAt': 1 },
  { name: 'moderation_recheck', partialFilterExpression: { 'moderation.checkedAt': { $exists: true } } }
)

module.exports = stickerSetsSchema
