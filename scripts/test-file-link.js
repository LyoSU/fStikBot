// fileLinkForAdd (utils/file-link.js): one more getFile after Telegram's
// "wrong file_id or the file is temporarily unavailable", a log line with
// what the file was when it stays refused, nothing extra for other errors.

const assert = require('assert')
const { fileLinkForAdd, isFileUnavailable } = require('../utils/file-link')
const { matchTelegramErrorReason } = require('../utils/telegram-error')

let passed = 0
let failed = 0

async function test (name, fn) {
  try {
    await fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (error) {
    failed++
    console.log(`  FAIL  ${name}`)
    console.log(`        ${error.message}`)
  }
}

const unavailable = () => Object.assign(new Error('400: Bad Request: wrong file_id or the file is temporarily unavailable'), {
  code: 400,
  description: 'Bad Request: wrong file_id or the file is temporarily unavailable'
})

const makeCtx = (answers, { setAnswer } = {}) => {
  const calls = []
  return {
    calls,
    message: { date: Math.floor(Date.now() / 1000) - 5 },
    telegram: {
      getFileLink: async () => {
        calls.push('getFile')
        const next = answers.shift()
        if (next instanceof Error) throw next
        return next
      },
      getStickerSet: async () => {
        calls.push('getStickerSet')
        if (setAnswer instanceof Error) throw setAnswer
        return setAnswer
      }
    }
  }
}

// Captures the JSON log lines fileLinkForAdd writes.
const captureWarn = async (fn) => {
  const lines = []
  const original = console.warn
  console.warn = (line) => lines.push(line)
  try { await fn() } finally { console.warn = original }
  return lines.map((line) => JSON.parse(line))
}

;(async () => {
  await test('the error is recognised and maps to its own reason', () => {
    assert.ok(isFileUnavailable(unavailable()))
    assert.strictEqual(matchTelegramErrorReason(unavailable()), 'file_unavailable')
  })

  await test('a second getFile that works returns the link, nothing logged', async () => {
    const ctx = makeCtx([unavailable(), 'https://file/ok.webp'])
    let result
    const lines = await captureWarn(async () => { result = await fileLinkForAdd(ctx, { file_id: 'x', width: 512 }, { retryAfterMs: 1 }) })
    assert.strictEqual(result, 'https://file/ok.webp')
    assert.deepStrictEqual(ctx.calls, ['getFile', 'getFile'])
    assert.strictEqual(lines.length, 0)
  })

  await test('refused twice: the error comes back and one line says what the file was', async () => {
    const gone = Object.assign(new Error('STICKERSET_INVALID'), { code: 400, description: 'Bad Request: STICKERSET_INVALID' })
    const ctx = makeCtx([unavailable(), unavailable()], { setAnswer: gone })
    let result
    const lines = await captureWarn(async () => {
      result = await fileLinkForAdd(ctx, { file_id: 'x', set_name: 'cats_by_bot', type: 'regular', file_size: 20480 }, { retryAfterMs: 1 })
    })
    assert.ok(isFileUnavailable(result.error.telegram))
    assert.strictEqual(lines.length, 1)
    assert.strictEqual(lines[0].kind, 'file_unavailable')
    assert.strictEqual(lines[0].input, 'sticker')
    assert.strictEqual(lines[0].packGone, true)
    assert.strictEqual(lines[0].sizeKb, 20)
    assert.ok(lines[0].ageS >= 5)
    assert.ok(!JSON.stringify(lines[0]).includes('cats_by_bot'), 'no pack name in the log')
  })

  await test('any other error is returned at once, without a second try', async () => {
    const other = Object.assign(new Error('file is too big'), { code: 400, description: 'Bad Request: file is too big' })
    const ctx = makeCtx([other])
    const result = await fileLinkForAdd(ctx, { file_id: 'x' }, { retryAfterMs: 1 })
    assert.strictEqual(result.error.telegram, other)
    assert.deepStrictEqual(ctx.calls, ['getFile'])
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})()
