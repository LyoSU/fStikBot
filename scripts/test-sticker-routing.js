// Unit tests for where a file goes when the selected pack can't take it
// (handlers/sticker.js): one obvious pack is used, several are asked about
// once, none gets the one-tap new pack; a gone pack is dropped, a full one
// offers "<title> 2"; a streak of one foreign pack's stickers offers a copy.
// Fake ctx; no DB, no Telegram.

process.env.BOT_TOKEN = process.env.BOT_TOKEN || '1:test'
const assert = require('assert')
const sticker = require('../handlers/sticker')
const { routeHeld, rescue, noteForeignSticker } = sticker._test
const { freeTitle } = require('../utils/auto-pack-title')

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

const pack = (id, extra = {}) => ({ _id: id, id, name: `p${id}_by_bot`, title: `Pack ${id} :: @bot`, packType: 'regular', owner: 'u1', ...extra })

const makeCtx = ({ packs = [], owned = false, setInfo = null } = {}) => {
  const replies = []
  const updates = []
  const ctx = {
    replies,
    updates,
    chat: { id: 7, type: 'private' },
    from: { id: 7 },
    options: { username: 'bot' },
    config: { charTitleMax: 64 },
    i18n: { t: (key, vars) => `${key}${vars ? ' ' + JSON.stringify(vars) : ''}`, locale: () => 'en' },
    session: { userInfo: { id: 'u1', _id: 'u1', stickerSet: null } },
    db: {
      // A held file that reaches the queue meets itself as a duplicate: the
      // add path stops there, without Telegram.
      Sticker: { findLiveBySource: async () => ({ _id: 'dup', fileId: 'f', getFileId: () => 'f' }) },
      StickerSet: {
        find: (query) => {
          const found = packs.filter((p) => !query._id || String(p._id) !== String(query._id.$ne))
          return {
            sort: () => ({ limit: async () => found }),
            then: (resolve, reject) => Promise.resolve(found).then(resolve, reject)
          }
        },
        updateOne: async (filter, update) => { updates.push({ filter, update }) },
        exists: async () => owned
      }
    },
    telegram: {
      callApi: async () => {},
      getStickerSet: async () => setInfo,
      sendChatAction: async () => {},
      deleteMessage: async () => {}
    },
    replyWithHTML: async (text, extra) => { replies.push({ text, extra }); return { message_id: 1 } },
    replyWithChatAction: async () => {}
  }
  return ctx
}

const held = (ctx, id = 10) => {
  ctx.session.pendingStickers = {
    at: Date.now(),
    items: [{ file: { file_unique_id: `u${id}`, stickerType: 'photo' }, replyTo: id, messageId: id, chatId: 7 }]
  }
}

const buttons = (r) => (r.extra?.reply_markup?.inline_keyboard || []).flat().map((b) => b.callback_data)

