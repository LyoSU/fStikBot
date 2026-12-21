// What a person sees of a video: 👀 while it converts, "took the first 4 s of
// 12", an emoji sent next going to it; and the retry button after a failed
// background removal. No network, no DB.
process.env.REDIS_HOST = ''
process.env.BOT_TOKEN = '1:test'

const assert = require('assert')
const fs = require('fs')
const path = require('path')
const yaml = require('js-yaml')

const stub = (file, exports) => {
  const id = require.resolve(file)
  require.cache[id] = { id, filename: id, loaded: true, exports }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const reactions = []
const sent = []
stub('../utils/telegram', {
  callApi: async (method, data) => {
    await sleep(5)
    reactions.push(data.reaction[0]?.emoji || null)
  },
  getStickerSet: async () => ({ stickers: [] }),
  sendMessage: async (chat, text) => { sent.push(text) }
})
stub('../database', { db: { StickerSet: { findById: async () => ({ _id: 'p', name: 'p_by_bot', create: true, owner: 'u' }) } } })
stub('../utils/metrics', { track () {} })
stub('../utils/coedit', { track () {}, canStillAdd: async () => true })
let job = null
let outcome = null
stub('../utils/queues', { convertQueue: { on () {}, client: { set: async () => 'OK' } }, removebgQueue: {} })
stub('../utils/queue-job', { runQueueJob: async (queue, data) => { job = data; return outcome } })
stub('../utils/sticker-upload', {
  uploadSticker: async () => ({ ok: { title: 'P', link: 'https://t.me/x', stickerInfo: {}, sticker: { _id: 'VIDEO', fileUniqueId: 'uid' } } })
})

const mark = require('../utils/converting-mark')
const sessions = require('../bot/session-store')
const { handleConvertCompleted } = require('../utils/convert-results')
const photoClear = require('../scenes/photo-clear')

let failed = 0
const test = async (name, fn) => {
  reactions.length = 0
  sent.length = 0
  try {
    await fn()
    console.log(`  PASS  ${name}`)
  } catch (err) {
    failed++
    console.log(`  FAIL  ${name}\n        ${err.stack}`)
  }
}

const input = { chatId: 1, replyToMessageId: 5 }

;(async () => {
  await test('👀: put on a slow video, taken off when it is done', async () => {
    mark.start(1, input, 10)
    await sleep(40)
    assert.deepStrictEqual(reactions, ['👀'])
    await mark.end(1, input, true)
    assert.deepStrictEqual(reactions, ['👀', null])
  })
  await test('👀: a quick video gets no reaction calls at all', async () => {
    mark.start(2, input, 30)
    await mark.end(2, input, true)
    await sleep(50)
    assert.deepStrictEqual(reactions, [])
  })
  await test('👀: done while the mark is on its way, it is still taken off last', async () => {
    mark.start(3, input, 5)
    await sleep(7)
    await mark.end(3, input, true)
    assert.deepStrictEqual(reactions, ['👀', null])
  })
  await test('👀: after a restart it is taken off by whoever answers; the other process leaves it', async () => {
    await mark.end(4, input, false)
    assert.deepStrictEqual(reactions, [])
    await mark.end(4, input, true)
    assert.deepStrictEqual(reactions, [null])
  })
  await test('👀: not under a queue message', async () => {
    mark.start(5, { ...input, convertingMessageId: 9 }, 1)
    await sleep(15)
    assert.deepStrictEqual(reactions, [])
  })

  const convert = (extra) => handleConvertCompleted(10, JSON.stringify({
    content: 'AAAA',
    metadata: {},
    input: { ...input, userId: 1, actor: { id: 1 }, locale: 'uk', stickerSet: { _id: 'p' }, stickerExtra: {}, stickerFile: {}, showResult: true, ...extra }
  }))

  await test('a cut video says how much was taken, a whole one does not', async () => {
    await convert({ trimmed: { kept: 4, total: 12 } })
    await convert({ trimmed: null })
    assert.ok(sent[0].endsWith('\n✂️ Взято перші 4 с із 12.'), sent[0])
    assert.ok(!sent[1].includes('✂️'), sent[1])
  })

  await test('a finished video becomes the sticker the next emoji is for', async () => {
    assert.strictEqual(sessions.peekSession(1, 1), undefined, 'no session is made up')
    let session
    const ctx = { from: { id: 1 }, chat: { id: 1 } }
    await sessions.sessionMiddleware()(ctx, async () => {
      session = ctx.session
      session.previousSticker = { id: 'PHOTO', own: true, at: 1 }
    })
    await convert()
    assert.strictEqual(session.previousSticker.id, 'VIDEO')
    assert.strictEqual(sessions.peekSession(1, 1).previousSticker.id, 'VIDEO')
  })

  await test('/clear: a timeout offers one tap to try the same photo and model again', async () => {
    const replies = []
    let cleared = 0
    const photo = { message_id: 3, photo: [{ file_id: 'F', file_unique_id: 'U' }] }
    const ctx = {
      from: { id: 1 },
      session: {},
      match: [null, '1'],
      i18n: { t: (key) => key, locale: () => 'en' },
      telegram: { getFileLink: async () => 'https://x/f' },
      callbackQuery: { message: { text: 'timeout', reply_to_message: photo } },
      answerCbQuery: async () => {},
      editMessageReplyMarkup: async () => { cleared++ },
      replyWithChatAction: async () => {},
      replyWithHTML: async (text, extra) => { replies.push({ text, extra }) }
    }
    outcome = { error: 'timeout' }
    await photoClear.retry(ctx)
    assert.strictEqual(job.model, 'silueta')
    assert.strictEqual(replies[0].text, 'scenes.photoClear.error_timeout')
    assert.strictEqual(replies[0].extra.reply_to_message_id, 3)
    assert.strictEqual(replies[0].extra.reply_markup.inline_keyboard[0][0].callback_data, 'clear_retry:1')
    assert.strictEqual(cleared, 1, 'the tapped error loses its button')
    ctx.callbackQuery.message = { document: {}, reply_to_message: photo }
    await photoClear.retry(ctx)
    assert.strictEqual(cleared, 1, 'a result keeps its buttons')
  })

  await test('the new texts are in every locale, with their numbers', async () => {
    const dir = path.join(__dirname, '../locales')
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.yaml'))) {
      const lang = yaml.load(fs.readFileSync(path.join(dir, file), 'utf8'))
      const kept = '$' + '{kept}'
      const total = '$' + '{total}'
      assert.ok(lang.sticker.add.ok_trimmed.includes(kept) && lang.sticker.add.ok_trimmed.includes(total), file)
      assert.ok(lang.scenes.photoClear.again, file)
    }
  })

  if (failed) process.exit(1)
  console.log('video-feedback test OK')
  process.exit(0)
})()
