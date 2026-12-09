// Unit tests for where a file goes when the selected pack can't take it
// (handlers/sticker.js): one obvious pack is used, several are asked about
// once, none gets the one-tap new pack; a gone pack is dropped, a full one
// offers "<title> 2"; a streak of one foreign pack's stickers offers a copy.
// Fake ctx; no DB, no Telegram.

process.env.BOT_TOKEN = process.env.BOT_TOKEN || '1:test'
const assert = require('assert')
const sticker = require('../handlers/sticker')
const { makingFirstPack } = sticker
const { routeHeld, rescue, noteForeignSticker, mayDelete, addItems, heicRefusal } = sticker._test
const { showMorePacks } = sticker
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

const makeCtx = ({ packs = [], owned = false, setInfo = null, from = { id: 7 } } = {}) => {
  const replies = []
  const updates = []
  const userUpdates = []
  const ctx = {
    replies,
    updates,
    userUpdates,
    chat: { id: 7, type: 'private' },
    from,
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
      },
      User: { updateOne: async (filter, update) => { userUpdates.push({ filter, update }) } }
    },
    telegram: {
      callApi: async () => {},
      getStickerSet: async () => setInfo,
      sendChatAction: async () => {},
      deleteMessage: async () => {}
    },
    replyWithHTML: async (text, extra) => { replies.push({ text, extra }); return { message_id: 1 } },
    replyWithChatAction: async () => {},
    entered: [],
    scene: { enter: async (id) => { ctx.entered.push({ id, newPack: { ...ctx.session.scene?.newPack } }) } }
  }
  return ctx
}

const held = (ctx, id = 10) => {
  ctx.session.pendingStickers = {
    at: Date.now(),
    items: [{ file: { file_unique_id: `u${id}`, stickerType: 'photo' }, replyTo: id, messageId: id, chatId: 7 }]
  }
}

const sameSet = (a, b) => String(a?._id || '') === String(b?._id || '')

const buttons = (r) => (r.extra?.reply_markup?.inline_keyboard || []).flat().map((b) => b.callback_data)

