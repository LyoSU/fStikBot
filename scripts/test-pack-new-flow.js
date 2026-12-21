// The /new and copy wizard as one message: a tap on a step's button turns that
// question into the next one, a typed answer gets a new one; the paid type
// change is never a dead end; the messages that end it carry the pack's
// buttons. Drives the real stage with a fake context; no DB, no Telegram.
const assert = require('assert')
const Context = require('telegraf/context')
process.env.BOT_TOKEN = process.env.BOT_TOKEN || '1:test'
process.env.COPY_PACE_MS = '1'
const metrics = require('../utils/metrics')
const stage = require('../scenes')
const { stepLines } = require('../utils/wizard-steps')

let passed = 0
let failed = 0
const test = async (name, fn) => {
  try {
    await fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (err) {
    failed++
    console.log(`  FAIL  ${name}\n        ${err.stack}`)
  }
}

const own = (target, props) => {
  for (const [key, value] of Object.entries(props)) {
    Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true })
  }
  return target
}

let nextMessageId = 500

const makeCtx = (session, update) => {
  const replies = []
  const api = []
  const toasts = []
  return own(Object.create(Context.prototype), {
    update: {},
    message: undefined,
    callbackQuery: undefined,
    session,
    chat: { id: 1, type: 'private' },
    from: { id: 1, first_name: 'Lina' },
    config: { charTitleMax: 64 },
    options: { username: 'TestBot' },
    db: { StickerSet: { find: async () => [], findById: async () => null } },
    i18n: { t: (key, vars) => `${key}${vars ? JSON.stringify(vars) : ''}` },
    replies,
    api,
    toasts,
    telegram: {
      editMessageReplyMarkup: async (chatId, messageId, inlineId, markup) => api.push({ method: 'editMessageReplyMarkup', messageId, markup }),
      editMessageText: async () => true,
      deleteMessage: async () => true
    },
    reply: async (text, extra) => { replies.push({ text, extra }); return { message_id: nextMessageId++, chat: { id: 1 } } },
    replyWithHTML: async (text, extra) => { replies.push({ text, extra }); return { message_id: nextMessageId++, chat: { id: 1 } } },
    answerCbQuery: async (text) => toasts.push(text),
    editMessageReplyMarkup: async (markup) => api.push({ method: 'editTapped', markup }),
    editMessageText: async (text, extra) => { api.push({ method: 'editMessageText', text, extra }); return true },
    updateType: update.callbackQuery ? 'callback_query' : 'message',
    updateSubTypes: update.message ? Object.keys(update.message).filter((k) => !['message_id', 'entities'].includes(k)) : [],
    ...update
  })
}

const run = async (ctx) => {
  let reachedNext = false
  await stage.middleware()(ctx, () => stage.guard(ctx, async () => { reachedNext = true }))
  return reachedNext
}

const tap = (data, messageId) => ({ callbackQuery: { data, message: { message_id: messageId } } })
const buttonsOf = (m) => (m.extra.reply_markup.inline_keyboard || []).flat()
const dataOf = (m) => buttonsOf(m).map((b) => b.callback_data || b.url || `switch:${b.switch_inline_query}`)
const editsOf = (ctx) => ctx.api.filter((c) => c.method === 'editMessageText')
const keyOf = (text) => text.split('{')[0]

const copyPack = (stickers) => ({
  name: 'src_by_Other',
  title: 'Cats',
  sticker_type: 'regular',
  stickers: stickers || [{ file_id: 'A', set_name: 'src_by_Other', type: 'regular', emoji: '😀' }]
})

