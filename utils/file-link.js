// getFile for an add, with one more try when Telegram says the file is not
// there: "wrong file_id or the file is temporarily unavailable" (prod,
// about 20 adds a week). The cause is not known yet: a file Telegram has not
// finished storing, a sticker whose pack was deleted, something else. Each
// final refusal is logged with what kind of file it was, so it can be
// counted instead of guessed.
const { logError } = require('./error-line')

const UNAVAILABLE = /wrong file_id|temporarily unavailable/i
const RETRY_AFTER_MS = 2000

const isFileUnavailable = (error) => UNAVAILABLE.test(error?.description || error?.response?.description || error?.message || '')

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// What the file was, in words safe for the log: no ids, no names.
const inputKind = (file) => {
  if (file.type || file.set_name !== undefined || file.is_video !== undefined) return 'sticker'
  if (file.mime_type) return `document:${String(file.mime_type).slice(0, 40)}`
  if (file.width) return 'photo'
  return 'other'
}

// Whether the sticker's pack is gone: true / false, undefined when unknown.
const packGone = async (telegram, file) => {
  if (!file.set_name) return undefined
  return telegram.getStickerSet(file.set_name).then(
    () => false,
    (error) => /STICKERSET_INVALID|STICKERPACK_NOT_FOUND/i.test(error?.description || '') ? true : undefined
  )
}

/**
 * @returns {Promise<string | {error: {telegram: Error}}>} the file URL, or the
 *   error in add-sticker's result shape
 */
async function fileLinkForAdd (ctx, file, { retryAfterMs = RETRY_AFTER_MS } = {}) {
  try {
    return await ctx.telegram.getFileLink(file)
  } catch (error) {
    if (!isFileUnavailable(error)) return { error: { telegram: error } }
  }

  await delay(retryAfterMs)
  try {
    return await ctx.telegram.getFileLink(file)
  } catch (error) {
    if (isFileUnavailable(error)) {
      const date = ctx.message?.date || ctx.callbackQuery?.message?.reply_to_message?.date
      logError(error, {
        kind: 'file_unavailable',
        where: 'add-sticker',
        level: 'warn',
        fields: {
          input: inputKind(file),
          packGone: await packGone(ctx.telegram, file).catch(() => undefined),
          sizeKb: file.file_size ? Math.round(file.file_size / 1024) : undefined,
          ageS: date ? Math.round(Date.now() / 1000 - date) : undefined
        }
      })
    }
    return { error: { telegram: error } }
  }
}

module.exports = { fileLinkForAdd, isFileUnavailable }
