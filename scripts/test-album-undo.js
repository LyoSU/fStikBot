// "Undo" under an album's summary: one tap takes out what the album added,
// its videos still converting stay out, an old button says so; and videos are
// counted in the summary instead of a message each. Real handlers
// over a fake Redis, database and Telegram.
process.env.REDIS_HOST = ''
process.env.BOT_TOKEN = '1:test'
process.env.ALBUM_VIDEO_WAIT_MS = '30'
const assert = require('assert')

const stub = (file, exports) => {
  const id = require.resolve(file)
  require.cache[id] = { id, filename: id, loaded: true, exports }
}

const redisData = new Map()
const redis = {
  status: 'ready',
  sadd: async (key, ...members) => { redisData.set(key, new Set([...(redisData.get(key) || []), ...members])) },
  expire: async (key, seconds) => { assert.ok(seconds > 0) },
  smembers: async (key) => [...(redisData.get(key) || [])],
  set: async (key, value) => { redisData.set(key, value); return 'OK' },
  exists: async (key) => (redisData.has(key) ? 1 : 0)
}
stub('../utils/queues', { convertQueue: { on () {}, client: redis }, removebgQueue: {} })

const pack = { _id: 'p1', id: 'p1', name: 'p1_by_bot', title: 'Pack', packType: 'regular', owner: 'u1', create: true }
const rows = new Map()
const row = (id) => {
  const doc = { _id: id, fileUniqueId: `uid_${id}`, stickerSet: pack, deleted: false, getFileId: () => `file_${id}`, save: async () => {} }
  rows.set(id, doc)
  return doc
}
const db = {
  Sticker: {
    findLiveBySource: async () => null,
    countDocuments: async () => 0,
    find: ({ _id, deleted }) => ({ select: async () => [...rows.values()].filter((r) => _id.$in.includes(r._id) && r.deleted === deleted) }),
    findOne: (query) => ({ sort () { return this }, populate: async () => rows.get(query._id) }),
    findById: (id) => ({ populate: async () => rows.get(id) })
  },
  StickerSet: { updateOne: async () => {}, exists: async () => false, findById: async () => pack, contentChanged: async () => {} }
}
stub('../database', { db })

const workerSaid = []
let uploads = 0
stub('../utils/telegram', {
  callApi: async () => {},
  getStickerSet: async () => ({ stickers: [] }),
  sendMessage: async (chat, text) => { workerSaid.push(text) }
})
stub('../utils/sticker-upload', {
  uploadSticker: async () => { uploads++; return { ok: { title: 'Pack', link: 'l', stickerInfo: {}, sticker: row('video') } } }
})

const utils = require('../utils')
let results = []
const options = []
utils.addSticker = async (ctx, file, set, show, opts) => { options.push(opts); return results.shift() }
const { _test: { addItems } } = require('../handlers/sticker')
const undo = require('../handlers/album-undo')
const { handleConvertCompleted } = require('../utils/convert-results')

const added = (id) => ({ ok: { title: 'Pack', link: 'l', stickerInfo: {}, sticker: row(id) } })

const makeCtx = () => {
  const log = { gone: [], marks: [], replies: [], edits: [], markups: [], toasts: [], deleted: [] }
  return {
    log,
    refuse: null,
    chat: { id: 1, type: 'private' },
    from: { id: 1 },
    options: { username: 'bot' },
    config: { charTitleMax: 64 },
    i18n: { t: (key, vars) => (/album_(done|conv|trim|fail)/.test(key) ? `${key}${JSON.stringify(vars)}` : key), locale: () => 'en' },
    session: { userInfo: { id: 'u1', _id: 'u1', stickerSet: pack } },
    db,
    tg: { getStickerSet: async () => ({ stickers: [] }) },
    telegram: {
      callApi: async (method, data) => { if (method === 'setMessageReaction') log.marks.push([data.message_id, data.reaction[0]?.emoji]) },
      getStickerSet: async () => null,
      sendChatAction: async () => {},
      deleteMessage: async (chat, id) => { log.gone.push(id) },
      editMessageText: async () => {}
    },
    replyWithHTML: async (text, extra) => { log.replies.push({ text, extra }); return { message_id: 100 + log.replies.length } },
    reply: async (text) => { log.replies.push({ text }) },
    replyWithChatAction: async () => {},
    answerCbQuery: async (text) => { if (text) log.toasts.push(text) },
    editMessageReplyMarkup: async (markup) => { log.markups.push(markup) },
    editMessageText: async (text, extra) => { log.edits.push({ text, extra }) },
    async deleteStickerFromSet (fileId) {
      if (fileId === this.refuse) throw Object.assign(new Error('x'), { code: 400, description: 'Bad Request: SOMETHING_ELSE' })
      log.deleted.push(fileId)
    }
  }
}

