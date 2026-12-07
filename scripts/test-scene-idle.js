// Tool modes (/delete, /clear, ...) switch off after a stretch with no
// activity, say so, and don't act on the message that arrived late.
// Drives the real stage with a fake context.
const assert = require('assert')
const Context = require('telegraf/context')
// Scene modules build a Telegram client at load; it is never called here.
process.env.BOT_TOKEN = process.env.BOT_TOKEN || '1:test'
const stage = require('../scenes')
const { sceneMarker } = require('../bot/session-store')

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
  const sent = []
  const toasts = []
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
    sent,
    toasts,
    options: { username: 'bot' },
    // clearKeyboard: a message that removes the keyboard, deleted at once.
    telegram: {
      sendMessage: async (chatId, text, extra) => { sent.push({ text, extra }); return { message_id: 900 } },
      deleteMessage: async () => {}
    },
    reply: async (text, extra) => replies.push({ text, extra }),
    replyWithHTML: async (text, extra) => replies.push({ text, extra }),
    answerCbQuery: async (text) => toasts.push(text),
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

const sticker = { message: { message_id: 5, sticker: { file_unique_id: 'x', set_name: 'cats_by_bot' } }, updateType: 'message' }
const keyboardCleared = (ctx) => ctx.sent.some((m) => m.extra?.reply_markup?.remove_keyboard)
const buttonData = (reply) => reply.extra.reply_markup.inline_keyboard.flat().map((b) => b.callback_data)

