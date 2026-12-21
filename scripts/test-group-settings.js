// /group_settings (handlers/group-settings.js) always answers: admins get the
// settings, an admin posting as the group itself too, everyone else is told
// who can change them. And a pack made elsewhere can't be boosted from an old
// menu. Runs without a DB or Telegram.

const assert = require('assert')
const Context = require('telegraf/context')
const groupSettings = require('../handlers/group-settings')
const packBoost = require('../handlers/pack-boost')

const GROUP = -100500
// Own data properties, so they shadow Context's getters.
const makeCtx = (props) => Object.create(Context.prototype, Object.fromEntries(
  Object.entries({ update: {}, message: undefined, callbackQuery: undefined, inlineQuery: undefined, ...props })
    .map(([key, value]) => [key, { value, writable: true, enumerable: true, configurable: true }])
))

const base = (replies) => ({
  options: { username: 'TestBot' },
  config: { stickerLinkPrefix: 't.me/addstickers/', emojiLinkPrefix: 't.me/addemoji/' },
  me: 'TestBot',
  i18n: { t: (key) => key },
  replyWithHTML: async (text) => { replies.push(text) }
})

const command = async ({ from, senderChat }) => {
  const replies = []
  const message = { message_id: 1, text: '/group_settings', entities: [{ type: 'bot_command', offset: 0, length: 15 }], from: { id: from }, sender_chat: senderChat && { id: senderChat } }
  await groupSettings.middleware()(makeCtx({
    ...base(replies),
    updateType: 'message',
    updateSubTypes: ['text'],
    message,
    from: message.from,
    chat: { id: GROUP, type: 'supergroup' },
    telegram: { getChatAdministrators: async () => [{ user: { id: 7 } }] },
    db: { Group: { findOne: () => ({ populate: async () => ({ settings: { rights: {} } }) }) } }
  }), async () => {})
  return replies
}

const main = async () => {
  const shown = (replies) => replies.length === 1 && replies[0].startsWith('callback.group_settings.no_pack')
  assert.ok(shown(await command({ from: 7 })), 'an admin')
  assert.ok(shown(await command({ from: 1087968824, senderChat: GROUP })), 'an anonymous admin')
  assert.deepStrictEqual(await command({ from: 8 }), ['callback.group_settings.admin_only'])
  assert.deepStrictEqual(await command({ from: 8, senderChat: -100999 }), ['callback.group_settings.admin_only'], 'someone posting as their own channel')

  const toasts = []
  const id = 'a'.repeat(24)
  await packBoost.middleware()(makeCtx({
    ...base([]),
    updateType: 'callback_query',
    updateSubTypes: [],
    callbackQuery: { data: `boost:${id}` },
    session: { userInfo: { id: 'u1', _id: 'u1', balance: 5 } },
    db: { StickerSet: { findById: async () => ({ _id: id, id, owner: 'u1', thirdParty: true }) } },
    answerCbQuery: async (text) => { toasts.push(text) },
    editMessageText: async () => { throw new Error('offered a boost') }
  }), async () => {})
  assert.deepStrictEqual(toasts, ['callback.pack.answerCbQuer.not_found'])

  console.log('group settings test OK')
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1) })
