// The buttons offered under a message that came after a tool mode had switched
// off (scenes/index.js offerAfterExpiry): "Delete" acts only in the pack the
// replied-to sticker is in, "Remove background" only on the replied-to photo,
// and "Make a circle" is routed behind the scene guard, so tapping it during
// another mode leaves that mode first.
// No network, no DB — ctx is a hand-rolled stub.
const assert = require('assert')
const fs = require('fs')
const path = require('path')
process.env.BOT_TOKEN = process.env.BOT_TOKEN || '1:test'
const handleDeleteSticker = require('../handlers/sticker-delete')
const photoClear = require('../scenes/photo-clear')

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

const REGULAR = { _id: 'reg', name: 'cats_by_bot', title: 'Cats', owner: 'me' }
const INLINE = { _id: 'inl', name: 'inline_1_by_bot', title: 'Inline', owner: 'me', inline: true }

// The same file saved in two packs: the inline row is the older one, so a
// lookup by file_unique_id alone finds it first.
const rows = [
  { fileUniqueId: 'u1', stickerSet: INLINE },
  { fileUniqueId: 'u1', stickerSet: REGULAR }
].map((row) => ({ ...row, getFileId: () => `file_${row.stickerSet._id}`, save: async function () { this.saved = true } }))

const makeCtx = (callback) => {
  const deleted = []
  const toasts = []
  const ctx = {
    from: { id: 42 },
    chat: { id: 42, type: 'private' },
    options: { username: 'bot' },
    session: { userInfo: { id: 'me', _id: 'me' } },
    i18n: { t: (key) => key },
    callbackQuery: callback,
    match: callback.data.match(/^(delete_offer|delete_sticker):(.+)$/),
    db: {
      Sticker: {
        findOne: (query) => ({
          sort () { return this },
          populate: async () => rows.find((row) => row.fileUniqueId === query.fileUniqueId &&
            (!query.stickerSet || row.stickerSet._id === query.stickerSet)) || null
        })
      },
      StickerSet: {
        findOne: (query) => ({ select: async () => [REGULAR, INLINE].find((p) => p.name === query.name) || null }),
        findById: () => ({ select: () => ({ lean: async () => null }) }),
        exists: async () => false,
        contentChanged: async () => {}
      }
    },
    tg: { getStickerSet: async () => ({ stickers: [] }) },
    deleteStickerFromSet: async (fileId) => { deleted.push(fileId) },
    answerCbQuery: async (text) => { toasts.push(text) },
    editMessageText: async () => true,
    editMessageReplyMarkup: async () => true
  }
  return { ctx, deleted, toasts }
}

const offerUnder = (sticker) => ({
  data: `delete_offer:${sticker.file_unique_id}`,
  message: { message_id: 9, reply_to_message: { message_id: 8, sticker } }
})

;(async () => {
  console.log('\nexpiry offers\n')

  await test('delete offer: deletes from the pack the replied-to sticker is in, not the other row', async () => {
    const { ctx, deleted } = makeCtx(offerUnder({ file_unique_id: 'u1', file_id: 'tg', set_name: 'cats_by_bot' }))
    await handleDeleteSticker.offer(ctx)
    assert.deepStrictEqual(deleted, ['file_reg'])
    assert.ok(rows[1].saved, 'the regular pack row is marked deleted')
    assert.ok(!rows[0].saved, 'the inline row is left alone')
  })

  await test('delete offer: a sticker of a pack the bot does not know is not found', async () => {
    const { ctx, deleted, toasts } = makeCtx(offerUnder({ file_unique_id: 'u1', file_id: 'tg', set_name: 'other_by_bot' }))
    await handleDeleteSticker.offer(ctx)
    assert.deepStrictEqual(deleted, [])
    assert.deepStrictEqual(toasts, ['callback.sticker.error.not_found'])
  })

  await test('delete offer: someone else\'s pack is refused', async () => {
    const theirs = { _id: 'th', name: 'dogs_by_bot', title: 'Dogs', owner: 'them', editors: [] }
    const { ctx, deleted, toasts } = makeCtx(offerUnder({ file_unique_id: 'u2', file_id: 'tg', set_name: 'dogs_by_bot' }))
    ctx.db.StickerSet.findOne = (query) => ({ select: async () => (query.name === theirs.name ? theirs : null) })
    ctx.db.Sticker.findOne = () => ({ sort () { return this }, populate: async () => ({ fileUniqueId: 'u2', stickerSet: theirs }) })
    await handleDeleteSticker.offer(ctx)
    assert.deepStrictEqual(deleted, [])
    assert.ok(toasts[0] === 'callback.sticker.error.not_found' || toasts[0] === 'coedit.no_rights')
  })

  await test('delete offer: without the replied-to sticker nothing is deleted', async () => {
    const { ctx, deleted, toasts } = makeCtx({ data: 'delete_offer:u1', message: { message_id: 9 } })
    await handleDeleteSticker.offer(ctx)
    assert.deepStrictEqual(deleted, [])
    assert.deepStrictEqual(toasts, ['callback.sticker.error.not_found'])
  })

  await test('clear offer: the replied-to photo gone, the session\'s last photo is not used', async () => {
    const toasts = []
    const ctx = {
      session: { scene: { clearSource: { fileId: 'B', fileUniqueId: 'b', replyToMessageId: 3 } } },
      i18n: { t: (key) => key },
      callbackQuery: { data: 'clear_offer', message: { message_id: 9, reply_to_message: null } },
      answerCbQuery: async (text) => { toasts.push(text) },
      editMessageReplyMarkup: async () => true,
      telegram: { getFileLink: async () => { throw new Error('must not download anything') } }
    }
    await photoClear.fromOffer(ctx)
    assert.deepStrictEqual(toasts, ['scenes.stale'])
  })

  await test('round offer: the video gone, a stale toast; an old query does not throw', async () => {
    const videoRound = require('../scenes/video-round')
    const toasts = []
    const ctx = {
      i18n: { t: (key) => key },
      callbackQuery: { data: 'round_make', message: { message_id: 9, reply_to_message: null } },
      answerCbQuery: async (text) => { toasts.push(text); throw new Error('query is too old') },
      editMessageReplyMarkup: async () => true
    }
    await videoRound.fromReply(ctx)
    assert.deepStrictEqual(toasts, ['scenes.stale'])
  })

  await test('routing: the offers are behind the scene guard, not stage actions', () => {
    const scenesSrc = fs.readFileSync(path.resolve(__dirname, '../scenes/index.js'), 'utf8')
    const commandsSrc = fs.readFileSync(path.resolve(__dirname, '../bot/commands.js'), 'utf8')
    assert.ok(!/stage\.action\(['"]round_make/.test(scenesSrc), 'round_make must not run before the guard')
    assert.ok(/privateMessage\.action\(\/\^round_make\$\//.test(commandsSrc))
    assert.ok(/privateMessage\.action\(\/\^clear_offer\$\//.test(commandsSrc))
    assert.ok(/privateMessage\.action\(\/\^\(delete_offer\):\(\.\+\)\$\//.test(commandsSrc))
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
  console.log('expiry offers test OK')
  process.exit(0)
})()
