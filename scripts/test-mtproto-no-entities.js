// An update pushed over MTProto must leave nothing behind in gram.js, and
// GetStickerSet must still go through without those stores. No network: the
// login and the sender are stubs.
const assert = require('assert')
process.env.TELEGRAM_API_ID = '1'
process.env.TELEGRAM_API_HASH = 'x'
const { TelegramClient } = require('telegram')
const { _handleUpdate } = require('telegram/client/updates')
const bigInt = require('big-integer')
TelegramClient.prototype.start = async () => {}
const { Api, getClient } = require('../utils/telegram-api')

;(async () => {
  const client = await getClient()

  const user = new Api.User({ id: bigInt(42), accessHash: bigInt(7), firstName: 'A', username: 'a' })
  const update = () => new Api.Updates({ updates: [], users: [user], chats: [], date: 1, seq: 1 })

  for (let i = 0; i < 100; i++) _handleUpdate(client, update())
  assert.strictEqual(client.session._entities.size, 0, 'session keeps no rows')
  assert.strictEqual(client._entityCache.cacheMap.size, 0, 'entity cache keeps nothing')

  const sent = { packs: [], documents: [] }
  client._sender = { send: async () => sent }
  const set = await client.invoke(new Api.messages.GetStickerSet({
    stickerset: new Api.InputStickerSetShortName({ shortName: 'a_by_b' }),
    hash: 0
  }))
  assert.strictEqual(set, sent)
  // A dropped connection, which gram.js reports as an error before it
  // reconnects, is counted and stays out of the error log; the rest gets there.
  const printed = []
  // The logger keeps console's own functions, so the streams are what is
  // watched.
  const original = { out: process.stdout.write, err: process.stderr.write }
  process.stdout.write = process.stderr.write = (chunk) => printed.push(String(chunk)) > 0
  try {
    client._log.error(new Error('Not connected'))
    client._log.warn('Connection closed while receiving data...')
    client._log.error('Automatic reconnection failed 5 time(s)')
    client._log.info('not at this level')
  } finally {
    process.stdout.write = original.out
    process.stderr.write = original.err
  }
  assert.strictEqual(require('../utils/telegram-api')._entityCounts().drops, 1)
  assert.strictEqual(printed.length, 1, printed.join('\n'))
  assert.match(printed[0], /\[ERROR\] \[mtproto\] Automatic reconnection failed/)

  console.log('test-mtproto-no-entities: ok')
  process.exit(0)
})().catch((err) => {
  console.error(err)
  process.exit(1)
})