const dataOf = (markup) => markup.inline_keyboard.flat().map((b) => b.callback_data).filter(Boolean)

// Sends an album; gives its summary message.
const send = async (ctx, outcomes, extra) => {
  results = [...outcomes]
  await addItems(ctx, pack, outcomes.map((_, i) => ({
    file: { file_id: `f${i}`, file_unique_id: `u${Math.random()}`, stickerType: 'photo' }, messageId: i + 1, replyTo: i + 1
  })), extra)
  return ctx.log.replies.find((r) => r.text.startsWith('sticker.add.album_done'))
}
const tap = async (ctx, markup) => {
  const data = dataOf(markup).find((d) => d.startsWith('album_undo:'))
  ctx.callbackQuery = { data, message: { message_id: 9, reply_markup: markup } }
  ctx.match = data.match(/^album_undo:([0-9a-f]{16})$/)
  assert.ok(ctx.match, 'the button fits its route')
  await undo(ctx)
}
const convert = (albumId, { content = 'AAAA', ...extra } = {}) => handleConvertCompleted(1, JSON.stringify({
  content,
  metadata: {},
  input: { chatId: 1, userId: 1, actor: { id: 1 }, stickerSet: pack, stickerExtra: {}, stickerFile: {}, showResult: true, albumId, replyToMessageId: 2, ...extra }
}))

let failed = 0
const test = async (name, fn) => {
  rows.clear()
  workerSaid.length = 0
  options.length = 0
  uploads = 0
  try {
    await fn()
    console.log(`  PASS  ${name}`)
  } catch (err) {
    failed++
    console.log(`  FAIL  ${name}\n        ${err.stack}`)
  }
}

