const Markup = require('telegraf/markup')
const escapeHTML = require('./html-escape')
const { matchTelegramErrorReason, reasonKey, extractRetryAfterSeconds, rateLimitText } = require('./telegram-error')
const { isTransientError } = require('./transient-error')
const { logError } = require('./error-line')
const { logUid } = require('./log-uid')
const stripBotSuffix = require('./strip-bot-suffix')

const i18n = require('./i18n')

// Known Telegram API error description substrings → i18n key.
// Order matters only when substrings overlap — currently disjoint.
// Add a new known error = add a row. No branching in the rendering code.
// A file Telegram refused for its format or size is one text: the bot made
// that file, so a pixel size or a codec is nothing the person can act on.
const TELEGRAM_ERROR_MAP = [
  ['TOO_MUCH', 'error.telegram_reasons.pack_full'],
  ['STICKERSET_INVALID', 'callback.pack.answerCbQuer.not_found'],
  ['file is too big', 'error.file_too_big'],
  ['STICKER_VIDEO_BIG', 'sticker.add.error.invalid_file'],
  ['STICKER_PNG_NOPNG', 'sticker.add.error.invalid_file'],
  ['STICKER_PNG_DIMENSIONS', 'sticker.add.error.invalid_file'],
  ['STICKER_TGS_NOTGS', 'sticker.add.error.invalid_file'],
  ['STICKER_VIDEO_NOWEBM', 'sticker.add.error.invalid_file'],
  ['sticker not found', 'callback.sticker.error.not_found']
]

// The user only reads "something went wrong"; what Telegram actually said
// goes to the log, so the cause can be counted instead of guessed.
// The undo for a sticker that went to the wrong pack or came out badly. Only
// where the delete would go through, and only when the callback fits
// Telegram's 64 bytes (an inline pack's id is longer).
const deleteButton = (lang, result, meta) => {
  const fileUniqueId = result.ok.sticker?.fileUniqueId
  if (!meta.canDelete || !fileUniqueId) return null
  const data = `delete_sticker:${fileUniqueId}`
  if (Buffer.byteLength(data) > 64) return null
  return Markup.callbackButton(i18n.t(lang, 'callback.sticker.btn.delete'), data)
}

const logUnknown = (error, meta) => logError(error?.telegram || error?.message || 'unnamed add failure', {
  kind: 'add_unknown',
  where: meta.where || 'add-sticker',
  level: 'warn',
  fields: { uid: logUid(meta.userId), format: meta.format }
})

/**
 * @param {Object} [meta] who and where, for the log line when the user gets
 *   the generic error: `userId` (hashed), `where`, `format`; `private` when the
 *   reply goes to a private chat (enables the "new pack / my packs" buttons);
 *   `emojiHint` when the user may change the emoji of a sticker already there;
 *   `canDelete` when the user may delete from this pack (private chats only):
 *   a single add then gets a delete button next to the pack one;
 *   `trimmed` ({ kept, total } in seconds) when only the start of a video was
 *   taken
 */