async function main () {
  console.log('\nscene idle timeout\n')

  await test('expired /delete + a sticker: offers to delete it, does not delete', async () => {
    const session = { __scenes: { current: 'deleteSticker', expires: now() - 1 } }
    const ctx = makeCtx(session, sticker)
    const reachedNext = await run(ctx)
    assert.strictEqual(reachedNext, false, 'message must not reach other handlers')
    assert.strictEqual(session.__scenes, undefined)
    assert.strictEqual(ctx.replies.length, 1)
    assert.strictEqual(ctx.replies[0].text, 'scenes.offer_delete')
    assert.deepStrictEqual(buttonData(ctx.replies[0]), ['delete_offer:x'])
    assert.strictEqual(ctx.replies[0].extra.reply_to_message_id, 5)
    assert.ok(keyboardCleared(ctx), 'the old keyboard goes silently')
  })

  await test('expired /delete + a sticker of another bot: just says the mode ended', async () => {
    const session = { __scenes: { current: 'deleteSticker', expires: now() - 1 } }
    const ctx = makeCtx(session, { message: { message_id: 5, sticker: { file_unique_id: 'y', set_name: 'cats' } } })
    assert.strictEqual(await run(ctx), false)
    assert.ok(ctx.replies[0].text.startsWith('scenes.expired'))
    assert.ok(ctx.replies[0].text.includes('/delete'))
    assert.deepStrictEqual(buttonData(ctx.replies[0]), ['scene:enter:deleteSticker'], 'one tap back into the mode')
    assert.ok(keyboardCleared(ctx), 'its "Done" goes silently')
  })

  await test('expired /clear + a photo: offers background removal from the replied photo', async () => {
    const session = { __scenes: { current: 'photoClear', expires: now() - 1 } }
    const ctx = makeCtx(session, { message: { message_id: 12, photo: [{ file_id: 'p', file_unique_id: 'pu' }] } })
    assert.strictEqual(await run(ctx), false, 'the photo must not go into a pack')
    assert.strictEqual(ctx.replies[0].text, 'scenes.offer_clear')
    assert.deepStrictEqual(buttonData(ctx.replies[0]), ['clear_offer'])
    assert.strictEqual(ctx.replies[0].extra.reply_to_message_id, 12)
    assert.ok(keyboardCleared(ctx))
  })

  await test('expired /round + a video: offers a circle', async () => {
    const session = { __scenes: { current: 'videoRound', expires: now() - 1 } }
    const ctx = makeCtx(session, { message: { message_id: 13, video: { file_id: 'v' } } })
    assert.strictEqual(await run(ctx), false)
    assert.strictEqual(ctx.replies[0].text, 'scenes.offer_round')
    assert.deepStrictEqual(buttonData(ctx.replies[0]), ['round_make'])
  })

  await test('expired /about + a sticker: answers with the card and stays on', async () => {
    const session = { __scenes: { current: 'packAbout', expires: now() - 1 } }
    // No set: the shortest card, no database involved.
    const ctx = makeCtx(session, { message: { message_id: 14, sticker: { file_unique_id: 'z', file_id: 'z' } } })
    assert.strictEqual(await run(ctx), false)
    assert.strictEqual(ctx.replies.length, 1)
    assert.strictEqual(ctx.replies[0].text, 'scenes.packAbout.no_pack')
    assert.strictEqual(session.__scenes.current, 'packAbout', 'the next sticker is read, not copied into the pack')
    assert.ok(session.__scenes.expires > now())
    assert.ok(!keyboardCleared(ctx))
  })

  await test('expired /about + a text it can\'t answer: says the mode ended', async () => {
    const session = { __scenes: { current: 'packAbout', expires: now() - 1 } }
    const ctx = makeCtx(session, { message: { message_id: 24, text: 'hi' } })
    assert.strictEqual(await run(ctx), false)
    assert.ok(ctx.replies[0].text.startsWith('scenes.expired'))
    assert.strictEqual(session.__scenes, undefined)
  })

  await test('expired /mosaic + a photo: says the mode ended', async () => {
    const session = { __scenes: { current: 'mosaic', expires: now() - 1 } }
    const ctx = makeCtx(session, { message: { message_id: 15, photo: [{ file_id: 'p' }] } })
    assert.strictEqual(await run(ctx), false)
    assert.ok(ctx.replies[0].text.includes('/mosaic'))
    assert.deepStrictEqual(buttonData(ctx.replies[0]), ['scene:enter:mosaic'])
    assert.ok(keyboardCleared(ctx))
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

  await test('an old inline Cancel does not close a tool mode (it leaves by its "Done")', async () => {
    const session = { __scenes: { current: 'photoClear', expires: now() + 600 } }
    const ctx = makeCtx(session, { callbackQuery: { data: 'scene:cancel', message: { message_id: 3 } }, updateType: 'callback_query' })
    await run(ctx)
    assert.strictEqual(session.__scenes.current, 'photoClear')
    assert.deepStrictEqual(ctx.toasts, ['scenes.stale'])
    assert.strictEqual(ctx.replies.length, 0)
  })

  const album = (id, groupId) => ({ message: { message_id: id, media_group_id: groupId, photo: [{ file_id: `p${id}`, file_unique_id: `pu${id}` }] } })

  await test('expired /clear + an album: one offer, no item goes on to the pack', async () => {
    const session = { __scenes: { current: 'photoClear', expires: now() - 1 } }
    const first = makeCtx(session, album(30, 'g1'))
    assert.strictEqual(await run(first), false)
    assert.strictEqual(first.replies[0].text, 'scenes.offer_clear')
    for (const id of [31, 32]) {
      const ctx = makeCtx(session, album(id, 'g1'))
      assert.strictEqual(await run(ctx), false, `item ${id} must not reach the sticker handler`)
      assert.strictEqual(ctx.replies.length, 0, 'no reply per item')
    }
    // Another album later is a new message.
    const other = makeCtx(session, album(40, 'g2'))
    assert.strictEqual(await run(other), true)
  })

  // The guard runs right behind the stage (bot/commands.js).
  const runWithGuard = async (ctx) => {
    let reachedNext = false
    await stage.middleware()(ctx, () => stage.guard(ctx, async () => { reachedNext = true }))
    return reachedNext
  }

  await test('unexpected text in /delete repeats the mode\'s question with "Done"', async () => {
    const session = { __scenes: { current: 'deleteSticker', expires: now() + 60 } }
    const ctx = makeCtx(session, { message: { message_id: 9, text: 'hello' } })
    const reachedNext = await runWithGuard(ctx)
    assert.strictEqual(reachedNext, false, 'the text must not reach other handlers')
    assert.strictEqual(ctx.replies.length, 1)
    assert.strictEqual(ctx.replies[0].text, 'scenes.delete.prompt')
    assert.deepStrictEqual(ctx.replies[0].extra.reply_markup.keyboard.flat().map((b) => b.text), ['scenes.btn.done'])
  })

  await test('a photo during /round is not passed on: the guard asks for a video', async () => {
    const session = { __scenes: { current: 'videoRound', expires: now() + 60 } }
    const ctx = makeCtx(session, { message: { message_id: 10, photo: [{ file_id: 'p' }] } })
    const reachedNext = await runWithGuard(ctx)
    assert.strictEqual(reachedNext, false)
    assert.strictEqual(ctx.replies[0].text, 'scenes.videoRound.not_video')
  })

  await test('"Done" leaves a tool mode with where the next file goes, no "Cancelled"', async () => {
    const session = {
      __scenes: { current: 'deleteSticker', expires: now() + 60 },
      userInfo: { stickerSet: { name: 'cats_by_bot', title: 'Cats :: @bot', packType: 'regular' } }
    }
    const ctx = makeCtx(session, { message: { message_id: 11, text: 'scenes.btn.done' } })
    await runWithGuard(ctx)
    assert.strictEqual(session.__scenes, undefined)
    assert.strictEqual(ctx.replies.length, 1)
    assert.ok(ctx.replies[0].text.startsWith('cmd.start.hint'))
    assert.ok(ctx.replies[0].text.includes('"title":"Cats"'))
    assert.deepStrictEqual(ctx.replies[0].extra.reply_markup, { remove_keyboard: true })
  })

  // A restart: a fresh session, the marker says which mode was on.
  const withMarker = async (marker, fn) => {
    const load = sceneMarker.load
    sceneMarker.load = async (key, session) => {
      if (session.__sceneMark !== undefined) return null
      session.__sceneMark = marker
      return marker
    }
    try { await fn() } finally { sceneMarker.load = load }
  }

  await test('restart in /delete: the mode goes on', async () => {
    await withMarker({ current: 'deleteSticker', expires: now() + 120 }, async () => {
      const session = {}
      const ctx = makeCtx(session, { message: { message_id: 16, text: 'hello' } })
      assert.strictEqual(await runWithGuard(ctx), false)
      assert.strictEqual(session.__scenes.current, 'deleteSticker')
      assert.strictEqual(ctx.replies[0].text, 'scenes.delete.prompt')
    })
  })

  await test('restart in /new: says the step was reset, does not act on the text', async () => {
    await withMarker({ current: 'newPackTitle', expires: now() + 3000 }, async () => {
      const session = {}
      const ctx = makeCtx(session, { message: { message_id: 17, text: 'My pack' } })
      assert.strictEqual(await runWithGuard(ctx), false, 'the title must not reach other handlers')
      assert.ok(!session.__scenes?.current)
      assert.strictEqual(ctx.replies.length, 1)
      assert.ok(ctx.replies[0].text.startsWith('scenes.reset'))
      assert.ok(ctx.replies[0].text.includes('/new'))
      assert.deepStrictEqual(buttonData(ctx.replies[0]), ['scene:enter:newPack'])
      assert.ok(!keyboardCleared(ctx), 'a wizard had no reply keyboard to clear')
    })
  })

  await test('restart in a pack wizard + a command: the command runs', async () => {
    await withMarker({ current: 'packRename', expires: now() + 3000 }, async () => {
      const ctx = makeCtx({}, { message: { message_id: 18, text: '/packs', entities: [{ type: 'bot_command', offset: 0, length: 6 }] } })
      assert.strictEqual(await runWithGuard(ctx), true)
      assert.strictEqual(ctx.replies.length, 0)
    })
  })

  await test('restart in a wizard + an album: one notice, the other photos are not passed on', async () => {
    await withMarker({ current: 'newPackTitle', expires: now() + 3000 }, async () => {
      const session = {}
      const first = makeCtx(session, album(50, 'g3'))
      assert.strictEqual(await runWithGuard(first), false)
      assert.ok(first.replies[0].text.startsWith('scenes.reset'))
      const second = makeCtx(session, album(51, 'g3'))
      assert.strictEqual(await runWithGuard(second), false)
      assert.strictEqual(second.replies.length, 0)
    })
  })

  await test('restart after /clear ran out: the photo gets the offer, not the pack', async () => {
    await withMarker({ current: 'photoClear', expires: now() - 300 }, async () => {
      const session = {}
      const ctx = makeCtx(session, { message: { message_id: 60, photo: [{ file_id: 'p', file_unique_id: 'pu' }] } })
      assert.strictEqual(await runWithGuard(ctx), false)
      assert.strictEqual(ctx.replies[0].text, 'scenes.offer_clear')
    })
  })

  await test('restart in a wizard + a tap on its button: the reset as a toast, the next file still held', async () => {
    await withMarker({ current: 'newPackTitle', expires: now() + 3000 }, async () => {
      const session = {}
      const tapCtx = makeCtx(session, { callbackQuery: { data: 'wiz:title:0', message: { message_id: 61 } }, updateType: 'callback_query' })
      assert.strictEqual(await runWithGuard(tapCtx), false)
      assert.ok(tapCtx.toasts[0].startsWith('scenes.reset'))
      assert.ok(!/<[^>]*>/.test(tapCtx.toasts[0]), 'no tags in a toast')
      const photo = makeCtx(session, { message: { message_id: 62, photo: [{ file_id: 'p' }] } })
      assert.strictEqual(await runWithGuard(photo), false, 'the photo must not go into a pack')
      assert.ok(photo.replies[0].text.startsWith('scenes.reset'))
      const later = makeCtx(session, { message: { message_id: 63, photo: [{ file_id: 'p' }] } })
      assert.strictEqual(await runWithGuard(later), true, 'said once')
    })
  })

  await test('restart in a broadcast wizard + a photo: reset notice, the photo is not passed on', async () => {
    await withMarker({ current: 'broadcastNewMessage', expires: now() + 3000 }, async () => {
      const session = {}
      const ctx = makeCtx(session, { message: { message_id: 52, photo: [{ file_id: 'p' }] } })
      assert.strictEqual(await runWithGuard(ctx), false, 'the photo must not become a sticker')
      assert.ok(ctx.replies[0].text.startsWith('scenes.reset'))
      assert.ok(ctx.replies[0].text.includes('/admin'))
      assert.deepStrictEqual(ctx.replies[0].extra.reply_markup, { remove_keyboard: true }, 'no button into an admin mode')
    })
  })

  await test('restart in a pack wizard + a text: the button goes to the packs', async () => {
    await withMarker({ current: 'packRename', expires: now() + 3000 }, async () => {
      const ctx = makeCtx({}, { message: { message_id: 53, text: 'Dogs' } })
      assert.strictEqual(await runWithGuard(ctx), false)
      assert.ok(ctx.replies[0].text.startsWith('scenes.reset'))
      assert.deepStrictEqual(buttonData(ctx.replies[0]), ['packs:null'])
    })
  })

  const tapOn = (data, messageId = 70) => ({ callbackQuery: { data, message: { message_id: messageId } }, updateType: 'callback_query' })

  await test('the restart button enters its mode in one tap', async () => {
    const session = {}
    const ctx = makeCtx(session, tapOn('scene:enter:photoClear'))
    ctx.deleteMessage = async () => {}
    ctx.match = null
    assert.strictEqual(await runWithGuard(ctx), false)
    assert.strictEqual(session.__scenes.current, 'photoClear')
    assert.strictEqual(ctx.replies[0].text, 'scenes.photoClear.enter')
  })

  await test('the restart button during another mode: that one ends first', async () => {
    const session = { __scenes: { current: 'deleteSticker', expires: now() + 60 } }
    const ctx = makeCtx(session, tapOn('scene:enter:videoRound'))
    ctx.deleteMessage = async () => {}
    await runWithGuard(ctx)
    assert.strictEqual(session.__scenes.current, 'videoRound')
    assert.ok(keyboardCleared(ctx), 'the old mode\'s "Done" goes')
  })

  await test('a restart button for a mode it does not cover: answered, nothing entered', async () => {
    const session = {}
    const ctx = makeCtx(session, tapOn('scene:enter:broadcastNewMessage'))
    await runWithGuard(ctx)
    assert.ok(!session.__scenes?.current)
    assert.strictEqual(ctx.toasts.length, 1)
  })

  await test('"Buy a boost" in a copy\'s pay step keeps the copy, and copy:resume brings it back', async () => {
    const session = {
      userInfo: { balance: 0 },
      __scenes: { current: 'newPackCopyPay' },
      scene: { newPack: { packType: 'custom_emoji' }, copyPack: { name: 'src', sticker_type: 'regular', stickers: [{}] } }
    }
    const topUp = makeCtx(session, tapOn('donate:topup'))
    assert.strictEqual(await runWithGuard(topUp), true, 'goes on to /donate')
    assert.ok(!session.__scenes?.current)
    assert.deepStrictEqual(session.pendingCopy.newPack, { packType: 'custom_emoji' })
    assert.strictEqual(session.pendingCopy.name, 'src')
    assert.ok(!session.pendingCopy.stickers, 'the set itself is not kept')

    const resume = makeCtx(session, tapOn('copy:resume'))
    resume.telegram.getStickerSet = async (name) => ({ name, sticker_type: 'regular', stickers: [{}, {}] })
    await runWithGuard(resume)
    assert.strictEqual(session.__scenes.current, 'newPackCopyPay')
    assert.strictEqual(session.scene.copyPack.stickers.length, 2)
    assert.strictEqual(session.pendingCopy, undefined)
    assert.ok(resume.replies[0].text.startsWith('scenes.copy.pay'))
  })

  await test('copy:resume with nothing kept: a stale toast', async () => {
    const ctx = makeCtx({}, tapOn('copy:resume'))
    await runWithGuard(ctx)
    assert.deepStrictEqual(ctx.toasts, ['scenes.stale'])
  })

  await test('the marker is read once per session', async () => {
    let reads = 0
    const load = sceneMarker.load
    sceneMarker.load = async (key, session) => { if (session.__sceneMark === undefined) { reads++; session.__sceneMark = null } return null }
    try {
      const session = {}
      await runWithGuard(makeCtx(session, { message: { message_id: 19, text: 'a' } }))
      await runWithGuard(makeCtx(session, { message: { message_id: 20, text: 'b' } }))
      assert.strictEqual(reads, 1)
    } finally { sceneMarker.load = load }
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
  console.log('scene idle test OK')
  process.exit(0)
}

main()
