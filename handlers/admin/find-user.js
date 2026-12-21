const { escapeHTML: escape } = require('../../utils')
const telegramApi = require('../../utils/telegram-api')

// The user an admin means by a numeric ID or a @username.
// Returns { user } or { error: text for the admin }.
module.exports = async (ctx, input) => {
  const name = String(input || '').trim().replace(/^@/, '')
  if (/^\d+$/.test(name)) {
    const user = await ctx.db.User.findOne({ telegram_id: Number(name) })
    return user ? { user } : { error: '❌ User not found. Check the ID and try again.' }
  }
  if (!/^\w+$/.test(name)) return { error: '❌ Send a numeric ID or a @username.' }

  // Telegram is asked who has the name now: the one stored with a user is from
  // their last message, and two users can have the same.
  const id = await telegramApi.userIdByUsername(name)
  if (id === null) return { error: '❌ Could not look up the username right now. Send the numeric ID.' }
  if (id === false) return { error: `❌ No user has the username @${escape(name)} now. Send the numeric ID.` }
  const user = await ctx.db.User.findOne({ telegram_id: id })
  return user ? { user } : { error: `❌ @${escape(name)} (<code>${id}</code>) has never used the bot.` }
}