module.exports = (addStickerResult, lang, meta = {}) => {
  let messageText = ''
  let replyMarkup = {}

  if (addStickerResult.ok) {
    if (addStickerResult.ok.inline) {
      messageText = i18n.t(lang, 'sticker.add.ok_inline', {
        title: escapeHTML(stripBotSuffix(addStickerResult.ok.stickerSet.title))
      })

      replyMarkup = Markup.inlineKeyboard([[
        Markup.switchToChatButton(i18n.t(lang, 'callback.pack.btn.send_to_chat'), ''),
        deleteButton(lang, addStickerResult, meta)
      ].filter(Boolean)])
    } else {
      messageText = i18n.t(lang, 'sticker.add.ok', {
        title: escapeHTML(stripBotSuffix(addStickerResult.ok.title)),
        link: addStickerResult.ok.link
      })

      // Monochrome (needs_repainting) emoji added to a regular pack stays
      // white-on-transparent — say so, or a light-theme user sees a "blank"
      // sticker and assumes the bot broke it.
      if (addStickerResult.ok.repainting) {
        messageText += '\n' + i18n.t(lang, 'sticker.add.ok_repainting_notice')
      }

      if (meta.trimmed) messageText += '\n' + i18n.t(lang, 'sticker.add.ok_trimmed', meta.trimmed)

      replyMarkup = Markup.inlineKeyboard([[
        Markup.urlButton(i18n.t(lang, 'callback.pack.btn.use_pack'), addStickerResult.ok.link),
        deleteButton(lang, addStickerResult, meta)
      ].filter(Boolean)])
    }
  } else if (addStickerResult.error) {
    if (addStickerResult.error.type === 'unconfirmed') {
      messageText = i18n.t(lang, 'sticker.add.error.unconfirmed')
      if (addStickerResult.error.link) {
        replyMarkup = Markup.inlineKeyboard([
          Markup.urlButton(i18n.t(lang, 'callback.pack.btn.use_pack'), addStickerResult.error.link)
        ])
      }
    } else if (addStickerResult.error.type === 'in_progress') {
      // The same file is still on its way into this pack (a video converting).
      messageText = i18n.t(lang, 'sticker.add.error.in_progress')
    } else if (addStickerResult.error.type === 'duplicate') {
      // The one way to change an older sticker's emoji is to send it and then
      // the emoji (handlers/sticker-update.js) — said only here, where it
      // applies, and only to whoever may do it.
      messageText = i18n.t(lang, meta.emojiHint ? 'sticker.add.error.have_already_emoji' : 'sticker.add.error.have_already')

      if (addStickerResult.error.sticker) {
        // Neither is the expected answer to "already there", so neither is
        // coloured; adding it again comes first, removing it is the rarer wish.
        replyMarkup = Markup.inlineKeyboard([
          Markup.callbackButton(i18n.t(lang, 'callback.sticker.btn.copy'), `restore_sticker:${addStickerResult.error.sticker.fileUniqueId}`),
          Markup.callbackButton(i18n.t(lang, 'callback.sticker.btn.delete'), `delete_sticker:${addStickerResult.error.sticker.fileUniqueId}`)
        ])
      }
    } else if (addStickerResult.error.i18nKey) {
      // Data-driven inline-error path: addSticker short-circuited with a
      // known i18n key (download failed, too big, queue full, etc.).
      // Adding a new inline error = add an i18n key, no code change here.
      messageText = i18n.t(lang, addStickerResult.error.i18nKey)
    } else if (addStickerResult.error.telegram) {
      const errDescription = addStickerResult.error.telegram.description || ''
      if (matchTelegramErrorReason(addStickerResult.error.telegram) === 'rate_limited') {
        // addStickerToSet 429 with retry_after > maxWait fails fast; the user
        // used to read the raw "Too Many Requests: retry after 10".
        messageText = rateLimitText((key, vars) => i18n.t(lang, key, vars), extractRetryAfterSeconds(addStickerResult.error.telegram))
      } else if (isTransientError(addStickerResult.error.telegram)) {
        // A 502/504 or a dropped connection, with retries already spent (and,
        // for the add itself, the set checked): Telegram's moment, not the
        // file's — say so instead of "something went wrong".
        messageText = i18n.t(lang, 'error.telegram_reasons.telegram_unavailable')
      } else {
        // Only what we have words for reaches the user. Raw text never does:
        // a network error's message once carried the bot token into the chat
        // (2026-10-27), and Telegram's descriptions are not for people.
        const hit = errDescription && TELEGRAM_ERROR_MAP.find(([needle]) => errDescription.includes(needle))
        const reason = matchTelegramErrorReason(addStickerResult.error.telegram)
        messageText = hit
          ? i18n.t(lang, hit[1])
          : reason ? i18n.t(lang, reasonKey(reason)) : i18n.t(lang, 'error.unknown')
        if (!hit && !reason) logUnknown(addStickerResult.error, meta)

        // A full or vanished pack: the fix is another pack, one tap away.
        // A full one can also make room: the text says so, and the button
        // opens the delete mode (any sticker sent there is removed).
        // Private chats only: those callbacks are private-chat actions.
        if (meta.private && (reason === 'pack_full' || reason === 'pack_invalid')) {
          const rows = [[
            Markup.callbackButton(i18n.t(lang, 'cmd.start.btn.new'), 'new_pack:null'),
            Markup.callbackButton(i18n.t(lang, 'cmd.start.commands.packs'), 'packs:null')
          ]]
          if (reason === 'pack_full') rows.push([Markup.callbackButton(i18n.t(lang, 'cmd.start.commands.delete'), 'delete_sticker')])
          replyMarkup = Markup.inlineKeyboard(rows)
        }
      }
    } else {
      // uploadSticker's internal { error: { message } } and anything else
      // unnamed: the cause is in the log, the user gets plain words.
      messageText = i18n.t(lang, 'error.unknown')
      logUnknown(addStickerResult.error, meta)
    }
  }

  return {
    messageText,
    replyMarkup
  }
}
