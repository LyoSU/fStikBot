// Wizard steps (/new, rename, frame, pack delete) ask with inline buttons under
// the question, not a reply keyboard: an answered question loses its buttons,
// a stale button gets a toast, and leaving a wizard has no keyboard to clear.
// Drives the real stage with a fake context; no DB, no Telegram.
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
    console.log(`  FAIL  ${name}\n        ${err.stack}`)
  }
}

// Own data properties, so they shadow Context's getters (message, chat, ...).
const own = (target, props) => {
  for (const [key, value] of Object.entries(props)) {
    Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true })
  }
  return target
}

let nextMessageId = 100

const makeCtx = (session, update) => {
  const replies = []
  const api = []
  const toasts = []
  const ctx = own(Object.create(Context.prototype), {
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
      sendMessage: async (chatId, text, extra) => { api.push({ method: 'sendMessage', text, extra }); return { message_id: nextMessageId++ } },
      deleteMessage: async () => api.push({ method: 'deleteMessage' })
    },
    reply: async (text, extra) => { replies.push({ text, extra }); return { message_id: nextMessageId++ } },
    replyWithHTML: async (text, extra) => { replies.push({ text, extra }); return { message_id: nextMessageId++ } },
    answerCbQuery: async (text) => toasts.push(text),
    editMessageReplyMarkup: async (markup) => api.push({ method: 'editTapped', markup }),
    editMessageText: async (text, extra) => { api.push({ method: 'editMessageText', text, extra }); return true },
    updateType: update.callbackQuery ? 'callback_query' : 'message',
    updateSubTypes: update.message ? Object.keys(update.message).filter((k) => !['message_id', 'entities'].includes(k)) : [],
    ...update
  })
  return ctx
}

// The guard runs right behind the stage (bot/commands.js).
const run = async (ctx) => {
  let reachedNext = false
  await stage.middleware()(ctx, () => stage.guard(ctx, async () => { reachedNext = true }))
  return reachedNext
}

const tap = (data, messageId = 1) => ({ callbackQuery: { data, message: { message_id: messageId } } })
const buttonsOf = (reply) => (reply.extra.reply_markup.inline_keyboard || []).flat()
const editsOf = (ctx) => ctx.api.filter((c) => c.method === 'editMessageText')

