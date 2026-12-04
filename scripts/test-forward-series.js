// A quick series of forwarded files (handlers/sticker.js) is one batch: one
// progress message and one summary, like an album. A single forwarded file,
// and files that aren't forwarded, keep their reply each. "Too many files" is
// said once per burst. Fake ctx; no DB, no Telegram.

process.env.BOT_TOKEN = process.env.BOT_TOKEN || '1:test'
process.env.FORWARD_SERIES_QUIET_MS = '40'
process.env.STICKER_QUEUE_PER_USER = '2'
const assert = require('assert')
const handleSticker = require('../handlers/sticker')

let passed = 0
let failed = 0

async function test (name, fn) {
  try {
    await fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (error) {
    failed++
    console.log(`  FAIL  ${name}\n        ${error.stack}`)
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let userSeq = 100
const pack = { _id: 'p1', id: 'p1', name: 'p1_by_bot', title: 'Pack :: @bot', packType: 'regular', owner: 'u1' }

// Every file meets itself as a duplicate after `delayMs`: the add path stops
// there, without Telegram.
const makeCtx = ({ delayMs = 0 } = {}) => {
  const userId = userSeq++
  const replies = []
  const session = { userInfo: { id: 'u1', _id: 'u1', locale: 'en', stickerSet: pack } }
  const base = {
    replies,
    chat: { id: userId, type: 'private' },
    from: { id: userId },
    options: { username: 'bot' },
    config: { charTitleMax: 64 },
    i18n: { t: (key, vars) => `${key}${vars ? ' ' + JSON.stringify(vars) : ''}`, locale: () => 'en' },
    session,
    db: {
      Sticker: {
        findLiveBySource: async () => {
          if (delayMs) await wait(delayMs)
          return { _id: 'dup', fileId: 'f', getFileId: () => 'f' }
        }
      },
      StickerSet: { updateOne: async () => {}, exists: async () => false }
    },
    telegram: {
      callApi: async () => {},
      getStickerSet: async () => null,
      sendChatAction: async () => {},
      deleteMessage: async () => {},
      editMessageText: async () => {}
    },
    replyWithHTML: async (text, extra) => { replies.push({ text, extra }); return { message_id: 1 } },
    replyWithChatAction: async () => {}
  }
  // One ctx per update, sharing the session, as telegraf does.
  base.send = (messageId, extra = {}) => handleSticker({
    ...base,
    message: {
      message_id: messageId,
      chat: base.chat,
      sticker: { file_id: `f${messageId}`, file_unique_id: `u${messageId}`, set_name: 'their_pack' },
      ...extra
    }
  }, () => {})
  return base
}

const forwarded = { forward_origin: { type: 'user' }, forward_date: 1 }
const keys = (ctx) => ctx.replies.map((r) => r.text.split(' ')[0])

;(async () => {
  await test('a series of forwarded stickers gets one progress and one summary', async () => {
    const ctx = makeCtx()
    for (let id = 1; id <= 6; id++) await ctx.send(id, forwarded)
    await wait(200)
    assert.deepStrictEqual(keys(ctx), ['sticker.add.album_progress', 'sticker.add.album_done'])
    assert.ok(ctx.replies[1].text.includes('"total":6'))
  })

  await test('a single forwarded sticker gets its own reply, as before', async () => {
    const ctx = makeCtx()
    await ctx.send(1, forwarded)
    await wait(150)
    assert.strictEqual(ctx.replies.length, 1)
    assert.ok(!keys(ctx).includes('sticker.add.album_progress'))
    assert.ok(!keys(ctx).includes('sticker.add.album_done'))
  })

  await test('files that are not forwarded are not batched', async () => {
    const ctx = makeCtx()
    for (let id = 1; id <= 2; id++) await ctx.send(id)
    await wait(150)
    assert.strictEqual(ctx.replies.length, 2)
    assert.ok(!keys(ctx).includes('sticker.add.album_done'))
  })

  await test('"too many files" is said once per burst', async () => {
    const ctx = makeCtx({ delayMs: 100 })
    for (let id = 1; id <= 6; id++) await ctx.send(id)
    const full = ctx.replies.filter((r) => r.text.startsWith('sticker.add.error.queue_full'))
    assert.strictEqual(full.length, 1)
    await wait(400)
  })

  console.log(`\nforward series: ${passed} passed, ${failed} failed`)
  if (failed) process.exit(1)
  console.log('forward series test OK')
  process.exit(0)
})()