;(async () => {
  await test('the very first file: a sticker pack is made without a question', async () => {
    const ctx = makeCtx({ from: { id: 7, first_name: 'Lina' } })
    held(ctx)
    await routeHeld(ctx, 10, { file: { stickerType: 'photo' } })
    assert.strictEqual(ctx.replies.length, 0, 'no question')
    assert.strictEqual(ctx.entered.length, 1)
    assert.strictEqual(ctx.entered[0].id, 'newPackConfirm')
    assert.strictEqual(ctx.entered[0].newPack.packType, 'regular')
    assert.strictEqual(ctx.entered[0].newPack.quick, true)
    assert.ok(ctx.entered[0].newPack.title.includes('scenes.new_pack.auto_title.regular'))
    assert.strictEqual(ctx.session.pendingStickers.items.length, 1, 'held for the new pack')
    assert.strictEqual(makingFirstPack.has(7), false, 'guard released')
  })

  await test('a second file while the first pack is being made waits for it', async () => {
    const ctx = makeCtx()
    held(ctx, 11)
    makingFirstPack.set(ctx.from.id, Date.now())
    const reactions = []
    ctx.telegram.callApi = async (method, args) => { if (method === 'setMessageReaction') reactions.push(args) }
    await routeHeld(ctx, 11)
    assert.strictEqual(ctx.entered.length, 0, 'no second pack')
    assert.strictEqual(ctx.replies.length, 0)
    assert.strictEqual(ctx.session.pendingStickers.items[0].held, true)
    assert.deepStrictEqual(reactions[0].reaction, [{ type: 'emoji', emoji: '👀' }])
    makingFirstPack.delete(ctx.from.id)
  })

  await test('a custom emoji, or someone with hidden packs, still gets the question', async () => {
    const emoji = makeCtx()
    held(emoji)
    await routeHeld(emoji, 10, { file: { type: 'custom_emoji' } })
    assert.strictEqual(emoji.entered.length, 0)
    assert.deepStrictEqual(buttons(emoji.replies[0]), ['quick_pack:regular', 'quick_pack:custom_emoji'])

    const ctx = makeCtx({ owned: true })
    held(ctx)
    await routeHeld(ctx, 10)
    assert.strictEqual(ctx.entered.length, 0)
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

  await test('several packs: asked once, most recent first, plus all packs and a new pack', async () => {
    const ctx = makeCtx({ packs: [pack('a'), pack('b'), pack('c', { packType: 'custom_emoji' })] })
    held(ctx)
    await routeHeld(ctx, 10, { file: { stickerType: 'photo' } })
    assert.ok(ctx.replies[0].text.includes('sticker.add.where.text'))
    assert.deepStrictEqual(buttons(ctx.replies[0]), ['add_to:a', 'add_to:b', 'add_to:c', 'packs:null', 'quick_pack:regular'])
    assert.strictEqual(ctx.session.userInfo.stickerSet, null)
  })

  await test('more than three packs: [Other packs] [New pack] share the last row', async () => {
    const ctx = makeCtx({ packs: [pack('a'), pack('b'), pack('c'), pack('d')] })
    held(ctx)
    await routeHeld(ctx, 10)
    const rows = ctx.replies[0].extra.reply_markup.inline_keyboard
    assert.strictEqual(rows.length, 4)
    assert.deepStrictEqual(rows[3].map((b) => b.callback_data), ['add_to:more', 'quick_pack:regular'])
  })

  await test('"Other packs" lists more packs in place, then [My packs] for shared and older ones', async () => {
    const many = 'abcdefgh'.split('').map((id) => pack(id))
    const ctx = makeCtx({ packs: many })
    held(ctx)
    let edited = null
    ctx.answerCbQuery = async () => {}
    ctx.editMessageReplyMarkup = async (markup) => { edited = markup }
    await showMorePacks(ctx)
    const data = edited.inline_keyboard.flat().map((b) => b.callback_data)
    assert.deepStrictEqual(data, [...many.map((p) => `add_to:${p.id}`), 'packs:null', 'quick_pack:regular'])
    assert.strictEqual(edited.inline_keyboard[edited.inline_keyboard.length - 1].length, 2, 'one row')
  })

  await test('a custom emoji puts emoji packs first', async () => {
    const ctx = makeCtx({ packs: [pack('a'), pack('b'), pack('c', { packType: 'custom_emoji' })] })
    held(ctx)
    await routeHeld(ctx, 10, { file: { type: 'custom_emoji' } })
    assert.deepStrictEqual(buttons(ctx.replies[0]).slice(0, 3), ['add_to:c', 'add_to:a', 'add_to:b'])
  })

  await test('a pack made for a held file: one reply says the pack is there, with the card\'s note', async () => {
    const ctx = makeCtx()
    held(ctx, 12)
    const made = pack('n', { owner: 'u1' })
    assert.strictEqual(sticker.flushPendingStickers(ctx, made, { created: { note: 'CUT' } }), true)
    for (let i = 0; i < 20 && !ctx.replies.length; i++) await new Promise((resolve) => setTimeout(resolve, 10))
    assert.strictEqual(ctx.replies.length, 1)
    // The fake file meets itself as a duplicate: the pack is still announced.
    assert.ok(ctx.replies[0].text.startsWith('scenes.new_pack.ok_held'))
    assert.ok(ctx.replies[0].text.endsWith('CUT'))
    // Its own buttons stay: they act on that sticker.
    assert.ok(buttons(ctx.replies[0]).some((data) => data.startsWith('delete_sticker:')))
  })

  await test('a queued file whose shared pack is no longer open to the user: [My packs] [New pack]', async () => {
    const ctx = makeCtx()
    held(ctx, 13)
    const shared = pack('s', { owner: 'other', editors: [] })
    // Access is read fresh when the file's turn comes: the member was removed.
    ctx.db.StickerSet.findById = () => ({ select: () => ({ lean: async () => shared }) })
    assert.strictEqual(sticker.flushPendingStickers(ctx, shared), true)
    for (let i = 0; i < 20 && !ctx.replies.length; i++) await new Promise((resolve) => setTimeout(resolve, 10))
    assert.strictEqual(ctx.replies[0].text, 'coedit.no_access')
    assert.deepStrictEqual(buttons(ctx.replies[0]), ['packs:null', 'new_pack:null'])
  })

  await test('"Delete" under an add only for whoever may delete, in private chats', async () => {
    const ctx = makeCtx()
    assert.strictEqual(await mayDelete(ctx, pack('o', { owner: 'u1' })), true, 'owner')
    const member = (role) => pack('m', { owner: 'other', editors: [{ user: 'u1', role }] })
    assert.strictEqual(await mayDelete(ctx, member('editor')), true, 'editor')
    assert.strictEqual(await mayDelete(ctx, member('contributor')), false, 'contributor')
    ctx.chat.type = 'group'
    assert.strictEqual(await mayDelete(ctx, pack('o', { owner: 'u1' })), false, 'group')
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
    // Saved at once: the next update reads the user from the database, and a
    // selection kept in the session alone sent every later file to the gone pack.
    assert.deepStrictEqual(ctx.userUpdates.map((u) => u.update.$set.stickerSet), [null, 'a'])
    assert.ok(ctx.userUpdates.every((u) => u.filter._id === 'u1'))
  })

  await test('pack full: file held, "<title> 2" offered', async () => {
    const full = pack('f', { title: 'Cats :: @bot' })
    const ctx = makeCtx()
    const item = { file: { file_unique_id: 'u1', stickerType: 'photo' }, replyTo: 5, messageId: 5, chatId: 7 }
    const handled = await rescue(ctx, full, telegramError('Bad Request: STICKERS_TOO_MUCH'), [item], 5)
    assert.strictEqual(handled, true)
    assert.strictEqual(ctx.session.pendingStickers.items.length, 1)
    assert.deepStrictEqual(buttons(ctx.replies[0]), ['quick_pack:regular:f', 'packs:null', 'delete_sticker'])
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

  await test('a third-party pack record is never added to: deselected, the file held and routed', async () => {
    const mine = pack('a')
    const ctx = makeCtx({ packs: [mine], owned: true })
    const foreign = pack('x', { name: 'Cats', create: false, thirdParty: true })
    ctx.session.userInfo.stickerSet = foreign
    const calls = []
    ctx.telegram.callApi = async (method) => { calls.push(method) }
    const item = { file: { file_unique_id: 'u1', stickerType: 'photo' }, replyTo: 10, messageId: 10, chatId: 7 }
    await addItems(ctx, foreign, [item])
    assert.ok(!sameSet(ctx.session.userInfo.stickerSet, foreign), 'no longer the selected pack')
    assert.ok(!calls.includes('createNewStickerSet') && !calls.includes('addStickerToSet'), 'Telegram is not asked')
    assert.ok(!ctx.updates.some((u) => u.update?.deleted), 'the catalog record is not marked deleted')
  })

  await test('a third-party pack as a group pack asks for another one', async () => {
    const ctx = makeCtx()
    ctx.chat = { id: -100, type: 'supergroup' }
    const groupUpdates = []
    ctx.db.Group = { updateOne: async (filter, update) => { groupUpdates.push({ filter, update }) } }
    const foreign = pack('x', { name: 'cats_by_otherbot', create: false })
    await addItems(ctx, foreign, [{ file: { file_unique_id: 'u1', stickerType: 'photo' }, replyTo: 10, messageId: 10, chatId: -100 }])
    assert.ok(ctx.replies[0].text.startsWith('sticker.add.error.no_selected_group_pack'))
    assert.strictEqual(groupUpdates.length, 1)
  })

  await test("sharp's HEIC failure becomes the HEIC advice, anything else is thrown on", async () => {
    const heic = new Error('heif: Error while loading plugin: Support for this compression format has not been built in: HEVC (a suitable decoder plugin is libde265) (11.6003)')
    assert.deepStrictEqual(heicRefusal(heic), { error: { i18nKey: 'sticker.add.error.file_type.heic' } })
    assert.throws(() => heicRefusal(new Error('boom')), /boom/)
  })

  console.log(`\nsticker routing: ${passed} passed, ${failed} failed`)
  if (failed) process.exit(1)
  console.log('sticker routing test OK')
  process.exit(0)
})()
