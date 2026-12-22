// /mosaic against Telegram's burst limit on sticker writes: the upload waits a
// short cooldown out (in a copy scope), a rollback the limit refuses leaves a
// "Delete mosaic" button instead of silent leftovers, and that button stops at
// the limit and stays for another tap. Also cells that look the same, which
// Telegram merges into one sticker. No network, no DB.
const assert = require('assert')
process.env.BOT_TOKEN = process.env.BOT_TOKEN || '1:test'
const sharp = require('sharp')

// The photo comes from here instead of Telegram.
const downloadPath = require.resolve('../utils/download-file-by-url')
let photo = null
require.cache[downloadPath] = { id: downloadPath, filename: downloadPath, loaded: true, exports: async () => photo }

const mosaic = require('../scenes/mosaic')
const { isInCopyScope } = require('../utils/retry-api')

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

const limited = (seconds) => Object.assign(new Error(`429: Too Many Requests: retry after ${seconds}`), {
  code: 429,
  description: `Too Many Requests: retry after ${seconds}`,
  parameters: { retry_after: seconds }
})

// A pack as Telegram keeps it, with a switchable limit on adds and deletes.
const makeWorld = ({ failAddAt = 0, deleteBudget = Infinity, stranger = false, readFailsAfterAdd = false } = {}) => {
  const world = {
    stickers: [{ file_id: 'old', file_unique_id: 'old-u' }],
    calls: [],
    outsideScope: [],
    replies: [],
    edits: [],
    grids: [],
    contents: new Set(),
    deleteBudget,
    failAddAt,
    adds: 0,
    session: { scene: { mosaic: { packId: 'p1', photoFileId: 'ph' } }, userInfo: { _id: 'u1' } }
  }
  const callApi = async (method, args) => {
    world.calls.push(method)
    if (/Sticker(File|ToSet|FromSet)$/.test(method) && !isInCopyScope()) world.outsideScope.push(method)
    if (method === 'getStickerSet' && readFailsAfterAdd && world.adds > 0) throw new Error('502: Bad Gateway')
    if (method === 'sendMessage') world.grids.push(args)
    if (method === 'getStickerSet') return { name: 'cats_by_TestBot', stickers: world.stickers.slice() }
    if (method === 'uploadStickerFile') return { file_id: args.sticker.source.toString('base64') }
    if (method === 'addStickerToSet') {
      world.adds++
      if (world.adds === world.failAddAt) {
        if (stranger) world.stickers.push({ file_id: 'theirs', file_unique_id: 'theirs-u' })
        throw limited(577)
      }
      // Telegram: a file the pack already has is "ok", and nothing is added.
      if (world.contents.has(args.sticker.sticker)) return true
      world.contents.add(args.sticker.sticker)
      const n = world.adds
      world.stickers.push({ file_id: `cell${n}`, file_unique_id: `cell${n}-u`, custom_emoji_id: `e${n}` })
      return true
    }
    if (method === 'deleteStickerFromSet') {
      if (world.deleteBudget <= 0) throw limited(12)
      world.deleteBudget--
      world.stickers = world.stickers.filter((sticker) => sticker.file_id !== args.sticker)
      return true
    }
    return true
  }
  let nextId = 100
  world.ctx = (callbackQuery) => ({
    from: { id: 1 },
    chat: { id: 1 },
    callbackQuery,
    session: world.session,
    config: { emojiLinkPrefix: 'https://t.me/addemoji/' },
    i18n: { t: (key, vars) => `${key}${vars ? JSON.stringify(vars) : ''}` },
    db: {
      StickerSet: {
        findById: async () => ({ id: 'p1', _id: 'p1', name: 'cats_by_TestBot', owner: 'u1', ownerTelegramId: 5 }),
        contentChanged: async () => {}
      },
      Sticker: { addSticker: async () => {}, updateOne: async () => {} }
    },
    telegram: {
      callApi,
      getFileLink: async () => 'https://x/photo',
      editMessageText: async () => {},
      deleteMessage: async () => {},
      editMessageReplyMarkup: async () => {}
    },
    replyWithHTML: async (text, extra) => { world.replies.push({ text, extra }); return { message_id: nextId++ } },
    answerCbQuery: async () => {},
    editMessageReplyMarkup: async () => {},
    editMessageText: async (text, extra) => { world.edits.push({ text, extra }) }
  })
  return world
}

const dataOf = (extra) => (extra?.reply_markup?.inline_keyboard || []).flat().map((button) => button.callback_data).filter(Boolean)
// What the person was told, without the progress message.
const said = (world) => world.replies.filter((reply) => !reply.text.startsWith('cmd.mosaic.uploading'))
const ids = (world) => world.stickers.map((sticker) => sticker.file_id)
const tapUndo = (world) => mosaic.undo(world.ctx({ data: 'mosaic:undo', message: { message_id: world.session.mosaicUndo?.messageId } }))

