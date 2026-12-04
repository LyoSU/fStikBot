// Service messages in a private chat (pinned, wallpaper, auto-delete timer)
// are ignored by bot/commands.js; answers the bot asked for are not.
const assert = require('assert')
const isServiceMessage = require('../utils/service-message')

const cases = [
  [{ message_id: 1, pinned_message: { message_id: 0 } }, true],
  [{ message_id: 1, chat_background_set: {} }, true],
  [{ message_id: 1, message_auto_delete_timer_changed: { message_auto_delete_time: 86400 } }, true],
  [{ message_id: 1, write_access_allowed: {} }, true],
  [{ message_id: 1, users_shared: { request_id: 1, users: [] } }, false],
  [{ message_id: 1, successful_payment: {} }, false],
  [{ message_id: 1, text: 'hi' }, false],
  [{ message_id: 1, sticker: {} }, false],
  [undefined, false]
]

for (const [message, expected] of cases) {
  assert.strictEqual(isServiceMessage(message), expected, JSON.stringify(message))
}
console.log('service message test OK')
