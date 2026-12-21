// The catalog publishing flow and /mosaic explain themselves with buttons:
// an older prompt's buttons are stale (a toast) instead of acting on the
// current step, the @Stickers proof says why it was refused, a mosaic
// preview acts only on its own photo, and Undo works after the mode ended.
// Drives the real stage with a fake context; no DB, no Telegram.
const assert = require('assert')
const Context = require('telegraf/context')
// Scene modules build a Telegram client at load; it is never called here.
process.env.BOT_TOKEN = process.env.BOT_TOKEN || '1:test'
const stage = require('../scenes')
const mosaic = require('../scenes/mosaic')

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
    config: { emojiLinkPrefix: 'https://t.me/addemoji/' },
    options: { username: 'TestBot' },
    db: { StickerSet: { find: async () => [], findById: async () => null } },
    i18n: { t: (key, vars) => `${key}${vars ? JSON.stringify(vars) : ''}`, locale: () => 'en' },
    replies,
    api,
    toasts,
    telegram: {
      editMessageReplyMarkup: async (chatId, messageId, inlineId, markup) => api.push({ method: 'editMessageReplyMarkup', messageId, markup }),
      sendMessage: async (chatId, text, extra) => { api.push({ method: 'sendMessage', text, extra }); return { message_id: nextMessageId++ } },
      deleteMessage: async () => api.push({ method: 'deleteMessage' }),
      callApi: async (method, args) => api.push({ method, args })
    },
    reply: async (text, extra) => { replies.push({ text, extra }); return { message_id: nextMessageId++ } },
    replyWithHTML: async (text, extra) => { replies.push({ text, extra }); return { message_id: nextMessageId++ } },
    answerCbQuery: async (text) => toasts.push(text),
    editMessageReplyMarkup: async (markup) => api.push({ method: 'editTapped', markup }),
    editMessageText: async (text, extra) => { api.push({ method: 'editMessageText', text, extra }); return true },
    editMessageCaption: async (text, extra) => { api.push({ method: 'editMessageCaption', text, extra }); return true },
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

const tap = (data, messageId = 1, extra = {}) => ({ callbackQuery: { data, message: { message_id: messageId, ...extra } } })
const buttonsOf = (markup) => (markup?.inline_keyboard || []).flat()
const soon = () => Math.floor(Date.now() / 1000) + 600

const pack = (extra = {}) => ({
  _id: 'p1',
  id: 'p1',
  name: 'cats_by_TestBot',
  title: 'Cats',
  owner: 'u1',
  about: {},
  save: async () => {},
  ...extra
})

