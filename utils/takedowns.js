// Keeps files that were taken down (database/models/file-takedown.js) from
// going into packs again. Asked where the source file is picked, before any
// conversion: an upload gets a document id of its own, so after one there is
// nothing left to compare.
//
// Only the file itself counts, never the original it shares with others: one
// original can stand behind different pictures (2026-12-21: 1313 clean stickers
// were blocked that way).
const log = require('./logger').scope('takedowns')

const MAX_TIME_MS = 2000
const WEB_LOCATION = 1 << 24
const FILE_REFERENCE = 1 << 25

// Runs of zero bytes are written as 0 + count.
const zeroDecode = (bytes) => {
  const out = []
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0 && i + 1 < bytes.length) {
      for (let n = bytes[++i]; n > 0; n--) out.push(0)
    } else {
      out.push(bytes[i])
    }
  }
  return Buffer.from(out)
}

/**
 * The document id inside a Bot API file_id. The same layout as fstikbot-api's
 * utils/file-key.js, which the list is written with: int32 type, int32 dc,
 * [TL bytes file reference], int64 id, int64 access_hash, …, version.
 *
 * @param {string} fileId
 * @returns {string|null} null when it can't be read
 */
const documentIdOf = (fileId) => {
  try {
    const raw = zeroDecode(Buffer.from(fileId, 'base64url'))
    const version = raw[raw.length - 1]
    if (version < 2 || version > 4) return null
    const type = raw.readInt32LE(0)
    if (type & WEB_LOCATION) return null

    let at = 8
    if (type & FILE_REFERENCE) {
      const long = raw[at] === 254
      at += long ? 4 + raw.readUIntLE(at + 1, 3) : 1 + raw[at]
      at += (4 - at % 4) % 4
    }
    raw.readBigInt64LE(at + 8) // the access_hash must be there too
    return String(raw.readBigInt64LE(at))
  } catch (_) {
    return null
  }
}

/**
 * Which of these files were taken down. When the list can't be read, none: an
 * outage must not stop every add, and the API still won't serve the file.
 *
 * @param {Array<string|undefined>} fileIds
 * @param {Object} [FileTakedown] the model
 * @returns {Promise<Set<string>>} the file_ids that may not be used
 */
const takenDown = async (fileIds, FileTakedown = require('../database').db.FileTakedown) => {
  const documents = new Map()
  for (const fileId of fileIds) {
    const id = fileId && documentIdOf(fileId)
    if (id) documents.set(fileId, id)
  }
  if (!documents.size) return new Set()

  try {
    const rows = await FileTakedown.find({ _id: { $in: [...new Set(documents.values())] } })
      .select('_id').maxTimeMS(MAX_TIME_MS).lean()
    const listed = new Set(rows.map((row) => row._id))
    return new Set([...documents].filter(([, id]) => listed.has(id)).map(([fileId]) => fileId))
  } catch (err) {
    log.warn('the takedown list could not be read:', err.message)
    return new Set()
  }
}

// What an add answers with. The text is the one for any file that won't do;
// `reason` names it in the metrics (utils/failure-reason.js).
const TAKEN_DOWN = { error: { i18nKey: 'sticker.add.error.invalid_file', reason: 'taken_down' } }

module.exports = { documentIdOf, takenDown, TAKEN_DOWN }