;(async () => {
  await test('one tap takes out exactly what the album added', async () => {
    const other = row('older')
    const ctx = makeCtx()
    const summary = await send(ctx, [added('a'), { error: { i18nKey: 'sticker.add.error.invalid_file' } }, added('b')])
    await tap(ctx, summary.extra.reply_markup)
    assert.deepStrictEqual(ctx.log.deleted, ['file_a', 'file_b'])
    assert.ok(rows.get('a').deleted && rows.get('b').deleted && !other.deleted)
    assert.strictEqual(ctx.log.edits[0].text, 'sticker.add.album_undo.done')
    assert.deepStrictEqual(dataOf(ctx.log.edits[0].extra.reply_markup), [], 'no second Undo')
    assert.strictEqual(ctx.log.markups.length, 1, 'the button goes before the work starts')
  })

  await test('a video still converting stays out, without a word', async () => {
    const ctx = makeCtx()
    const summary = await send(ctx, [added('a'), { wait: true }])
    await tap(ctx, summary.extra.reply_markup)
    await convert(options[0].albumId)
    assert.strictEqual(uploads, 0)
    assert.deepStrictEqual(workerSaid, [])
  })

  await test('a video that landed after the summary is taken out too', async () => {
    const ctx = makeCtx()
    const summary = await send(ctx, [added('a'), { wait: true }])
    await convert(options[0].albumId)
    assert.strictEqual(uploads, 1)
    await tap(ctx, summary.extra.reply_markup)
    assert.deepStrictEqual(ctx.log.deleted, ['file_a', 'file_video'])
  })

  await test('one sticker refused: the button stays, the next tap takes only that one', async () => {
    const ctx = makeCtx()
    const summary = await send(ctx, [added('a'), added('b')])
    ctx.refuse = 'file_a'
    await tap(ctx, summary.extra.reply_markup)
    assert.strictEqual(ctx.log.edits[0].text, 'sticker.add.album_undo.left')
    ctx.refuse = null
    ctx.log.deleted.length = 0
    await tap(ctx, ctx.log.edits[0].extra.reply_markup)
    assert.deepStrictEqual(ctx.log.deleted, ['file_a'])
    assert.strictEqual(ctx.log.edits[1].text, 'sticker.add.album_undo.done')
  })

  await test('an old button says so and goes; an unreachable Redis keeps it', async () => {
    const ctx = makeCtx()
    const summary = await send(ctx, [added('a'), added('b')])
    redis.status = 'reconnecting'
    await tap(ctx, summary.extra.reply_markup)
    redis.status = 'ready'
    assert.deepStrictEqual([ctx.log.toasts, ctx.log.markups], [['error.unknown'], []])
    redisData.clear()
    await tap(ctx, summary.extra.reply_markup)
    assert.strictEqual(ctx.log.toasts[1], 'sticker.add.album_undo.expired')
    assert.strictEqual(ctx.log.markups.length, 1)
    assert.deepStrictEqual(ctx.log.deleted, [])
  })

  const summaries = (ctx) => ctx.log.replies.filter((r) => r.text.startsWith('sticker.add.album_done'))

  await test('videos ready in time: one summary counts them, no message each', async () => {
    const ctx = makeCtx()
    const sending = send(ctx, [added('a'), { wait: true }, { wait: true }])
    await new Promise((resolve) => setTimeout(resolve, 10))
    await convert(options[1].albumId, { trimmed: { kept: 4, total: 12 } })
    await convert(options[2].albumId, { content: null, replyToMessageId: 3 })
    const summary = await sending
    assert.ok(summary.text.includes('"added":2,"total":3'), summary.text)
    assert.ok(summary.text.includes('album_trimmed{"kept":4}'), summary.text)
    assert.ok(summary.text.includes('album_failed{"count":1}'), summary.text)
    assert.ok(!summary.text.includes('album_converting'))
    assert.deepStrictEqual(ctx.log.marks.filter(([, emoji]) => emoji), [[3, '🤷']])
    assert.deepStrictEqual(workerSaid, [])
    assert.strictEqual(summaries(ctx).length, 1)
  })

  await test('slower videos: the final summary replaces the first, once, after the last of them', async () => {
    const ctx = makeCtx()
    await send(ctx, [added('a'), { wait: true }, { wait: true }])
    assert.ok(summaries(ctx)[0].text.includes('album_converting{"count":2}'))
    const [, first] = ctx.log.replies.map((r, i) => 101 + i)
    await convert(options[1].albumId)
    assert.strictEqual(summaries(ctx).length, 1, 'not for each video')
    await convert(options[2].albumId, { replyToMessageId: 3 })
    assert.strictEqual(summaries(ctx).length, 2)
    assert.ok(summaries(ctx)[1].text.includes('"added":3,"total":3'))
    assert.ok(!summaries(ctx)[1].text.includes('album_converting'))
    assert.strictEqual(ctx.log.gone[ctx.log.gone.length - 1], first, 'the first summary is gone')
    assert.deepStrictEqual(workerSaid, [])
  })

  await test('an album this process does not know (a restart): the video answers for itself', async () => {
    await convert('0123456789abcdef')
    assert.strictEqual(workerSaid.length, 1)
  })

  await test('no button when nothing was added, for a pack just made, or without Redis', async () => {
    const bad = { error: { i18nKey: 'sticker.add.error.invalid_file' } }
    const none = await send(makeCtx(), [bad, bad])
    const fresh = await send(makeCtx(), [added('a'), added('b')], { created: {} })
    redis.status = 'end'
    const offline = await send(makeCtx(), [added('a'), added('b')])
    redis.status = 'ready'
    for (const { extra } of [none, fresh, offline]) {
      assert.ok(!dataOf(extra.reply_markup).some((d) => d.startsWith('album_undo')))
    }
  })

  if (failed) process.exit(1)
  console.log('album-undo test OK')
  process.exit(0)
})()
