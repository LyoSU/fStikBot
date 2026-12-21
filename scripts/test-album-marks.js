// The files of an album that weren't added carry a 🤷, so the person sees
// which ones; the others don't. Fake ctx; no DB, no Telegram.
process.env.REDIS_HOST = ''
process.env.BOT_TOKEN = process.env.BOT_TOKEN || '1:test'
const assert = require('assert')

const utils = require('../utils')
let results = {}
utils.addSticker = async (ctx, file) => {
  const result = results[file.file_unique_id]
  if (result instanceof Error) throw result
  return result
}
const { _test: { addItems } } = require('../handlers/sticker')

const pack = { _id: 'p1', id: 'p1', name: 'p1_by_bot', title: 'Pack', packType: 'regular', owner: 'u1' }
const OK = { ok: { title: 'Pack', link: 'l', sticker: { _id: 's' }, stickerInfo: {} } }
const BAD = { error: { i18nKey: 'sticker.add.error.invalid_file' } }
const FULL = { error: { telegram: { code: 400, description: 'Bad Request: STICKERS_TOO_MUCH' } } }

// Runs an album (message id → result); gives what happened, in order.
const album = async (byMessage) => {
  results = Object.fromEntries(Object.entries(byMessage).map(([id, result]) => [`u${id}`, result]))
  const log = []
  const ctx = {
    chat: { id: 1, type: 'private' },
    from: { id: 1 },
    options: { username: 'bot' },
    config: { charTitleMax: 64 },
    i18n: { t: (key, vars) => `${key}${vars ? ' ' + JSON.stringify(vars) : ''}`, locale: () => 'en' },
    session: { userInfo: { id: 'u1', _id: 'u1', stickerSet: pack } },
    db: {
      Sticker: { findLiveBySource: async () => null, countDocuments: async () => 0 },
      StickerSet: { updateOne: async () => {}, exists: async () => true, findById: async () => null }
    },
    telegram: {
      callApi: async (method, data) => { if (method === 'setMessageReaction') log.push([data.message_id, data.reaction[0]?.emoji]) },
      getStickerSet: async () => null,
      sendChatAction: async () => {},
      deleteMessage: async () => {},
      editMessageText: async () => {}
    },
    replyWithHTML: async (text) => { log.push(text.split(' ')[0]); return { message_id: 99 } },
    replyWithChatAction: async () => {}
  }
  await addItems(ctx, pack, Object.keys(byMessage).map((id) => ({
    file: { file_id: `f${id}`, file_unique_id: `u${id}`, stickerType: 'photo' }, messageId: Number(id), replyTo: Number(id)
  })))
  return log
}

let failed = 0
const test = async (name, fn) => {
  try {
    await fn()
    console.log(`  PASS  ${name}`)
  } catch (err) {
    failed++
    console.log(`  FAIL  ${name}\n        ${err.stack}`)
  }
}

;(async () => {
  await test('only the failed files are marked, after the summary', async () => {
    const log = await album({ 1: OK, 2: BAD, 3: OK, 4: new Error('boom'), 5: { error: { type: 'duplicate' } } })
    assert.deepStrictEqual(log.slice(0, 4), ['sticker.add.album_progress', 'sticker.add.album_done', [2, '🤷'], [4, '🤷']])
    assert.strictEqual(log.filter(Array.isArray).length, 2)
  })
  await test('an album that went in whole gets no marks', async () => {
    assert.deepStrictEqual((await album({ 1: OK, 2: OK })).filter(Array.isArray), [])
  })
  await test('a pack that filled up: the rest is offered another pack, so it is not marked as failed', async () => {
    const log = await album({ 1: OK, 2: FULL, 3: OK })
    assert.ok(log.includes('sticker.add.full.text'), JSON.stringify(log))
    assert.deepStrictEqual(log.filter(Array.isArray), [])
  })

  if (failed) process.exit(1)
  console.log('album-marks test OK')
  process.exit(0)
})()