async function main () {
  const flat = await sharp({ create: { width: 400, height: 400, channels: 4, background: '#3366cc' } }).png().toBuffer()
  const quarter = (background, left, top) => ({ input: { create: { width: 200, height: 200, channels: 4, background } }, left, top })
  // Four different quarters.
  const varied = await sharp(flat).composite([quarter('#ff0000', 0, 0), quarter('#00ff00', 200, 0), quarter('#ffff00', 0, 200)]).png().toBuffer()
  photo = varied
  console.log('\nmosaic and Telegram\'s write limit\n')

  await test('every cell goes in a copy scope, where a short cooldown is waited out', async () => {
    const world = makeWorld()
    await mosaic._processMosaic(world.ctx(), 2, 2)
    assert.deepStrictEqual(world.outsideScope, [])
    assert.deepStrictEqual(ids(world), ['old', 'cell1', 'cell2', 'cell3', 'cell4'])
    assert.deepStrictEqual(world.session.mosaicUndo.fileIds, ['cell1', 'cell2', 'cell3', 'cell4'])
    assert.ok(world.replies.some((reply) => reply.text.startsWith('cmd.mosaic.done')))
  })

  await test('a long limit on the third cell: the two cells are removed, nothing is left to undo', async () => {
    const world = makeWorld({ failAddAt: 3 })
    await mosaic._processMosaic(world.ctx(), 2, 2)
    assert.deepStrictEqual(ids(world), ['old'])
    assert.deepStrictEqual(world.outsideScope, [])
    assert.deepStrictEqual(said(world).map((reply) => reply.text), ['error.rate_limit_seconds{"seconds":577}'])
    assert.ok(!world.session.mosaicUndo)
  })

  await test('the rollback is refused too: one try, then the cells are named with a Delete button', async () => {
    const world = makeWorld({ failAddAt: 3, deleteBudget: 0 })
    await mosaic._processMosaic(world.ctx(), 2, 2)
    assert.strictEqual(world.calls.filter((method) => method === 'deleteStickerFromSet').length, 1, 'stops at the first refusal')
    assert.deepStrictEqual(said(world).map((reply) => reply.text), ['error.rate_limit_seconds{"seconds":577}', 'cmd.mosaic.partial{"count":2}'])
    assert.deepStrictEqual(dataOf(said(world)[1].extra), ['mosaic:undo'])
    assert.deepStrictEqual(world.session.mosaicUndo.fileIds, ['cell1', 'cell2'])

    // Tapped while the limit is still on: the button stays.
    await tapUndo(world)
    assert.strictEqual(world.edits[0].text, 'cmd.mosaic.undo_wait{"seconds":12}')
    assert.deepStrictEqual(dataOf(world.edits[0].extra), ['mosaic:undo'])
    assert.deepStrictEqual(world.session.mosaicUndo.fileIds, ['cell1', 'cell2'])

    // Tapped again once Telegram lets go.
    world.deleteBudget = Infinity
    await tapUndo(world)
    assert.strictEqual(world.edits[1].text, 'cmd.mosaic.undo_done')
    assert.deepStrictEqual(dataOf(world.edits[1].extra), [])
    assert.deepStrictEqual(ids(world), ['old'])
    assert.strictEqual(world.session.mosaicUndo, null)
  })

  await test('undoing a finished mosaic into the limit keeps the cells it could not delete', async () => {
    const world = makeWorld()
    await mosaic._processMosaic(world.ctx(), 2, 2)
    world.deleteBudget = 3
    await tapUndo(world)
    assert.deepStrictEqual(ids(world), ['old', 'cell4'])
    assert.strictEqual(world.edits[0].text, 'cmd.mosaic.undo_wait{"seconds":12}')
    assert.deepStrictEqual(world.session.mosaicUndo.fileIds, ['cell4'])
    world.deleteBudget = Infinity
    await tapUndo(world)
    assert.deepStrictEqual(ids(world), ['old'])
    assert.strictEqual(world.edits[1].text, 'cmd.mosaic.undo_done')
  })

  await test('someone else added meanwhile: nothing is deleted, and the person is told cells remain', async () => {
    const world = makeWorld({ failAddAt: 3, stranger: true })
    await mosaic._processMosaic(world.ctx(), 2, 2)
    assert.ok(!world.calls.includes('deleteStickerFromSet'))
    assert.deepStrictEqual(said(world).map((reply) => reply.text), ['error.rate_limit_seconds{"seconds":577}', 'cmd.mosaic.undo_failed'])
    assert.ok(!world.session.mosaicUndo)
  })

  const gridIds = (world) => world.grids.map((grid) => grid.entities.map((entity) => entity.custom_emoji_id))

  await test('cells that look the same are uploaded once and repeated in the grid', async () => {
    photo = await sharp(flat).composite([quarter('#ff0000', 200, 0)]).png().toBuffer()
    const world = makeWorld()
    await mosaic._processMosaic(world.ctx(), 2, 2)
    photo = varied
    assert.deepStrictEqual(ids(world), ['old', 'cell1', 'cell2'])
    assert.deepStrictEqual(gridIds(world), [['e1', 'e2', 'e1', 'e1']])
    assert.deepStrictEqual(world.session.mosaicUndo.fileIds, ['cell1', 'cell2'])
  })

  await test('the same photo again: no broken grid, the link still comes, nothing to undo', async () => {
    const world = makeWorld()
    await mosaic._processMosaic(world.ctx(), 2, 2)
    world.session.scene.mosaic = { packId: 'p1', photoFileId: 'ph' }
    world.replies.length = world.grids.length = 0
    await mosaic._processMosaic(world.ctx(), 2, 2)
    assert.deepStrictEqual(world.grids, [])
    const [done] = said(world)
    assert.ok(done.text.startsWith('cmd.mosaic.done'))
    assert.ok(JSON.stringify(done.extra).includes('https://t.me/addemoji/cats_by_TestBot'))
    assert.deepStrictEqual(dataOf(done.extra), [])
    assert.ok(!world.session.mosaicUndo)
  })

  await test('the pack cannot be read after the upload: the link still comes', async () => {
    const world = makeWorld({ readFailsAfterAdd: true })
    await mosaic._processMosaic(world.ctx(), 2, 2)
    assert.deepStrictEqual(world.grids, [])
    assert.ok(said(world)[0].text.startsWith('cmd.mosaic.done'))
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main()