async function main () {
  console.log('\ncatalog publishing\n')

  await test('an older prompt\'s Cancel is stale: a toast, the current step stays', async () => {
    const s = {
      __scenes: { current: 'catalogPublishConfirm' },
      scene: { askId: 50, publish: { stickerSet: pack(), description: 'x', tags: [], languages: [] } },
      userInfo: { id: 'u1', _id: 'u1' }
    }
    const ctx = makeCtx(s, tap('scene:cancel', 40))
    await run(ctx)
    assert.deepStrictEqual(ctx.toasts, ['scenes.stale'])
    assert.strictEqual(s.__scenes.current, 'catalogPublishConfirm')
  })

  await test('an older review\'s Publish is stale: nothing is published', async () => {
    let saved = 0
    const s = {
      __scenes: { current: 'catalogPublishConfirm' },
      scene: { askId: 50, publish: { stickerSet: pack({ save: async () => { saved++ } }), description: 'x', tags: [], languages: [] } },
      userInfo: { id: 'u1', _id: 'u1' }
    }
    const ctx = makeCtx(s, tap('catalog:confirm', 40))
    await run(ctx)
    assert.deepStrictEqual(ctx.toasts, ['scenes.stale'])
    assert.strictEqual(saved, 0)
    assert.ok(ctx.api.some((c) => c.method === 'editTapped' && c.markup.inline_keyboard.length === 0))
  })

  await test('the description prompt is asked with ask(): the review before it loses its buttons', async () => {
    const s = {
      __scenes: { current: 'catalogPublishConfirm' },
      scene: { askId: 50, publish: { stickerSet: pack(), description: 'old', tags: [], languages: [] } },
      userInfo: { id: 'u1', _id: 'u1' }
    }
    const ctx = makeCtx(s, tap('catalog:description', 50))
    await run(ctx)
    assert.strictEqual(s.__scenes.current, 'catalogEnterDescription')
    assert.ok(ctx.api.some((c) => c.method === 'editMessageReplyMarkup' && c.messageId === 50))
    assert.notStrictEqual(s.scene.askId, 50)
    assert.deepStrictEqual(buttonsOf(ctx.replies[0].extra.reply_markup).map((b) => b.callback_data), ['catalog:keep_description', 'scene:cancel'])
  })

  await test('owner proof: a button opens @Stickers', async () => {
    const s = { __scenes: { current: 'catalogPublishNew' }, scene: { publish: { packName: 'cats' } }, userInfo: { id: 'u1' } }
    const ctx = makeCtx(s, { message: { message_id: 3, photo: [{ file_id: 'x' }] } })
    await run(ctx)
    // A photo in catalogPublishNew gets its prompt again.
    assert.strictEqual(ctx.replies[0].text, 'scenes.catalog.publish.publish_new')
    const proof = makeCtx({ __scenes: { current: 'catalogPublishOwnerProof' }, scene: { publish: { packName: 'cats' } }, userInfo: { id: 'u1' } },
      { message: { message_id: 4, photo: [{ file_id: 'x' }] } })
    await run(proof)
    const buttons = buttonsOf(proof.replies[0].extra.reply_markup)
    assert.strictEqual(buttons[0].url, 'https://t.me/Stickers')
    assert.strictEqual(buttons[1].callback_data, 'scene:cancel')
  })

  await test('owner proof not from @Stickers: says so, with the @Stickers button', async () => {
    const s = { __scenes: { current: 'catalogPublishOwnerProof' }, scene: { askId: 9, publish: { packName: 'cats' } }, userInfo: { id: 'u1' } }
    const ctx = makeCtx(s, { message: { message_id: 10, text: 'hello' } })
    await run(ctx)
    assert.strictEqual(ctx.replies[0].text, 'scenes.catalog.publish.owner_proof_not_forward')
    assert.strictEqual(buttonsOf(ctx.replies[0].extra.reply_markup)[0].url, 'https://t.me/Stickers')
    assert.ok(ctx.api.some((c) => c.method === 'editMessageReplyMarkup' && c.messageId === 9), 'the previous prompt loses its buttons')
  })

  await test('owner proof for another pack: names the pack it needs', async () => {
    const s = { __scenes: { current: 'catalogPublishOwnerProof' }, scene: { publish: { packName: 'cats' } }, userInfo: { id: 'u1' } }
    const ctx = makeCtx(s, {
      message: {
        message_id: 11,
        text: 'stats',
        forward_from: { id: 429000 },
        forward_date: Math.floor(Date.now() / 1000),
        entities: [{ type: 'text_link', offset: 0, length: 5, url: 'https://t.me/addstickers/MyCats' }]
      }
    })
    await run(ctx)
    assert.strictEqual(ctx.replies[0].text, 'scenes.catalog.publish.owner_proof_other_pack{"name":"cats"}')
  })

  await test('"Any language" clears the picks and stays in the picker', async () => {
    const s = {
      __scenes: { current: 'catalogSelectLanguage' },
      scene: { askId: 50, publish: { stickerSet: pack(), description: 'x', tags: [], languages: ['uk'] } },
      userInfo: { id: 'u1', _id: 'u1' }
    }
    const ctx = makeCtx(s, tap('catalog:set_language:all', 50))
    await run(ctx)
    assert.strictEqual(s.__scenes.current, 'catalogSelectLanguage')
    assert.deepStrictEqual(s.scene.publish.languages, [])
    const edit = ctx.api.find((c) => c.method === 'editMessageText')
    assert.strictEqual(edit.text, 'scenes.catalog.publish.select_language')
  })

  await test('published: Open and Share, and Back to the pack menu', async () => {
    const s = {
      __scenes: { current: 'catalogPublishConfirm' },
      scene: { askId: 50, publish: { stickerSet: pack(), description: 'x', tags: [], languages: [] } },
      userInfo: { id: 'u1', _id: 'u1' }
    }
    const ctx = makeCtx(s, tap('catalog:confirm', 50))
    await run(ctx)
    const edit = ctx.api.find((c) => c.method === 'editMessageText')
    const rows = edit.extra.reply_markup.inline_keyboard
    assert.strictEqual(rows[0].length, 2)
    assert.ok(rows[0][0].url.includes('/catalog?startapp=set=cats_by_TestBot'))
    assert.ok(rows[0][1].url.startsWith('https://t.me/share/url?url='))
    assert.strictEqual(rows[1][0].callback_data, 'pack_menu:p1')
    assert.strictEqual(s.__scenes?.current, undefined)
  })

  await test('published pack made elsewhere: "Remove from catalog" where Back would be', async () => {
    const s = {
      __scenes: { current: 'catalogPublishConfirm' },
      scene: { askId: 50, publish: { stickerSet: pack({ thirdParty: true }), description: 'x', tags: [], languages: [] } },
      userInfo: { id: 'u1', _id: 'u1' }
    }
    const ctx = makeCtx(s, tap('catalog:confirm', 50))
    await run(ctx)
    const edit = ctx.api.find((c) => c.method === 'editMessageText')
    const rows = edit.extra.reply_markup.inline_keyboard
    assert.deepStrictEqual(rows.slice(1).flat().map((b) => b.callback_data), ['catalog:unpublish:p1'])
  })

  console.log('\nmosaic\n')

  const mosaicSession = () => ({
    __scenes: { current: 'mosaic', expires: soon() },
    scene: { mosaic: { packId: 'p1', previewMessageId: 20, photoFileId: 'ph', photoWidth: 800, photoHeight: 800, freeSlots: 100 } },
    userInfo: { id: 'u1', _id: 'u1' }
  })

  await test('a grid under an older preview: a toast, its buttons go, nothing is cut', async () => {
    const s = mosaicSession()
    const ctx = makeCtx(s, tap('mosaic:grid:2:2', 19))
    await run(ctx)
    assert.deepStrictEqual(ctx.toasts, ['scenes.stale'])
    assert.ok(ctx.api.some((c) => c.method === 'editTapped' && c.markup.inline_keyboard.length === 0))
    assert.ok(!ctx.api.some((c) => c.method === 'uploadStickerFile'))
    assert.strictEqual(ctx.replies.length, 0)
  })

  await test('custom size asks in place with Back; Back returns the grids', async () => {
    const s = mosaicSession()
    const ctx = makeCtx(s, tap('mosaic:custom', 20))
    await run(ctx)
    const caption = ctx.api.find((c) => c.method === 'editMessageCaption')
    assert.strictEqual(caption.text, 'cmd.mosaic.custom_prompt')
    assert.deepStrictEqual(buttonsOf(caption.extra.reply_markup).map((b) => b.callback_data), ['mosaic:back'])
    assert.strictEqual(s.scene.mosaic.waitingCustom, true)

    const back = makeCtx(s, tap('mosaic:back', 20))
    await run(back)
    const grid = back.api.find((c) => c.method === 'editMessageCaption')
    assert.ok(buttonsOf(grid.extra.reply_markup).some((b) => b.callback_data.startsWith('mosaic:grid:')))
    assert.strictEqual(s.scene.mosaic.waitingCustom, false)
  })

  await test('Undo after the mode ended deletes the cells and edits the result in place', async () => {
    const s = { mosaicUndo: { messageId: 30, packId: 'p1', fileIds: ['a', 'b'], link: 'https://t.me/addemoji/cats' } }
    const ctx = makeCtx(s, tap('mosaic:undo', 30))
    const updates = []
    let changed = 0
    ctx.db.Sticker = { updateOne: async (q) => updates.push(q) }
    ctx.db.StickerSet.contentChanged = async () => { changed++ }
    await mosaic.undo(ctx)
    assert.deepStrictEqual(ctx.api.filter((c) => c.method === 'deleteStickerFromSet').map((c) => c.args.sticker), ['a', 'b'])
    assert.strictEqual(updates.length, 2)
    assert.strictEqual(changed, 1)
    const edit = ctx.api.find((c) => c.method === 'editMessageText')
    assert.strictEqual(edit.text, 'cmd.mosaic.undo_done')
    assert.deepStrictEqual(buttonsOf(edit.extra.reply_markup).map((b) => b.url), ['https://t.me/addemoji/cats'])
    assert.strictEqual(s.mosaicUndo, null)

    // A second tap: nothing left to undo.
    const again = makeCtx(s, tap('mosaic:undo', 30, {
      reply_markup: { inline_keyboard: [[{ text: 'use', url: 'https://t.me/addemoji/cats' }], [{ text: 'undo', callback_data: 'mosaic:undo' }]] }
    }))
    await mosaic.undo(again)
    assert.deepStrictEqual(again.toasts, ['scenes.stale'])
    assert.ok(!again.api.some((c) => c.method === 'deleteStickerFromSet'))
    const stripped = again.api.find((c) => c.method === 'editTapped')
    assert.deepStrictEqual(stripped.markup.inline_keyboard.flat().map((b) => b.url), ['https://t.me/addemoji/cats'])
  })

  await test('Undo that left some emoji behind says so', async () => {
    const s = { mosaicUndo: { messageId: 30, packId: 'p1', fileIds: ['a', 'b'], link: 'l' } }
    const ctx = makeCtx(s, tap('mosaic:undo', 30))
    ctx.db.Sticker = { updateOne: async () => {} }
    ctx.db.StickerSet.contentChanged = async () => {}
    const { callApi, deleteStickerFromSet } = ctx.telegram
    const refuse = (sticker) => { if (sticker === 'b') throw Object.assign(new Error('Bad Request: internal'), { code: 400, description: 'Bad Request: internal' }) }
    ctx.telegram.callApi = async (method, args) => { refuse(args?.sticker); return callApi?.(method, args) }
    ctx.telegram.deleteStickerFromSet = async (sticker) => { refuse(sticker); return deleteStickerFromSet?.(sticker) }
    await mosaic.undo(ctx)
    assert.strictEqual(ctx.api.find((c) => c.method === 'editMessageText').text, 'cmd.mosaic.undo_failed')
  })

  await test('Undo under an older mosaic does not undo the newer one', async () => {
    const s = { mosaicUndo: { messageId: 30, packId: 'p1', fileIds: ['a'], link: 'l' } }
    const ctx = makeCtx(s, tap('mosaic:undo', 25))
    await mosaic.undo(ctx)
    assert.deepStrictEqual(ctx.toasts, ['scenes.stale'])
    assert.ok(!ctx.api.some((c) => c.method === 'deleteStickerFromSet'))
    assert.ok(s.mosaicUndo, 'the newer one can still be undone')
  })

  await test('no emoji pack: a pack button starts the mosaic in it', async () => {
    const s = { scene: {}, userInfo: { id: 'u1', _id: 'u1', stickerSet: null } }
    const ctx = makeCtx(s, { message: { message_id: 1, text: '/mosaic' } })
    const chain = { sort: () => chain, limit: () => chain, select: () => chain, lean: async () => [{ _id: 'e1', title: 'Emoji' }] }
    ctx.db.StickerSet.find = () => chain
    ctx.scene = { leave: async () => {} }
    await mosaic.enterMiddleware()(ctx, async () => {})
    const callbacks = buttonsOf(ctx.replies[0].extra.reply_markup).map((b) => b.callback_data)
    assert.deepStrictEqual(callbacks, ['mosaic:pack:e1', 'new_pack:custom_emoji'])

    const picked = makeCtx(s, tap('mosaic:pack:e1', 2))
    picked.match = ['mosaic:pack:e1', 'e1']
    const emojiPack = { _id: 'e1', id: 'e1', owner: 'u1', packType: 'custom_emoji' }
    picked.db.StickerSet.findById = async () => emojiPack
    let entered = null
    picked.scene = { enter: async (id) => { entered = id } }
    await mosaic.pickPack(picked)
    assert.strictEqual(entered, 'mosaic')
    assert.strictEqual(s.userInfo.stickerSet, emojiPack)
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main()
