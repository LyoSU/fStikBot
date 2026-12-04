// Tool modes (/delete, /clear, ...) switch off after a stretch with no
// activity, say so, and don't act on the message that arrived late.
// Drives the real stage with a fake context.
const assert = require('assert')
const Context = require('telegraf/context')
// Scene modules build a Telegram client at load; it is never called here.
process.env.BOT_TOKEN = process.env.BOT_TOKEN || '1:test'
const stage = require('../scenes')

let passed = 0
let failed = 0
const test = async (name, fn) => {
  try {
    await fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (err) {
    failed++
    console.log(`  FAIL  ${name}\n        ${err.message}`)
  }
}

const now = () => Math.floor(Date.now() / 1000)

// Own data properties, so they shadow Context's getters (message, chat, ...).
const own = (target, props) => {
  for (const [key, value] of Object.entries(props)) {
    Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true })
  }
  return target
}

const makeCtx = (session, update) => {
  const replies = []
  // telegraf's compose only accepts its own Context; the fields are set on top.
  const ctx = own(Object.create(Context.prototype), {
    update: {},
    message: undefined,
    callbackQuery: undefined,
    session,
    chat: { id: 1, type: 'private' },
    from: { id: 1 },
    i18n: { t: (key, vars) => `${key}${vars ? JSON.stringify(vars) : ''}` },
    replies,
    reply: async (text, extra) => replies.push({ text, extra }),
    replyWithHTML: async (text, extra) => replies.push({ text, extra }),
    answerCbQuery: async () => {},
    editMessageReplyMarkup: async () => {},
    updateType: update.callbackQuery ? 'callback_query' : 'message',
    updateSubTypes: update.message ? Object.keys(update.message).filter((k) => !['message_id', 'entities'].includes(k)) : [],
    ...update
  })
  return ctx
}

const run = async (ctx) => {
  let reachedNext = false
  await stage.middleware()(ctx, async () => { reachedNext = true })
  return reachedNext
}

const sticker = { message: { message_id: 5, sticker: { file_unique_id: 'x' } }, updateType: 'message' }

async function main () {
  console.log('\nscene idle timeout\n')

  await test('expired /delete: says the mode ended, removes the keyboard, does not delete', async () => {
    const session = { __scenes: { current: 'deleteSticker', expires: now() - 1 } }
    const ctx = makeCtx(session, sticker)
    const reachedNext = await run(ctx)
    assert.strictEqual(reachedNext, false, 'message must not reach other handlers')
    assert.strictEqual(session.__scenes, undefined)
    assert.strictEqual(ctx.replies.length, 1)
    assert.ok(ctx.replies[0].text.startsWith('scenes.expired'))
    assert.ok(ctx.replies[0].text.includes('/delete'))
    assert.deepStrictEqual(ctx.replies[0].extra.reply_markup, { remove_keyboard: true })
  })

  await test('expired mode + a command: no notice, the command runs', async () => {
    const session = { __scenes: { current: 'photoClear', expires: now() - 1 } }
    const ctx = makeCtx(session, { message: { message_id: 6, text: '/packs', entities: [{ type: 'bot_command', offset: 0, length: 6 }] } })
    const reachedNext = await run(ctx)
    assert.strictEqual(reachedNext, true)
    assert.strictEqual(ctx.replies.length, 0)
  })

  await test('activity inside the mode pushes the deadline forward', async () => {
    const session = { __scenes: { current: 'deleteSticker', expires: now() + 10 } }
    const ctx = makeCtx(session, { message: { message_id: 7, text: 'hello' } })
    await run(ctx)
    assert.ok(session.__scenes.expires >= now() + 5 * 60 - 1, `expires ${session.__scenes.expires - now()}s from now`)
  })

  await test('scenes without an idle limit are left alone', async () => {
    const session = { __scenes: { current: 'newPack', expires: undefined } }
    const ctx = makeCtx(session, { message: { message_id: 8, text: 'My pack' } })
    await run(ctx).catch(() => {})
    assert.strictEqual(session.__scenes?.expires, undefined)
  })

  await test('scene:cancel leaves the scene and removes the keyboard', async () => {
    const session = { __scenes: { current: 'photoClear', expires: now() + 600 } }
    const ctx = makeCtx(session, { callbackQuery: { data: 'scene:cancel' }, updateType: 'callback_query' })
    await run(ctx)
    assert.strictEqual(session.__scenes, undefined)
    assert.ok(ctx.replies.some((r) => r.text === 'scenes.leave' && r.extra.reply_markup.remove_keyboard))
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
  console.log('scene idle test OK')
  process.exit(0)
}

main()
