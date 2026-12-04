// Telegram's service messages that can reach a private chat with the bot.
// users_shared and the payment ones are answers the bot asked for: not here.
const KEYS = [
  'pinned_message',
  'chat_background_set',
  'message_auto_delete_timer_changed',
  'write_access_allowed',
  'proximity_alert_triggered',
  'new_chat_title',
  'new_chat_photo',
  'delete_chat_photo',
  'boost_added',
  'connected_website',
  'forum_topic_created',
  'forum_topic_edited',
  'forum_topic_closed',
  'forum_topic_reopened',
  'general_forum_topic_hidden',
  'general_forum_topic_unhidden',
  'video_chat_scheduled',
  'video_chat_started',
  'video_chat_ended',
  'video_chat_participants_invited'
]

/** Whether a message is one of Telegram's service messages (see KEYS). */
const isServiceMessage = (message) => !!message && KEYS.some((key) => key in message)

module.exports = isServiceMessage
