// banners/index.js sends every screen as text. A button under an old photo
// banner can't edit it into text, so that message is replaced instead.

const assert = require('assert')
const { sendBanner, editBanner, replyOrEditBanner } = require('../banners')

let passed = 0
let failed = 0
async function test (name, fn) {
  try {
    await fn()
    console.log('  PASS ', name)
    passed++
  } catch (err) {
    console.log('  FAIL ', name, '\n', err)
    failed++
  }
}

function fakeCtx (message, { editError } = {}) {
  const calls = []
  return {
    calls,
    callbackQuery: message ? { message } : undefined,
    reply: async (text, extra) => { calls.push(['reply', text, extra]); return { text } },
    editMessageText: async (text, extra) => {
      calls.push(['edit', text, extra])
      if (editError) throw editError
      return { text }
    },
    deleteMessage: async () => { calls.push(['delete']) }
  }
}

const markup = { inline_keyboard: [[{ text: 'a', callback_data: 'a' }]] }

;(async () => {
  await test('send is a text message with HTML and no link preview', async () => {
    const ctx = fakeCtx()
    await sendBanner(ctx, 'packs', '<b>x</b>', { reply_markup: markup })
    assert.deepStrictEqual(ctx.calls, [['reply', '<b>x</b>', { parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: markup }]])
  })

  await test('a text message is edited in place', async () => {
    const ctx = fakeCtx({ message_id: 1, text: 'old' })
    await editBanner(ctx, 'packs', 'new', { reply_markup: markup })
    assert.strictEqual(ctx.calls.length, 1)
    assert.strictEqual(ctx.calls[0][0], 'edit')
    assert.strictEqual(ctx.calls[0][2].reply_markup, markup)
  })

  await test('an old photo banner is deleted and the screen sent as text', async () => {
    const ctx = fakeCtx({ message_id: 1, photo: [{ file_id: 'p' }] })
    await replyOrEditBanner(ctx, 'packs', 'new', { reply_markup: markup })
    assert.deepStrictEqual(ctx.calls.map((c) => c[0]), ['delete', 'reply'])
  })

  await test('"not modified" is quiet', async () => {
    const ctx = fakeCtx({ message_id: 1, text: 'same' }, { editError: { description: 'Bad Request: message is not modified' } })
    await editBanner(ctx, 'packs', 'same', {})
    assert.deepStrictEqual(ctx.calls.map((c) => c[0]), ['edit'])
  })

  await test('a message that can\'t be edited gets a fresh one', async () => {
    const ctx = fakeCtx({ message_id: 1, text: 'old' }, { editError: { description: "Bad Request: message can't be edited" } })
    await editBanner(ctx, 'packs', 'new', {})
    assert.deepStrictEqual(ctx.calls.map((c) => c[0]), ['edit', 'reply'])
  })

  console.log(`${passed} passed, ${failed} failed`)
  if (failed) process.exit(1)
})()
