const { db } = require('../database')
const telegram = require('../utils/telegram').get(process.env.MAIN_BOT_TOKEN)
const escapeHTML = require('../utils/html-escape')
const log = require('../utils/logger').scope('broadcast:notify')
const { STATUS, PAUSED_BY_ADMIN } = require('./status')

const TEXT = {
  [STATUS.COMPLETED]: (b) => `✅ Broadcast <b>${escapeHTML(b.name)}</b> is done.\n` +
    `Delivered ${b.progress.sent.toLocaleString('en-US')}, not delivered ${b.progress.failed.toLocaleString('en-US')}.`,
  [STATUS.PAUSED]: (b) => `⏸ Broadcast <b>${escapeHTML(b.name)}</b> stopped and waits for you.\n` +
    `<i>${escapeHTML(b.pausedReason || '')}</i>`,
  [STATUS.FAILED]: (b) => `💥 Broadcast <b>${escapeHTML(b.name)}</b> crashed. It can be continued from where it stopped.`
}

// Tell whoever created the campaign that it ended or needs them: nobody
// watches a status card for the hours a campaign takes. Best effort.
const notifyAuthor = async (broadcastId) => {
  try {
    const broadcast = await db.Broadcast.findById(broadcastId).select('name status pausedReason progress createdBy').lean()
    const text = broadcast && TEXT[broadcast.status]
    if (!text || !broadcast.createdBy) return
    if (broadcast.status === STATUS.PAUSED && broadcast.pausedReason === PAUSED_BY_ADMIN) return
    const author = await db.User.findById(broadcast.createdBy).select('telegram_id').lean()
    if (!author) return
    await telegram.callApi('sendMessage', {
      chat_id: author.telegram_id,
      text: text(broadcast),
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: [[{ text: '📊 Open', callback_data: `admin:messaging:status:${broadcastId}` }]] }
    })
  } catch (err) {
    log.warn(`could not notify the author of ${broadcastId}: ${err.message}`)
  }
}

module.exports = { notifyAuthor }