async function main () {
  console.log('\nwizard inline buttons\n')

  const session = {}

  await test('/new asks the type with inline buttons: Stickers (primary), Emoji, Cancel', async () => {
    const ctx = makeCtx(session, { message: { message_id: 1, text: '/new' } })
    await stage.middleware()(ctx, () => ctx.scene.enter('newPack'))
    assert.strictEqual(ctx.replies.length, 1)
    const reply = ctx.replies[0]
    assert.ok(!Array.isArray(reply.extra.reply_markup.keyboard), 'no reply keyboard')
    const buttons = buttonsOf(reply)
    assert.deepStrictEqual(buttons.map((b) => b.callback_data), ['wiz:type:regular', 'wiz:type:custom_emoji', 'scene:cancel'])
    assert.strictEqual(buttons[0].style, 'primary')
    assert.ok(session.scene.askId, 'the question is remembered')
  })

  const typeQuestion = session.scene.askId

  await test('a type tapped: the type question turns into the title question, suggestions by index', async () => {
    const ctx = makeCtx(session, tap('wiz:type:regular', typeQuestion))
    await run(ctx)
    assert.strictEqual(session.__scenes.current, 'newPackTitle')
    assert.strictEqual(session.scene.newPack.packType, 'regular')
    assert.strictEqual(ctx.replies.length, 0, 'no new message')
    assert.strictEqual(editsOf(ctx).length, 1)
    assert.strictEqual(session.scene.askId, typeQuestion, 'the same message is the current question')
    const buttons = buttonsOf(editsOf(ctx)[0])
    assert.deepStrictEqual(buttons.map((b) => b.callback_data), ['wiz:title:0', 'wiz:link', 'scene:cancel'])
    assert.strictEqual(buttons[0].text, session.scene.newPack.suggestions[0])
    assert.ok(buttons.every((b) => Buffer.byteLength(b.callback_data) <= 64))
  })

  await test('a button of an earlier step: a toast, the wizard stays where it is', async () => {
    const ctx = makeCtx(session, tap('wiz:type:custom_emoji', typeQuestion))
    const reachedNext = await run(ctx)
    assert.strictEqual(reachedNext, false, 'does not fall through')
    assert.deepStrictEqual(ctx.toasts, ['scenes.stale'])
    assert.strictEqual(session.__scenes.current, 'newPackTitle')
    assert.strictEqual(session.scene.newPack.packType, 'regular')
    assert.strictEqual(ctx.replies.length, 0)
  })

  await test('an unexpected message at the title step: the title question again, as a new message', async () => {
    const ctx = makeCtx(session, { message: { message_id: 2, voice: { file_id: 'v' } } })
    await run(ctx)
    assert.strictEqual(ctx.replies[0].text, 'scenes.new_pack.pack_title')
    assert.deepStrictEqual(buttonsOf(ctx.replies[0]).map((b) => b.callback_data), ['wiz:title:0', 'wiz:link', 'scene:cancel'])
    assert.strictEqual(editsOf(ctx).length, 0)
    assert.notStrictEqual(session.scene.askId, typeQuestion, 'the new copy is the current question')
  })

  await test('inline Cancel leaves the wizard without a keyboard to clear', async () => {
    const asked = session.scene.askId
    const ctx = makeCtx(session, tap('scene:cancel', asked))
    await run(ctx)
    assert.strictEqual(session.__scenes, undefined)
    assert.ok(!ctx.api.some((c) => c.method === 'sendMessage'), 'no "⌨️" sent to clear a keyboard')
    assert.strictEqual(ctx.api.filter((c) => c.markup?.inline_keyboard?.length === 0).length, 1, 'the question loses its buttons once')
    assert.strictEqual(ctx.replies[0].text, 'scenes.leave')
  })

  await test('a wizard button after the wizard ended: a toast, nothing else', async () => {
    const ctx = makeCtx(session, tap('wiz:title:0', 5))
    const reachedNext = await run(ctx)
    assert.strictEqual(reachedNext, false)
    assert.deepStrictEqual(ctx.toasts, ['scenes.stale'])
    assert.ok(ctx.api.some((c) => c.method === 'editTapped'), 'its buttons go')
    assert.strictEqual(ctx.replies.length, 0)
  })

  await test('Cancel under a question of an ended wizard: a toast, no "where next file goes"', async () => {
    const ctx = makeCtx({}, tap('scene:cancel', 5))
    await run(ctx)
    assert.deepStrictEqual(ctx.toasts, ['scenes.stale'])
    assert.strictEqual(ctx.replies.length, 0)
  })

  await test('a typed title still works', async () => {
    const s = {
      __scenes: { current: 'newPackTitle' },
      scene: { newPack: { packType: 'regular' }, askId: 7 },
      userInfo: { id: 'u1', _id: 'u1' }
    }
    const ctx = makeCtx(s, { message: { message_id: 3, text: 'My cats' } })
    // Pack creation is refused at Telegram, so only the hand-over is checked.
    const calls = []
    ctx.telegram.callApi = async (method, args) => {
      calls.push({ method, args })
      if (method === 'uploadStickerFile') return { file_id: 'ph' }
      throw Object.assign(new Error('refused'), { description: 'Bad Request: refused' })
    }
    ctx.db.StickerSet.exists = async () => false
    await run(ctx)
    const create = calls.find((c) => c.method === 'createNewStickerSet')
    assert.ok(create, 'went on to create the pack')
    assert.strictEqual(create.args.title, 'My cats :: @TestBot')
    assert.ok(ctx.api.some((c) => c.method === 'editMessageReplyMarkup' && c.messageId === 7), 'the title question loses its buttons')
  })

  await test('a text during the type step gets the type question again, and that one works', async () => {
    const s = { __scenes: { current: 'newPack' }, scene: { newPack: {}, askId: 40 } }
    const ctx = makeCtx(s, { message: { message_id: 4, text: 'stickers' } })
    await run(ctx)
    assert.strictEqual(ctx.replies[0].text, 'scenes.new_pack.pack_type')
    assert.ok(buttonsOf(ctx.replies[0]).some((b) => b.callback_data === 'wiz:type:regular'))
    assert.ok(ctx.api.some((c) => c.method === 'editMessageReplyMarkup' && c.messageId === 40), 'the old copy loses its buttons')
    const asked = s.scene.askId
    assert.notStrictEqual(asked, 40)
    const tapNew = makeCtx(s, tap('wiz:type:regular', asked))
    await run(tapNew)
    assert.deepStrictEqual(tapNew.toasts.filter(Boolean), [])
    assert.strictEqual(s.__scenes.current, 'newPackTitle')
  })

  await test('two quick taps on a type: the step runs once', async () => {
    const s = { __scenes: { current: 'newPack' }, scene: { newPack: {}, askId: 41 } }
    const a = makeCtx(s, tap('wiz:type:regular', 41))
    const b = makeCtx(s, tap('wiz:type:regular', 41))
    await Promise.all([run(a), run(b)])
    const titleQuestions = [...a.replies, ...b.replies, ...editsOf(a), ...editsOf(b)].filter((r) => r.text === 'scenes.new_pack.pack_title')
    assert.strictEqual(titleQuestions.length, 1)
    assert.deepStrictEqual([...a.toasts, ...b.toasts].filter(Boolean), ['scenes.stale'])
  })

  await test('frame: a double tap writes once, and the card it became keeps its buttons', async () => {
    const pack = { _id: 'pf', name: 'p_by_TestBot', title: 'P', owner: 'u1', frameType: 'square' }
    const s = { userInfo: { _id: 'u1', id: 'u1', stickerSet: pack }, __scenes: { current: 'packFrame', state: {} }, scene: { askId: 70 } }
    let writes = 0
    const mk = () => {
      const c = makeCtx(s, tap('wiz:frame:rounded', 70))
      c.db = { StickerSet: { updateOne: async () => { writes++; return { acknowledged: true } } } }
      return c
    }
    const a = mk()
    const b = mk()
    await Promise.all([run(a), run(b)])
    assert.strictEqual(writes, 1)
    assert.deepStrictEqual(b.toasts, ['scenes.stale'])
    assert.ok(!b.api.some((c) => c.method === 'editTapped'), 'the answer keeps its buttons')
    // A late tap, after the wizard ended.
    const late = mk()
    await run(late)
    assert.strictEqual(writes, 1)
    assert.deepStrictEqual(late.toasts, ['scenes.stale'])
    assert.ok(!late.api.some((c) => c.method === 'editTapped'))
  })

  await test('a command during /frame leaves it without a keyboard to clear', async () => {
    const s = { __scenes: { current: 'packFrame', state: {} }, scene: { askId: 9 } }
    const ctx = makeCtx(s, { message: { message_id: 5, text: '/packs', entities: [{ type: 'bot_command', offset: 0, length: 6 }] } })
    const reachedNext = await run(ctx)
    assert.strictEqual(reachedNext, true, 'the command runs')
    assert.strictEqual(s.__scenes?.current, undefined)
    assert.ok(!ctx.api.some((c) => c.method === 'sendMessage'))
    assert.ok(ctx.api.some((c) => c.method === 'editMessageReplyMarkup' && c.messageId === 9), 'the frame question loses its buttons')
  })

  await test('a tool mode still clears its reply "Done" on a command', async () => {
    const s = { __scenes: { current: 'photoClear', expires: Math.floor(Date.now() / 1000) + 60 } }
    const ctx = makeCtx(s, { message: { message_id: 6, text: '/packs', entities: [{ type: 'bot_command', offset: 0, length: 6 }] } })
    await run(ctx)
    assert.ok(ctx.api.some((c) => c.method === 'sendMessage' && c.extra.reply_markup.remove_keyboard))
  })

  await test('pack delete asks with a red inline confirm and an inline Cancel', async () => {
    const s = { userInfo: { id: 'u1' } }
    const ctx = makeCtx(s, tap('delete_pack:p1'))
    ctx.db.StickerSet.findById = async () => ({ _id: 'p1', owner: 'u1', name: 'cats_by_TestBot', title: 'Cats :: @TestBot', packType: 'regular' })
    ctx.deleteMessage = async () => {}
    await stage.middleware()(ctx, () => {
      ctx.match = ['delete_pack:p1', 'p1']
      return ctx.scene.enter('packDelete')
    })
    assert.strictEqual(ctx.replies.length, 0, 'the card itself becomes the question')
    const edit = ctx.api.find((c) => c.method === 'editMessageText')
    assert.ok(edit.text.startsWith('scenes.delete_pack.enter'))
    const buttons = buttonsOf(edit)
    assert.deepStrictEqual(buttons.map((b) => b.callback_data), ['wiz:delete', 'scene:cancel'])
    assert.strictEqual(buttons[0].style, 'danger')
    assert.ok(!buttons[1].style, 'Cancel is never red')
    assert.strictEqual(s.scene.askId, 1, 'the card is the question now')
  })

  // A pack-delete wizard open for pack B, asked in message `askId`.
  const deleteWizard = (askId) => ({
    userInfo: { id: 'u1' },
    __scenes: { current: 'packDelete' },
    scene: { id: 'packDelete', data: { id: 'pB', name: 'dogs_by_TestBot', title: 'Dogs :: @TestBot' }, askId }
  })
  const withPackApi = (ctx) => {
    const calls = []
    const chain = (value) => ({ select: () => chain(value), lean: async () => value, sort: () => chain(value), then: (f, r) => Promise.resolve(value).then(f, r) })
    ctx.db = {
      StickerSet: { findById: () => chain(null), updateOne: async () => {}, deleteOne: async () => {} },
      Sticker: { find: () => chain([]), updateMany: async () => {} }
    }
    ctx.telegram.callApi = async (method, args) => {
      calls.push({ method, args })
      if (method === 'getStickerSet') return { stickers: [] }
      return true
    }
    return calls
  }

  await test('pack delete: the confirm under another (older) question is stale and deletes nothing', async () => {
    const s = deleteWizard(200)
    const ctx = makeCtx(s, tap('wiz:delete', 150))
    const calls = withPackApi(ctx)
    await run(ctx)
    assert.ok(!calls.some((c) => c.method === 'deleteStickerSet'), 'pack B must not be deleted')
    assert.deepStrictEqual(ctx.toasts, ['scenes.stale'])
    assert.strictEqual(s.__scenes.current, 'packDelete', 'the open wizard stays')
  })

  await test('pack delete: a double tap on the confirm deletes once', async () => {
    const s = deleteWizard(201)
    const a = makeCtx(s, tap('wiz:delete', 201))
    const b = makeCtx(s, tap('wiz:delete', 201))
    const callsA = withPackApi(a)
    const callsB = withPackApi(b)
    await Promise.all([run(a), run(b)])
    const deletes = [...callsA, ...callsB].filter((c) => c.method === 'deleteStickerSet')
    assert.strictEqual(deletes.length, 1)
    assert.strictEqual(deletes[0].args.name, 'dogs_by_TestBot')
    assert.deepStrictEqual([...a.toasts, ...b.toasts].filter(Boolean), ['scenes.stale'])
  })

  await test('Cancel under a message older than the open question is stale; under a newer one it works', async () => {
    const s = { userInfo: { id: 'u1' }, __scenes: { current: 'packRename' }, scene: { askId: 300, rename: { id: null } } }
    const old = makeCtx(s, tap('scene:cancel', 120))
    await run(old)
    assert.deepStrictEqual(old.toasts, ['scenes.stale'])
    assert.strictEqual(s.__scenes.current, 'packRename', 'the newer wizard stays')
    const fresh = makeCtx(s, tap('scene:cancel', 301))
    await run(fresh)
    assert.ok(!s.__scenes?.current, 'Cancel under "unexpected" after the question still leaves')
  })

  // A mode opened from a pack card asks in the card and turns back into it.
  const card = { _id: 'pr', id: 'pr', owner: 'u1', name: 'cats_by_TestBot', title: 'Cats :: @TestBot', packType: 'regular', save: async () => {} }
  const renameFromCard = async (s, cardMessage) => {
    const ctx = makeCtx(s, tap('rename_pack:pr', cardMessage))
    ctx.db.StickerSet.findById = async () => card
    await stage.middleware()(ctx, () => {
      ctx.match = ['rename_pack:pr', 'rename_pack', 'pr']
      return ctx.scene.enter('packRename')
    })
    return ctx
  }

  await test('rename from a card: the card becomes the question, with no link preview', async () => {
    const s = { userInfo: { _id: 'u1', id: 'u1' } }
    const ctx = await renameFromCard(s, 60)
    assert.strictEqual(ctx.replies.length, 0, 'no second card-like message')
    const edit = ctx.api.find((c) => c.method === 'editMessageText')
    assert.ok(edit.text.startsWith('scenes.rename.enter_name'))
    assert.strictEqual(edit.extra.disable_web_page_preview, true)
    // An unboosted pack: the limit, where the " :: @bot" tail comes from, and Boost next to Cancel.
    assert.ok(edit.text.includes('scenes.rename.max'))
    assert.ok(edit.text.includes('scenes.rename.suffix'))
    assert.deepStrictEqual(buttonsOf(edit).map((b) => b.callback_data), ['boost:pr', 'scene:cancel'])
    assert.strictEqual(s.scene.askId, 60)
  })

  await test('rename saved: the question turns back into the card, nothing new below', async () => {
    const s = { userInfo: { _id: 'u1', id: 'u1' } }
    await renameFromCard(s, 62)
    const ctx = makeCtx(s, { message: { message_id: 63, text: 'Dogs' } })
    ctx.db.StickerSet.findById = async () => card
    ctx.telegram.callApi = async () => true
    ctx.telegram.editMessageText = async (chatId, messageId, inlineId, text) => { ctx.api.push({ method: 'editCard', messageId, text }); return true }
    await run(ctx)
    const edit = ctx.api.find((c) => c.method === 'editCard')
    assert.strictEqual(edit.messageId, 62)
    assert.ok(edit.text.startsWith('scenes.rename.success'))
    assert.strictEqual(ctx.replies.length, 0)
    assert.ok(!s.__scenes?.current, 'the mode ended')
  })

  await test('Cancel under the card-question: the card comes back in place', async () => {
    const s = { userInfo: { _id: 'u1', id: 'u1' } }
    await renameFromCard(s, 64)
    const ctx = makeCtx(s, tap('scene:cancel', 64))
    ctx.db.StickerSet.findById = async () => card
    await run(ctx)
    assert.strictEqual(ctx.replies.length, 0, 'no second card')
    const edit = ctx.api.find((c) => c.method === 'editMessageText')
    assert.ok(edit && edit.text.startsWith('callback.pack.set_pack'))
    assert.ok(!ctx.api.some((c) => c.method === 'editMessageReplyMarkup' && c.messageId === 64), 'its buttons are replaced, not stripped first')
    assert.ok(!s.__scenes?.current)
  })

  await test('pack delete on a pack that is gone: a toast, and the mode is not left on', async () => {
    const s = { userInfo: { id: 'u1' } }
    const ctx = makeCtx(s, tap('delete_pack:px', 65))
    await stage.middleware()(ctx, () => {
      ctx.match = ['delete_pack:px', 'px']
      return ctx.scene.enter('packDelete')
    })
    assert.deepStrictEqual(ctx.toasts, ['callback.pack.answerCbQuer.not_found'])
    assert.ok(!s.__scenes?.current, 'the next message is not "unexpected"')
  })

  await test('a typed "yes" in pack delete gets the question with its confirm button again', async () => {
    const s = deleteWizard(210)
    s.scene.data.packType = 'regular'
    const ctx = makeCtx(s, { message: { message_id: 211, text: 'yes' } })
    await run(ctx)
    assert.ok(ctx.replies[0].text.startsWith('scenes.delete_pack.enter'))
    assert.deepStrictEqual(buttonsOf(ctx.replies[0]).map((b) => b.callback_data), ['wiz:delete', 'scene:cancel'])
    assert.notStrictEqual(s.scene.askId, 210)
  })

  await test('frame from a card: asked in the card, one shape to a row', async () => {
    const pack = { _id: 'pf', owner: 'u1', name: 'p_by_TestBot', title: 'P', frameType: 'lite' }
    const s = { userInfo: { _id: 'u1', id: 'u1' } }
    const ctx = makeCtx(s, tap('set_frame:pf', 66))
    ctx.db.StickerSet.findById = async () => pack
    await stage.middleware()(ctx, () => ctx.scene.enter('packFrame', { packId: 'pf' }))
    assert.strictEqual(ctx.replies.length, 0)
    const edit = ctx.api.find((c) => c.method === 'editMessageText')
    const rows = edit.extra.reply_markup.inline_keyboard
    assert.ok(rows.every((row) => row.length === 1))
    assert.deepStrictEqual(rows.flat().map((b) => b.callback_data),
      ['wiz:frame:lite', 'wiz:frame:medium', 'wiz:frame:rounded', 'wiz:frame:square', 'wiz:frame:circle', 'scene:cancel'])
    assert.ok(rows[0][0].text.startsWith('✓ '))
    assert.strictEqual(s.scene.askId, 66)
  })

  await test('/frame with no pack selected: the way to the packs, as a button', async () => {
    const s = { userInfo: { _id: 'u1', id: 'u1', stickerSet: null } }
    const ctx = makeCtx(s, { message: { message_id: 67, text: '/frame' } })
    await stage.middleware()(ctx, () => ctx.scene.enter('packFrame'))
    assert.strictEqual(ctx.replies[0].text, 'cmd.emoji.no_pack_selected')
    assert.deepStrictEqual(buttonsOf(ctx.replies[0]).map((b) => b.callback_data), ['packs:null'])
    assert.ok(!s.__scenes?.current)
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
  console.log('wizard inline test OK')
  process.exit(0)
}

main()
