// A short "wait N seconds" from Telegram is waited out and the add repeated:
// for sent files (utils/rate-wait.js), the restore button and a converted
// video, which used to be lost after all the work. No network, no DB.
process.env.REDIS_HOST = ''
process.env.BOT_TOKEN = '1:test'

const assert = require('assert')

const stub = (path, exports) => {
  const id = require.resolve(path)
  require.cache[id] = { id, filename: id, loaded: true, exports }
}

const limited = (seconds) => ({
  error: {
    telegram: Object.assign(new Error(`429: Too Many Requests: retry after ${seconds}`), {
      code: 429, description: `Too Many Requests: retry after ${seconds}`, parameters: { retry_after: seconds }
    })
  }
})
const OK = { ok: { title: 'P', link: 'l', stickerInfo: { file_unique_id: 'NEW' }, sticker: {} } }

// Real waits would take minutes; the converter's own pause is left as it is
// and gets a one-second limit instead.
const pauses = []
stub('../utils/sleep', async (ms) => { pauses.push(ms) })
stub('../utils/metrics', { track () {} })

let failed = 0
const test = async (name, fn) => {
  try {
    pauses.length = 0
    await fn()
    console.log(`  PASS  ${name}`)
  } catch (err) {
    failed++
    console.log(`  FAIL  ${name}\n        ${err.stack}`)
  }
}

// An add giving these results in turn, the last one for good.
const adds = (...results) => {
  const add = async () => { add.calls++; return results[Math.min(add.calls, results.length) - 1] }
  add.calls = 0
  return add
}

const testHelper = async () => {
  const { withRateWait } = require('../utils/rate-wait')

  await test('waits as long as told, says so, and adds', async () => {
    const add = adds(limited(10), OK)
    const told = []
    assert.strictEqual(await withRateWait(add, { onWait: async (s) => { told.push(s); throw new Error('chat gone') } }), OK)
    assert.deepStrictEqual([told, pauses, add.calls], [[10], [11000], 2])
  })
  await test('told to wait again, waits again', async () => {
    assert.strictEqual(await withRateWait(adds(limited(10), limited(8), OK)), OK)
    assert.deepStrictEqual(pauses, [11000, 9000])
  })
  await test('stops at 90 s in all, and at three repeats', async () => {
    await withRateWait(adds(limited(60), limited(40)))
    assert.deepStrictEqual(pauses, [61000])
    const endless = adds(limited(2))
    assert.ok((await withRateWait(endless)).error)
    assert.strictEqual(endless.calls, 4)
  })
  await test('a long limit, another error and a success are not repeated', async () => {
    for (const result of [limited(2400), { error: { type: 'duplicate' } }, { error: { type: 'unconfirmed' } }, OK]) {
      const add = adds(result)
      assert.strictEqual(await withRateWait(add), result)
      assert.strictEqual(add.calls, 1)
    }
    assert.deepStrictEqual(pauses, [])
  })
}

const testRestore = async () => {
  let addSticker
  stub('../utils', { addSticker: (...args) => addSticker(...args) })
  stub('../utils/takedowns', { takenDown: async () => new Set(), TAKEN_DOWN: { error: { i18nKey: 'x' } } })
  stub('../utils/error-line', { logError () {}, contextOf: () => ({}) })
  const coedit = require('../utils/coedit')
  coedit.allowed = async () => true
  coedit.track = () => {}
  const restore = require('../handlers/sticker-restore')

  const run = async (...results) => {
    addSticker = adds(...results)
    const said = []
    const sticker = {
      _id: 's',
      fileUniqueId: 'OLD',
      deleted: true,
      stickerSet: { _id: `p${Math.random()}`, name: 'p_by_bot', title: 'P', owner: 'u' },
      getFileId: () => 'F',
      getOriginalFileId: () => null,
      getOriginalFileUniqueId: () => null
    }
    await restore({
      from: { id: 1 },
      match: [null, null, 'OLD'],
      callbackQuery: { message: { message_id: 5 } },
      i18n: { t: (key) => key },
      session: { userInfo: { id: 'u' } },
      telegram: { getFile: async () => ({ file_path: 'stickers/a.webp' }) },
      db: { Sticker: { findOne: () => ({ sort: () => ({ populate: async () => sticker }) }), findLiveBySource: async () => null, updateOne: async () => {} } },
      answerCbQuery: async (text) => { said.push(['toast', text]) },
      reply: async (text) => { said.push(['reply', text]) },
      editMessageText: async (text) => { said.push(['edit', text]) }
    })
    return said
  }

  await test('restore: the wait is a toast, then the message says it is back', async () => {
    assert.deepStrictEqual(await run(limited(10), OK), [
      ['toast', 'sticker.add.rate_limit_wait'], ['edit', 'callback.sticker.answerCbQuery.restored']
    ])
  })
  await test('restore: a failure after the wait is a reply, the tap being answered already', async () => {
    assert.deepStrictEqual(await run(limited(10), { error: { type: 'duplicate' } }), [
      ['toast', 'sticker.add.rate_limit_wait'], ['reply', 'sticker.add.error.have_already']
    ])
  })
  await test('restore: a failure without a wait is a toast, as before', async () => {
    assert.deepStrictEqual(await run({ error: { type: 'duplicate' } }), [['toast', 'sticker.add.error.have_already']])
  })
}

const testConverted = async () => {
  let uploadSticker
  const said = []
  stub('../database', { db: { StickerSet: { findById: async () => ({ _id: 'p', name: 'p_by_bot', create: true }) } } })
  stub('../utils/telegram', {
    getStickerSet: async () => ({ stickers: [] }),
    editMessageText: async (chat, id, inline, text) => { said.push(['edit', text]) },
    deleteMessage: async () => { said.push(['delete']) },
    sendMessage: async (chat, text) => { said.push(['send', text]) }
  })
  stub('../utils/queues', { convertQueue: { on () {}, client: { set: async () => 'OK' } } })
  stub('../utils/sticker-upload', { uploadSticker: (...args) => uploadSticker(...args) })
  stub('../utils/i18n', { t: (locale, key) => key })
  stub('../utils/add-sticker-text', (result) => ({ messageText: result.ok ? 'added' : 'failed' }))
  const { handleConvertCompleted, stop } = require('../utils/convert-results')

  const convert = async (...results) => {
    said.length = 0
    uploadSticker = adds(...results)
    await handleConvertCompleted(1, JSON.stringify({
      content: Buffer.from('webm').toString('base64'),
      metadata: {},
      input: { chatId: 1, userId: 1, stickerSet: { _id: 'p' }, stickerExtra: {}, stickerFile: {}, convertingMessageId: 9, showResult: true }
    }))
    return { said, calls: uploadSticker.calls }
  }

  await test('a converted video waits the limit out, telling so in its progress message', async () => {
    const { said, calls } = await convert(limited(1), OK)
    assert.strictEqual(calls, 2)
    assert.deepStrictEqual(said, [['edit', 'sticker.add.rate_limit_wait'], ['delete'], ['send', 'added']])
  })
  await test('a shutdown cuts the wait short and the user is answered', async () => {
    const started = Date.now()
    const work = convert(limited(60), OK)
    setTimeout(stop, 50)
    const { said, calls } = await work
    assert.ok(Date.now() - started < 5000)
    assert.strictEqual(calls, 1)
    assert.deepStrictEqual(said.at(-1), ['send', 'failed'])
  })
}

;(async () => {
  await testHelper()
  await testRestore()
  await testConverted()
  if (failed) process.exit(1)
  console.log('rate-wait test OK')
  process.exit(0)
})()
