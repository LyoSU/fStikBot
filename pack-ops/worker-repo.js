// MongoDB side of the publish worker (pack-ops/worker.js): every query it
// makes lives here, so the worker itself can be tested against a fake.

// How long a deleted sticker stays restorable (the TTL index removes it after).
const ARCHIVE_DAYS = 30

const truncate = (str, max) => (str.length > max ? str.slice(0, max) : str)

/**
 * @param {Object} db the bot's database (database/index.js)
 */
function mongoRepo (db) {
  return {
    // A `preparing` commit whose claim went stale (the process that held it
    // died), first: behind a queue that never empties it would wait forever.
    // Else a queued one: those never put back first, oldest first, then the
    // ones put back for a Telegram limit, by when it is over (null sorts
    // first). By createdAt alone, older commits that kept hitting short limits
    // came due again and again ahead of a newer one that had none.
    // One atomic update, so two processes never get the same commit.
    async claimForPrepare (now, staleMs) {
      const claim = { $set: { status: 'preparing', claimedAt: now } }
      const options = { sort: { createdAt: 1 }, returnDocument: 'after', lean: true }
      const due = { $or: [{ prepareAfter: null }, { prepareAfter: { $lte: now } }] }
      return await db.PackCommit.findOneAndUpdate({ status: 'preparing', claimedAt: { $lt: new Date(now.getTime() - staleMs) } }, claim, options) ||
        db.PackCommit.findOneAndUpdate({ status: 'queued', ...due }, claim, { ...options, sort: { prepareAfter: 1, createdAt: 1 } })
    },
    // Only while this process still holds the claim.
    async touchClaim (id, now) {
      await db.PackCommit.updateOne({ _id: id, status: 'preparing' }, { $set: { claimedAt: now } })
    },
    // Ready to publish, or `running` with nobody refreshing it any more. Packs
    // whose lock is held are skipped: they are being run, and offering them
    // again would starve the commits behind them. A commit put back for a
    // Telegram limit waits until `runAfter`, and goes after the ones never put
    // back (null sorts first), as in claimForPrepare.
    async findRunnable (now, staleMs) {
      const locked = await db.PackLock.find({ expiresAt: { $gt: now } }).select('_id').lean()
      return db.PackCommit.findOne({
        name: { $nin: locked.map((lock) => lock._id) },
        // A new pack changes its name once it is made; its lock keeps the first.
        lockName: { $nin: locked.map((lock) => lock._id) },
        $or: [
          { status: 'pending', $or: [{ runAfter: null }, { runAfter: { $lte: now } }] },
          { status: 'running', updatedAt: { $lt: new Date(now.getTime() - staleMs) } }
        ]
      }).sort({ runAfter: 1, createdAt: 1 }).lean()
    },
    // The owner's other commits waiting to be prepared or run don't start
    // before `until` (a Telegram limit on the owner, pack-ops/limit.js). Never
    // brings one forward. Returns how many were held back.
    async deferOwner (ownerTelegramId, until, exceptId) {
      const owner = { ownerTelegramId, _id: { $ne: exceptId } }
      const [queued, pending] = await Promise.all([
        db.PackCommit.updateMany(
          { ...owner, status: 'queued', $or: [{ prepareAfter: null }, { prepareAfter: { $lt: until } }] },
          { $set: { prepareAfter: until } }
        ),
        db.PackCommit.updateMany(
          { ...owner, status: 'pending', $or: [{ runAfter: null }, { runAfter: { $lt: until } }] },
          { $set: { runAfter: until } }
        )
      ])
      return queued.modifiedCount + pending.modifiedCount
    },
    // Interrupted commits last touched before `before` end as failed, with
    // `error`. Conditional on the status, so a retry that requeued one first wins.
    async expireInterrupted (before, error, now) {
      const { modifiedCount } = await db.PackCommit.updateMany(
        { status: 'interrupted', updatedAt: { $lt: before } },
        { $set: { status: 'failed', error, updatedAt: now } }
      )
      return modifiedCount
    },
    // The owner of a commit Telegram refused for them (never started the bot,
    // or blocked it): the bot can't reach them, as a broadcast's 403 says.
    // Studio reads it to ask them to start the bot before they upload
    // anything; their next update to the bot clears it (utils/user-update.js).
    async markUnreachable (telegramId) {
      await db.User.updateOne({ telegram_id: telegramId }, { $set: { blocked: true } })
    },
    // Succeeded but not synced, if its retry is due and it hasn't been given up.
    async findUnsynced (now, maxAttempts) {
      return db.PackCommit.findOne({
        status: 'succeeded',
        synced: { $ne: true },
        syncAttempts: { $not: { $gte: maxAttempts } },
        $or: [{ syncAfter: null }, { syncAfter: { $lte: now } }]
      }).sort({ createdAt: 1 }).lean()
    },
    async recordSyncFailure (id, { attempts, after, error }) {
      await db.PackCommit.updateOne({ _id: id }, { $set: { syncAttempts: attempts, syncAfter: after, syncError: error } })
    },
    async markSynced (id) {
      await db.PackCommit.updateOne({ _id: id }, { $set: { synced: true }, $unset: { syncError: '' } })
    },

    async loadAsset (id) {
      return db.StudioAsset.findById(id).lean()
    },
    // The bytes are dropped with it unless `keepData`: a retry finds the
    // file_id on the commit, and Studio sends the file again if it is needed
    // for another owner.
    async setAssetFileId (id, fileId, owner, { keepData = false } = {}) {
      await db.StudioAsset.updateOne({ _id: id }, {
        $set: { fileId, fileOwner: owner },
        ...(keepData ? {} : { $unset: { data: '' } })
      })
    },

    // The credit and a mark of it on the user are one update, so it is paid
    // once however often this runs (two workers, a retry after a crash); the
    // commit is marked after. A crash in between leaves the commit unmarked,
    // and findUnrefunded brings it back. True when this call paid it.
    async refundCharge (id, charge) {
      const paid = await db.User.updateOne(
        { _id: charge.user, refundedCommits: { $ne: id } },
        { $inc: { balance: charge.credits }, $push: { refundedCommits: { $each: [id], $slice: -100 } } }
      )
      await db.PackCommit.updateOne({ _id: id }, { $set: { 'charge.refunded': true } })
      return paid.modifiedCount > 0
    },
    // A charge still owed back: the commit ended without making the pack, and
    // the refund didn't get marked (the process died, or the database failed).
    async findUnrefunded (now, afterMs) {
      return db.PackCommit.findOne({
        status: { $in: ['failed', 'conflict'] },
        'charge.credits': { $gt: 0 },
        'charge.refunded': { $ne: true },
        'create.state': { $nin: ['created', 'done'] },
        updatedAt: { $lt: new Date(now.getTime() - afterMs) }
      }).lean()
    },
    async touch (id, now) {
      await db.PackCommit.updateOne({ _id: id }, { $set: { updatedAt: now } })
    },

    async findPack (commit) {
      const query = commit.stickerSet ? { _id: commit.stickerSet } : { name: commit.name }
      return db.StickerSet.findOne(query).select('_id placeholderFileUniqueId owner editors packType').lean()
    },
    // What scenes/pack-delete.js writes after deleteStickerSet: the pack and its
    // stickers marked deleted, and nobody left with it as their current pack.
    // The owner's cached pack count is reset so /packs recounts.
    // `order` (the stickers' file_unique_ids as Telegram had them) is given
    // only for a delete the owner asked for: it is what makes the pack restorable
    // (with ownerDeletedAt).
    async writeRemoved (pack, now, { order } = {}) {
      await db.StickerSet.updateOne({ _id: pack._id }, { $set: { deleted: true, ...(order ? { ownerDeletedAt: now, deletedOrder: order } : {}) } })
      await db.Sticker.updateMany({ stickerSet: pack._id, deleted: { $ne: true } }, { $set: { deleted: true, deletedAt: now } })
      const members = (pack.editors || []).map((entry) => entry.telegramId).filter((id) => id != null)
      const users = { $or: [{ _id: pack.owner }, ...(members.length ? [{ telegram_id: { $in: members } }] : [])] }
      await db.User.updateMany({ ...users, stickerSet: pack._id }, { $set: { stickerSet: null } })
      await db.User.updateMany({ ...users, inlineStickerSet: pack._id }, { $set: { inlineStickerSet: null } })
      await db.User.updateOne({ _id: pack.owner }, { $set: { [`packsCount.${pack.packType || 'regular'}`]: 0 } })
    },
    async liveStickerUids (packId) {
      const docs = await db.Sticker.find({ stickerSet: packId, deleted: { $ne: true } }).select('fileUniqueId').lean()
      return docs.map((doc) => doc.fileUniqueId)
    },
    // The archived row of this pack that a Studio restore asks for, with the
    // file_ids to try: the one the pack had, then the original upload. The
    // same rows the API's archive lists: a sticker restored meanwhile (the bot's
    // button), the placeholder and an expired delete are not there any more.
    async findArchived (packId, fileUniqueId, now) {
      const doc = await db.Sticker.findOne({
        stickerSet: packId,
        fileUniqueId,
        deleted: true,
        deletedAt: { $gte: new Date(now.getTime() - ARCHIVE_DAYS * 24 * 60 * 60 * 1000) },
        restoredAt: { $exists: false },
        placeholder: { $ne: true }
      })
      if (!doc) return null
      return { fileId: doc.getFileId(), originalFileId: doc.getOriginalFileId(), format: doc.format }
    },
    // The archived row went back into the pack as another sticker (a new
    // file_unique_id), so it must not be offered again.
    async markRestored (packId, fileUniqueId, now) {
      await db.Sticker.updateOne({ stickerSet: packId, fileUniqueId, deleted: true }, { $set: { restoredAt: now } })
    },
    // `stickers`: [{ fileUniqueId, fileId, format, thumbFileId?, emojiList, keywords? }]
    // as they are in the pack now. Everything the pack no longer holds is
    // marked deleted (like the bot's own delete does), not removed.
    // `positions`: { [fileUniqueId]: { position, after } } where those stood
    // before, for the archive; `placeholderUid` marks the bootstrap sticker.
    async writeSync (packId, { stickers, deletedUids, positions = {}, placeholderUid, clearPlaceholder, title }, now) {
      if (stickers.length) {
        await db.Sticker.bulkWrite(stickers.map((s) => {
          const set = {
            emojis: truncate(s.emojiList.join(' '), 150),
            emojiList: s.emojiList,
            fileId: s.fileId,
            format: s.format,
            stickerType: 'sticker',
            deleted: false,
            deletedAt: null
          }
          // A sticker that is back in the pack no longer looks archived.
          const update = { $set: set, $unset: { deletedPosition: '', deletedAfter: '', restoredAt: '' } }
          if (s.thumbFileId) set.thumbFileId = s.thumbFileId
          else update.$unset.thumbFileId = ''
          if (s.keywords?.length) set.keywords = s.keywords
          else if (s.keywords) update.$unset.keywords = ''
          return {
            updateOne: { filter: { stickerSet: packId, fileUniqueId: s.fileUniqueId }, update, upsert: true }
          }
        }))
      }
      if (deletedUids.length) {
        await db.Sticker.bulkWrite(deletedUids.map((uid) => {
          const set = { deleted: true, deletedAt: now }
          if (positions[uid]) Object.assign(set, { deletedPosition: positions[uid].position, deletedAfter: positions[uid].after })
          if (uid === placeholderUid) set.placeholder = true
          return {
            updateOne: { filter: { stickerSet: packId, fileUniqueId: uid, deleted: { $ne: true } }, update: { $set: set } }
          }
        }))
      }
      // A succeeded publish changed the pack's stickers or title: its page did.
      const update = { $set: { updatedAt: now, contentUpdatedAt: now } }
      if (title) update.$set.title = title
      // The sweeper's schedule goes with the marker (utils/placeholder-sweeper.js).
      if (clearPlaceholder) update.$unset = { placeholderFileUniqueId: '', placeholderCheckAt: '', placeholderChecks: '' }
      await db.StickerSet.updateOne({ _id: packId }, update)
    }
  }
}

module.exports = { mongoRepo }
