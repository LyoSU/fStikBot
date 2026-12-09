// A user's own pack link: the rows are made to match the pack. The Bot API
// lists a pack, or a sticker, deleted outside it for 15 more minutes (test
// bot 2026-12-09), so the list is checked against the server's own before
// anything is written. No network, no DB: stubs.

process.env.BOT_TOKEN = process.env.BOT_TOKEN || '1:test'
const assert = require('assert')
const restore = require('../handlers/pack-restore')

let passed = 0
let failed = 0
async function test (name, fn) {
  try {
    await fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (error) {
    failed++
    console.log(`  FAIL  ${name}`)
    console.log(`        ${error.stack}`)
  }
}

const NAME = 'cats_by_bot'

const makeCtx = ({ listed, rows }) => {
  const pack = {
    _id: 'p1',
    name: NAME,
    title: 'Cats',
    owner: 'u1',
    create: true,
    hide: false,
    emojiSuffix: '🌟',
    // Selecting and showing the menu is not what is tested here.
    deleted: true,
    save: async () => {}
  }
  const ctx = {
    match: [null, null, NAME],
    message: { message_id: 3 },
    options: { username: 'bot' },
    i18n: { t: (key) => key },
    session: { userInfo: { id: 'u1', _id: 'u1' } },
    bulk: null,
    archived: null,
    replies: [],
    telegram: { getStickerSet: async () => ({ name: NAME, title: 'Cats', stickers: listed.map((uid) => ({ file_unique_id: uid, file_id: `f_${uid}`, emoji: '😀', type: 'regular' })) }) },
    db: {
      StickerSet: { findOne: async () => pack },
      User: { findById: async () => ({ _id: 'u1' }), updateOne: async () => {} },
      Sticker: {
        find: () => ({ sort: () => ({ lean: async () => rows.map((uid) => ({ _id: `row_${uid}`, fileUniqueId: uid })) }) }),
        bulkWrite: async (ops) => { ctx.bulk = ops; return {} },
        updateMany: async (filter) => { ctx.archived = filter }
      }
    },
    replyWithHTML: async (text) => { ctx.replies.push(text) }
  }
  return ctx
}

const run = (ctx) => restore(ctx, async () => { throw new Error('next() must not be called') })

;(async () => {
  await test('a sticker the server no longer has is not written back as live', async () => {
    const ctx = makeCtx({ listed: ['a', 'b', 'gone'], rows: ['a', 'b', 'gone'] })
    restore._deps.freshUids = async () => ['a', 'b']
    await run(ctx)
    assert.deepStrictEqual(ctx.bulk.map((op) => op.updateOne.filter._id), ['row_a', 'row_b'])
    // Everything outside the live list is archived, the stale row with it.
    assert.deepStrictEqual(ctx.archived.$or[0].fileUniqueId.$nin, ['a', 'b'])
    assert.deepStrictEqual(ctx.replies, ['callback.pack.answerCbQuer.restored'])
  })

  await test('the Bot API lists the pack, the server says it is gone: nothing written, "can\'t restore"', async () => {
    const ctx = makeCtx({ listed: ['a'], rows: ['a'] })
    restore._deps.freshUids = async () => false
    await run(ctx)
    assert.strictEqual(ctx.bulk, null)
    assert.strictEqual(ctx.archived, null)
    assert.deepStrictEqual(ctx.replies, ['callback.pack.error.restore'])
  })

  await test('the server can\'t be asked: the Bot API list is used as before', async () => {
    const ctx = makeCtx({ listed: ['a', 'b'], rows: ['a'] })
    restore._deps.freshUids = async () => null
    await run(ctx)
    assert.strictEqual(ctx.bulk.length, 2)
    assert.ok(ctx.bulk[1].insertOne, 'a sticker without a row gets one')
    assert.deepStrictEqual(ctx.replies, ['callback.pack.answerCbQuer.restored'])
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})()