;(async () => {
  await test('no packs: the one-tap new pack is offered and the file stays held', async () => {
    const ctx = makeCtx()
    held(ctx)
    await routeHeld(ctx, 10)
    assert.strictEqual(ctx.replies.length, 1)
    assert.ok(ctx.replies[0].text.includes('sticker.add.no_pack.text'))
    assert.deepStrictEqual(buttons(ctx.replies[0]), ['quick_pack:regular', 'quick_pack:custom_emoji'])
    assert.ok(ctx.session.pendingStickers.items.length === 1)
  })

  await test('one pack: it is selected without a question and the file goes there', async () => {
    const ctx = makeCtx({ packs: [pack('a')] })
    held(ctx)
    await routeHeld(ctx, 10)
    assert.strictEqual(ctx.session.userInfo.stickerSet.id, 'a')
    assert.strictEqual(ctx.session.pendingStickers, null, 'held files flushed')
    assert.strictEqual(ctx.replies.filter((r) => r.text.includes('where')).length, 0, 'nothing to explain')
  })

  await test('one pack after a reason: says where the file goes', async () => {
    const ctx = makeCtx({ packs: [pack('a')] })
    held(ctx)
    await routeHeld(ctx, 10, { lead: 'GONE' })
    assert.ok(ctx.replies[0].text.startsWith('GONE'))
    assert.ok(ctx.replies[0].text.includes('sticker.add.where.moved'))
  })

  await test('several packs: asked once, most recent first, plus a new pack', async () => {
    const ctx = makeCtx({ packs: [pack('a'), pack('b'), pack('c', { packType: 'custom_emoji' })] })
    held(ctx)
    await routeHeld(ctx, 10, { file: { stickerType: 'photo' } })
    assert.ok(ctx.replies[0].text.includes('sticker.add.where.text'))
    assert.deepStrictEqual(buttons(ctx.replies[0]), ['add_to:a', 'add_to:b', 'add_to:c', 'new_pack:null'])
    assert.strictEqual(ctx.session.userInfo.stickerSet, null)
  })

  await test('a custom emoji puts emoji packs first', async () => {
    const ctx = makeCtx({ packs: [pack('a'), pack('b'), pack('c', { packType: 'custom_emoji' })] })
    held(ctx)
    await routeHeld(ctx, 10, { file: { type: 'custom_emoji' } })
    assert.deepStrictEqual(buttons(ctx.replies[0]).slice(0, 3), ['add_to:c', 'add_to:a', 'add_to:b'])
  })

  const telegramError = (description) => ({ error: { telegram: { description } } })

  await test('pack gone in Telegram: dropped, deselected, file routed elsewhere', async () => {
    const gone = pack('g')
    const ctx = makeCtx({ packs: [gone, pack('a')] })
    ctx.session.userInfo.stickerSet = gone
    const item = { file: { file_unique_id: 'u1', stickerType: 'photo' }, replyTo: 5, messageId: 5, chatId: 7 }
    const handled = await rescue(ctx, gone, telegramError('Bad Request: STICKERSET_INVALID'), [item], 5)
    assert.strictEqual(handled, true)
    assert.ok(ctx.updates.some((u) => u.filter._id === 'g' && u.update.deleted === true))
    // The gone pack is excluded, so the only other one is used.
    assert.strictEqual(ctx.session.userInfo.stickerSet.id, 'a')
    assert.ok(ctx.replies[0].text.includes('sticker.add.where.gone'))
  })

  await test('pack full: file held, "<title> 2" offered', async () => {
    const full = pack('f', { title: 'Cats :: @bot' })
    const ctx = makeCtx()
    const item = { file: { file_unique_id: 'u1', stickerType: 'photo' }, replyTo: 5, messageId: 5, chatId: 7 }
    const handled = await rescue(ctx, full, telegramError('Bad Request: STICKERS_TOO_MUCH'), [item], 5)
    assert.strictEqual(handled, true)
    assert.strictEqual(ctx.session.pendingStickers.items.length, 1)
    assert.deepStrictEqual(buttons(ctx.replies[0]), ['quick_pack:regular:f', 'packs:null'])
    assert.ok(ctx.replies[0].extra.reply_markup.inline_keyboard[0][0].text.includes('Cats 2'))
  })

  await test('other errors, groups and inline packs are not rescued', async () => {
    const ctx = makeCtx()
    assert.strictEqual(await rescue(ctx, pack('x'), telegramError('STICKER_PNG_DIMENSIONS'), [], 1), false)
    assert.strictEqual(await rescue(ctx, pack('x', { inline: true }), telegramError('STICKERSET_INVALID'), [], 1), false)
    ctx.chat.type = 'group'
    assert.strictEqual(await rescue(ctx, pack('x'), telegramError('STICKERSET_INVALID'), [], 1), false)
  })

  await test('next pack title counts up and skips titles the user has', async () => {
    const ctx = makeCtx({ packs: [pack('a', { title: 'Cats 2 :: @bot' }), pack('b', { title: 'cats 3 :: @bot' })] })
    assert.strictEqual(await freeTitle(ctx, 'Cats :: @bot', { next: true }), 'Cats 4')
    assert.strictEqual(await freeTitle(makeCtx(), 'Cats 41', { next: true }), 'Cats 42')
    assert.strictEqual(await freeTitle(makeCtx(), 'Cats :: @bot', { next: true }), 'Cats 2')
  })

  await test('auto title is numbered when the user already has it, and fits the limit', async () => {
    const ctx = makeCtx({ packs: [pack('a', { title: 'Lina — stickers :: @bot' })] })
    assert.strictEqual(await freeTitle(ctx, 'Lina — stickers'), 'Lina — stickers 2')
    assert.strictEqual(await freeTitle(makeCtx(), 'Lina — stickers'), 'Lina — stickers')
    const long = 'x'.repeat(64)
    const taken = makeCtx({ packs: [pack('a', { title: long })] })
    const next = await freeTitle(taken, long)
    assert.ok(next.endsWith(' 2') && next.length === 64)
  })

  await test('two packs with one title are told apart by address in "where to add?"', async () => {
    const ctx = makeCtx({ packs: [pack('a', { title: 'Same :: @bot' }), pack('b', { title: 'Same :: @bot' }), pack('c')] })
    held(ctx)
    await routeHeld(ctx, 10)
    const labels = ctx.replies[0].extra.reply_markup.inline_keyboard.flat().map((b) => b.text)
    assert.deepStrictEqual(labels.slice(0, 3), ['Same · pa', 'Same · pb', 'Pack c'])
  })

  const foreign = (n) => ({ stickerType: 'sticker', set_name: 'their_pack', file_unique_id: `s${n}` })
  const selected = pack('mine')

  await test('third sticker in a row from one foreign pack offers a copy, once', async () => {
    const ctx = makeCtx({ setInfo: { title: 'Their pack', stickers: new Array(30).fill({}) } })
    for (let i = 1; i <= 5; i++) await noteForeignSticker(ctx, foreign(i), selected)
    const offers = ctx.replies.filter((r) => r.text.includes('copy_offer'))
    assert.strictEqual(offers.length, 1)
    assert.deepStrictEqual(buttons(offers[0]), ['copy_offer'])
    assert.strictEqual(ctx.session.copyOfferName, 'their_pack')
  })

  await test('no copy offer for own packs, the selected pack, or photos', async () => {
    const own = makeCtx({ owned: true, setInfo: { title: 'x', stickers: new Array(30).fill({}) } })
    for (let i = 1; i <= 3; i++) await noteForeignSticker(own, foreign(i), selected)
    assert.strictEqual(own.replies.length, 0)

    const same = makeCtx({ setInfo: { title: 'x', stickers: new Array(30).fill({}) } })
    for (let i = 1; i <= 3; i++) await noteForeignSticker(same, { ...foreign(i), set_name: 'pmine_by_bot' }, selected)
    assert.strictEqual(same.replies.length, 0)

    const photos = makeCtx({ setInfo: { title: 'x', stickers: new Array(30).fill({}) } })
    for (let i = 1; i <= 3; i++) await noteForeignSticker(photos, { stickerType: 'photo' }, selected)
    assert.strictEqual(photos.replies.length, 0)
  })

  await test('a different pack in between restarts the streak', async () => {
    const ctx = makeCtx({ setInfo: { title: 'x', stickers: new Array(30).fill({}) } })
    await noteForeignSticker(ctx, foreign(1), selected)
    await noteForeignSticker(ctx, foreign(2), selected)
    await noteForeignSticker(ctx, { ...foreign(3), set_name: 'other' }, selected)
    await noteForeignSticker(ctx, foreign(4), selected)
    assert.strictEqual(ctx.replies.length, 0)
  })

  console.log(`\nsticker routing: ${passed} passed, ${failed} failed`)
  if (failed) process.exit(1)
  console.log('sticker routing test OK')
  process.exit(0)
})()
