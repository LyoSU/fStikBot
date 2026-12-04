// Unit tests for files sent before a pack exists: the new-pack wizard keeps
// them (handlers/sticker.js holdForNewPack) instead of asking its question
// again, and the 👀 it puts on them goes away once they are added.
// Fake ctx; no DB, no Telegram.

process.env.BOT_TOKEN = process.env.BOT_TOKEN || '1:test'
const assert = require('assert')
const { holdForNewPack, flushPendingStickers } = require('../handlers/sticker')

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

const makeCtx = (message) => {
  const calls = []
  return {
    calls,
    chat: { id: 7, type: 'private' },
    from: { id: 7 },
    message,
    session: {},
    telegram: { callApi: async (method, args) => { calls.push({ method, args }) } }
  }
}

const photo = (id) => ({ message_id: id, photo: [{ file_id: `f${id}`, file_unique_id: `u${id}`, width: 512, height: 512 }] })

;(async () => {
  await test('a photo is held and marked with 👀', async () => {
    const ctx = makeCtx(photo(10))
    assert.strictEqual(holdForNewPack(ctx), true)
    const { items } = ctx.session.pendingStickers
    assert.strictEqual(items.length, 1)
    assert.strictEqual(items[0].messageId, 10)
    assert.strictEqual(items[0].held, true)
    assert.deepStrictEqual(ctx.calls[0].args.reaction, [{ type: 'emoji', emoji: '👀' }])
  })

  await test('text is not held', async () => {
    const ctx = makeCtx({ message_id: 11, text: 'My pack' })
    assert.strictEqual(holdForNewPack(ctx), false)
    assert.strictEqual(ctx.session.pendingStickers, undefined)
    assert.strictEqual(ctx.calls.length, 0)
  })

  await test('several files pile up in order', async () => {
    const ctx = makeCtx(photo(20))
    holdForNewPack(ctx)
    ctx.message = photo(21)
    holdForNewPack(ctx)
    assert.deepStrictEqual(ctx.session.pendingStickers.items.map((i) => i.messageId), [20, 21])
  })

  await test('flushing into the new pack clears the 👀', async () => {
    const ctx = makeCtx(photo(30))
    holdForNewPack(ctx)
    ctx.calls.length = 0
    // schedule() needs more than the fake ctx has, so only what happens
    // before it is checked.
    try { flushPendingStickers(ctx, { _id: 'p', name: 'p_by_bot' }) } catch (_) {}
    assert.strictEqual(ctx.session.pendingStickers, null)
    const cleared = ctx.calls.find((c) => c.method === 'setMessageReaction' && c.args.message_id === 30)
    assert.ok(cleared, 'reaction removed')
    assert.deepStrictEqual(cleared.args.reaction, [])
  })

  console.log(`\nnew-pack hold: ${passed} passed, ${failed} failed`)
  if (failed) process.exit(1)
  console.log('new-pack hold test OK')
  process.exit(0)
})()
