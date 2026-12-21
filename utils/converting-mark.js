// 👀 on a video while it converts: without it nothing showed that the bot had
// the file. Most take a few seconds and are answered before the mark is due.
//
// The mark is only taken off here, by the process that answers for the job;
// after a restart that may be one that never put it on.
const telegram = require('./telegram')

const MARK_AFTER_MS = 2000

// job id → { timer, sent }, until the mark is on (or was never needed)
const pending = new Map()

const react = ({ chatId, replyToMessageId }, emoji) => telegram.callApi('setMessageReaction', {
  chat_id: chatId,
  message_id: replyToMessageId,
  reaction: emoji ? [{ type: 'emoji', emoji }] : []
}).catch(() => {}) // a hint only: reactions can be off in a group

/** `input` is the job's (utils/add-sticker.js). */
function start (jobId, input, delay = MARK_AFTER_MS) {
  // A queue message under the video already says it is being worked on.
  if (!input.replyToMessageId || input.convertingMessageId) return
  const id = String(jobId)
  const entry = {}
  entry.timer = setTimeout(() => {
    entry.sent = react(input, '👀').then(() => { pending.delete(id) })
  }, delay)
  pending.set(id, entry)
}

/**
 * The job is over. `mine`: this process answers for it, so it takes the mark
 * off; otherwise it only stops putting one on.
 */
async function end (jobId, input, mine) {
  const id = String(jobId)
  const entry = pending.get(id)
  if (entry && !entry.sent) {
    clearTimeout(entry.timer)
    pending.delete(id)
    return
  }
  if (entry) await entry.sent
  if (mine && input?.replyToMessageId && !input.convertingMessageId) await react(input, null)
}

module.exports = { start, end }