async function main () {
  console.log('\npack-new flow\n')

  await test('own link: the title question turns into the address one, with Back; Back returns in place', async () => {
    const s = { __scenes: { current: 'newPackTitle' }, scene: { newPack: { packType: 'regular' }, askId: 10 } }
    const link = makeCtx(s, tap('wiz:link', 10))
    await run(link)
    assert.strictEqual(s.__scenes.current, 'newPackName')
    assert.strictEqual(link.replies.length, 0, 'no new message')
    const [edit] = editsOf(link)
    assert.ok(edit.text.includes('scenes.new_pack.pack_name_first'))
    assert.deepStrictEqual(dataOf(edit), ['wiz:back', 'scene:cancel'])
    assert.strictEqual(edit.extra.reply_to_message_id, undefined)
    assert.strictEqual(s.scene.askId, 10)

    const back = makeCtx(s, tap('wiz:back', 10))
    await run(back)
    assert.strictEqual(s.__scenes.current, 'newPackTitle')
    assert.strictEqual(back.replies.length, 0)
    assert.strictEqual(keyOf(editsOf(back)[0].text), 'scenes.new_pack.pack_title')
    assert.ok(dataOf(editsOf(back)[0]).includes('wiz:link'))
  })

  await test('own link typed: the title is asked as a new message, without the link button', async () => {
    const s = { __scenes: { current: 'newPackTitle' }, scene: { newPack: { packType: 'regular' }, askId: 20 } }
    await run(makeCtx(s, tap('wiz:link', 20)))
    const typed = makeCtx(s, { message: { message_id: 21, text: 'mycats' } })
    await run(typed)
    assert.strictEqual(s.__scenes.current, 'newPackTitle')
    assert.strictEqual(editsOf(typed).length, 0, 'a typed answer is not edited')
    assert.strictEqual(typed.replies.length, 1)
    assert.strictEqual(keyOf(typed.replies[0].text), 'scenes.new_pack.pack_title')
    assert.ok(!dataOf(typed.replies[0]).includes('wiz:link'))
    assert.ok(typed.api.some((c) => c.method === 'editMessageReplyMarkup' && c.messageId === 20), 'the address question loses its buttons')
  })

  await test('a sticker at the address step gets the address question again', async () => {
    const s = { __scenes: { current: 'newPackName' }, scene: { newPack: { packType: 'regular' }, askId: 25 } }
    const ctx = makeCtx(s, { message: { message_id: 26, sticker: { file_id: 'x' } } })
    ctx.session.scene.copyPack = copyPack() // a copy holds no files
    await run(ctx)
    assert.ok(ctx.replies[0].text.startsWith('scenes.new_pack.pack_name'))
    assert.deepStrictEqual(dataOf(ctx.replies[0]), ['wiz:back', 'scene:cancel'])
  })

  await test('copy at 0 credits: the type tap turns into the price with Buy, Change type and Cancel', async () => {
    const s = {
      userInfo: { balance: 0 },
      __scenes: { current: 'newPack' },
      scene: { newPack: {}, copyPack: { ...copyPack(), sticker_type: 'custom_emoji' }, askId: 30 }
    }
    const ctx = makeCtx(s, tap('wiz:type:regular', 30))
    await run(ctx)
    assert.strictEqual(s.__scenes.current, 'newPackCopyPay')
    assert.strictEqual(ctx.replies.length, 0)
    const [edit] = editsOf(ctx)
    assert.strictEqual(keyOf(edit.text), 'scenes.copy.pay')
    assert.deepStrictEqual(dataOf(edit), ['donate:topup', 'wiz:retype', 'scene:cancel'])
    assert.strictEqual(s.scene.askId, 30)

    const sticker = makeCtx(s, { message: { message_id: 31, sticker: { file_id: 'x' } } })
    await run(sticker)
    assert.strictEqual(keyOf(sticker.replies[0].text), 'scenes.copy.pay', 'the price again, not "unexpected"')
    const asked = s.scene.askId

    const retype = makeCtx(s, tap('wiz:retype', asked))
    await run(retype)
    assert.strictEqual(s.__scenes.current, 'newPack')
    assert.strictEqual(keyOf(editsOf(retype)[0].text), 'scenes.new_pack.pack_type')
    assert.ok(s.scene.copyPack, 'the copy is kept')
  })

  await test('copy with credits: Confirm, Change type, Cancel', async () => {
    const s = {
      userInfo: { balance: 3 },
      __scenes: { current: 'newPack' },
      scene: { newPack: {}, copyPack: copyPack(), askId: 35 }
    }
    const ctx = makeCtx(s, tap('wiz:type:custom_emoji', 35))
    await run(ctx)
    assert.deepStrictEqual(dataOf(editsOf(ctx)[0]), ['wiz:pay', 'wiz:retype', 'scene:cancel'])
    const pay = makeCtx(s, tap('wiz:pay', 35))
    await run(pay)
    assert.strictEqual(s.__scenes.current, 'newPackTitle')
    assert.strictEqual(keyOf(editsOf(pay)[0].text), 'scenes.copy.title')
  })

  await test('copy title step: a sticker gets the copy title question again', async () => {
    const s = { __scenes: { current: 'newPackTitle' }, scene: { newPack: { packType: 'regular' }, copyPack: copyPack(), askId: 40 } }
    const ctx = makeCtx(s, { message: { message_id: 41, sticker: { file_id: 'x' } } })
    ctx.db.StickerSet.exists = async () => false
    await run(ctx)
    assert.strictEqual(keyOf(ctx.replies[0].text), 'scenes.copy.title')
    assert.ok(dataOf(ctx.replies[0]).includes('wiz:retype'))
  })

  await test('a second inline pack: "already have one" with Send to a chat and Manage', async () => {
    const existing = { id: 'in1', name: 'inline_1', title: 'Mine', inline: true }
    const s = { userInfo: { id: 'u1', _id: 'u1' }, __scenes: { current: 'newPackTitle' }, scene: { newPack: { inline: true }, askId: 50 } }
    const ctx = makeCtx(s, { message: { message_id: 51, text: 'Inline' } })
    ctx.db.StickerSet.findOne = async () => existing
    await run(ctx)
    const reply = ctx.replies.find((r) => keyOf(r.text) === 'scenes.new_pack.error.inline_exists')
    assert.ok(reply)
    assert.deepStrictEqual(dataOf(reply), ['switch:', 'pack_menu:in1'])
  })

  await test('copy done (one sticker failed): the report has Open pack and Manage', async () => {
    const stickers = [
      { file_id: 'A', set_name: 'src_by_Other', type: 'regular', emoji: '😀' },
      { file_id: 'B', type: 'regular', emoji: '😀' } // no set: re-uploaded, and that fails here
    ]
    const s = { userInfo: { id: 'u1', _id: 'u1' }, __scenes: { current: 'newPackTitle' }, scene: { newPack: { packType: 'regular' }, copyPack: copyPack(stickers), askId: 60 } }
    const ctx = makeCtx(s, { message: { message_id: 61, text: 'Copy' } })
    ctx.telegram.getFileLink = async () => { throw new Error('gone') }
    ctx.telegram.callApi = async () => true
    ctx.db.StickerSet.exists = async () => false
    ctx.db.StickerSet.newSet = async (data) => ({ id: 'new1', _id: 'new1', ...data })
    ctx.db.User = { updateOne: async () => {} }
    await run(ctx)
    const done = ctx.replies.find((r) => keyOf(r.text) === 'scenes.copy.done_partial')
    assert.ok(done, 'the report is sent')
    const [open, manage] = dataOf(done)
    assert.ok(open.startsWith('https://'), 'opens the pack')
    assert.strictEqual(manage, 'pack_menu:new1')
  })

  await test('a copy that went in whole says so, and promises no second message', async () => {
    const stickers = [{ file_id: 'A', set_name: 'src_by_Other', type: 'regular', emoji: '😀' }]
    const s = { userInfo: { id: 'u1', _id: 'u1' }, __scenes: { current: 'newPackTitle' }, scene: { newPack: { packType: 'regular' }, copyPack: copyPack(stickers), askId: 65 } }
    const ctx = makeCtx(s, { message: { message_id: 66, text: 'Copy' } })
    ctx.telegram.callApi = async () => true
    ctx.db.StickerSet.exists = async () => false
    ctx.db.StickerSet.newSet = async (data) => ({ id: 'new1', _id: 'new1', ...data })
    ctx.db.User = { updateOne: async () => {} }
    await run(ctx)
    assert.deepStrictEqual(ctx.replies.map((r) => keyOf(r.text)).filter((k) => k.startsWith('scenes.copy.')), ['scenes.copy.done'])
  })

  await test('credits gone by the time of the charge: the buy button comes with the error', async () => {
    const s = {
      userInfo: { id: 'u1', _id: 'u1', balance: 1 },
      __scenes: { current: 'newPackTitle' },
      scene: { newPack: { packType: 'custom_emoji' }, copyPack: copyPack(), askId: 70 }
    }
    const ctx = makeCtx(s, { message: { message_id: 71, text: 'Copy' } })
    ctx.db.User = { findOneAndUpdate: async () => null }
    await run(ctx)
    const reply = ctx.replies.find((r) => keyOf(r.text) === 'scenes.boost.error.not_enough_credits')
    assert.ok(reply)
    assert.deepStrictEqual(dataOf(reply), ['donate:topup'])
  })

  // Every wizard step counted while `fn` runs, in order.
  const countedIn = async (fn) => {
    const { track } = metrics
    const names = []
    metrics.track = (name) => { if (/_step_/.test(name)) names.push(name) }
    try { await fn() } finally { metrics.track = track }
    return names
  }
  const enter = (ctx, state) => stage.middleware()(ctx, () => ctx.scene.enter('newPack', state))
  const canCreate = (ctx, callApi) => {
    ctx.telegram.callApi = callApi
    ctx.telegram.getStickerSet = async () => ({ stickers: [{ file_unique_id: 'ph' }] })
    ctx.db.StickerSet.exists = async () => false
    ctx.db.StickerSet.newSet = async (data) => ({ id: 'new1', _id: 'new1', ...data })
    ctx.db.User = { updateOne: async () => {} }
    return ctx
  }
  const newSession = () => ({ userInfo: { id: 'u1', _id: 'u1' } })

  await test('steps: a whole /new, each step once, going back not counted again', async () => {
    const s = newSession()
    const names = await countedIn(async () => {
      await enter(makeCtx(s, { message: { message_id: 80, text: '/new' } }))
      await run(makeCtx(s, tap('wiz:type:regular', s.scene.askId)))
      await run(makeCtx(s, tap('wiz:link', s.scene.askId)))
      await run(makeCtx(s, tap('wiz:back', s.scene.askId)))
      await run(canCreate(makeCtx(s, { message: { message_id: 81, text: 'Cats' } }), async () => ({ file_id: 'ph' })))
    })
    assert.deepStrictEqual(names, ['started', 'type_asked', 'type_chosen', 'title_asked', 'link_asked', 'title_chosen', 'created'].map((n) => `new_step_${n}`))
  })

  await test('steps: a refused address and a failed creation are told apart', async () => {
    const failing = (description) => async (method) => {
      if (method === 'createNewStickerSet') throw Object.assign(new Error(description), { description })
      return { file_id: 'ph' }
    }
    const attempt = (description) => countedIn(async () => {
      const s = newSession()
      await enter(makeCtx(s, tap('new_pack:regular', 1)), { newPack: { packType: 'regular' } })
      await run(canCreate(makeCtx(s, { message: { message_id: 85, text: 'Cats' } }), failing(description)))
    })
    assert.strictEqual((await attempt('Bad Request: sticker set name is already occupied')).pop(), 'new_step_name_refused')
    assert.strictEqual((await attempt('Bad Request: USER_IS_BLOCKED')).pop(), 'new_step_failed')
  })

  await test('steps: Cancel and a command say where the wizard was left', async () => {
    const leave = (update) => countedIn(async () => {
      const s = newSession()
      await enter(makeCtx(s, { message: { message_id: 90, text: '/new' } }))
      await run(makeCtx(s, update(s)))
    })
    const command = { message: { message_id: 91, text: '/packs', entities: [{ type: 'bot_command', offset: 0, length: 6 }] } }
    assert.strictEqual((await leave((s) => tap('scene:cancel', s.scene.askId))).pop(), 'new_step_cancel_type')
    assert.strictEqual((await leave(() => command)).pop(), 'new_step_left_type')
  })

  await test('steps: a copy has its own; a retype keeps the run; inline and one-tap packs are not counted', async () => {
    const s = newSession()
    const names = await countedIn(async () => {
      const ctx = makeCtx(s, { message: { message_id: 95, text: 'link' } })
      ctx.db.StickerSet.exists = async () => false
      await enter(ctx, { copyPack: copyPack() })
      await run(makeCtx(s, tap('wiz:retype', s.scene.askId)))
      await run(makeCtx(s, tap('wiz:type:custom_emoji', s.scene.askId)))
    })
    assert.deepStrictEqual(names, ['started', 'title_asked', 'type_asked', 'type_chosen', 'pay_asked'].map((n) => `copy_step_${n}`))

    assert.deepStrictEqual(await countedIn(() => enter(makeCtx(newSession(), tap('new_pack:inline', 1)), { newPack: { inline: true, packType: 'regular' } })), [])
    assert.deepStrictEqual(await countedIn(async () => {
      const quick = { ...newSession(), scene: { newPack: { packType: 'regular', title: 'Lina', quick: true } } }
      const ctx = canCreate(makeCtx(quick, { message: { message_id: 96, text: 'x' } }), async () => ({ file_id: 'ph' }))
      await stage.middleware()(ctx, () => ctx.scene.enter('newPackConfirm'))
    }), [])
  })

  await test('steps report: shares of those who started, nothing before the first run', async () => {
    assert.deepStrictEqual(stepLines('new', {}, {}), [])
    const lines = stepLines('new', { new_step_started: 200, new_step_created: 150, new_step_cancel_title: 10 }, { new_step_created: 5 })
    assert.deepStrictEqual(lines, [
      'started: <b>100%</b> — 200 <i>(today 0)</i>', 'pack created: <b>75%</b> — 150 <i>(today 5)</i>', '',
      'cancelled at title: <b>5%</b> — 10 <i>(today 0)</i>'
    ])
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
  console.log('pack-new flow test OK')
  process.exit(0)
}

main()
