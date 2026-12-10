// The probe of the bot-wide upload cooldown (utils/retry-api.js): while the
// cooldown refuses uploads, every Nth one goes to Telegram and the answer is
// logged, so the logs can say whether the cooldown is right. No network.
const assert = require('assert')
process.env.BOT_TOKEN = process.env.BOT_TOKEN || '1:test'
process.env.UPLOAD_PROBE_EVERY = '3'
const Telegram = require('telegraf/telegram')

// The network layer, stubbed before retry-api wraps it.
const sent = []
let respond = () => Promise.resolve({ file_id: 'up' })
Telegram.prototype.callApi = function (method, data) {
  sent.push({ method, user: data.user_id })
  return respond(method, data)
}

const { getUploadCooldownRemaining } = require('../utils/retry-api')
const { getStickerCooldown } = require('../utils/sticker-cooldown')
const tg = new Telegram('fake-token')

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
const upload = (user) => tg.callApi('uploadStickerFile', { user_id: user, sticker_format: 'static', sticker: { source: Buffer.from('png') } })
const outcomeOf = (promise) => promise.then(() => 'ok', (error) => error.code)

// The probe's lines, read off the log.
const lines = []
const realLog = console.log
console.log = (...args) => {
  const text = String(args[0])
  if (text.startsWith('{') && text.includes('"upload_probe"')) lines.push(JSON.parse(text))
  else realLog(...args)
}

async function main () {
  realLog('\nupload cooldown probe\n')

  await test('two scopes limited to the same deadline turn the cooldown on', async () => {
    respond = () => Promise.reject(limited(200))
    assert.strictEqual(await outcomeOf(upload(1)), 429)
    assert.strictEqual(await outcomeOf(upload(2)), 429)
    assert.ok(getUploadCooldownRemaining() > 190)
  })

  await test('two gated uploads are refused without a request, the third goes to Telegram and is logged', async () => {
    respond = () => Promise.resolve({ file_id: 'up' })
    sent.length = 0
    assert.strictEqual(await outcomeOf(upload(11)), 429)
    assert.strictEqual(await outcomeOf(upload(12)), 429)
    assert.strictEqual(sent.length, 0)
    assert.strictEqual(await outcomeOf(upload(13)), 'ok')
    assert.deepStrictEqual(sent, [{ method: 'uploadStickerFile', user: 13 }])
    assert.strictEqual(lines.length, 1)
    assert.strictEqual(lines[0].outcome, 'ok')
    assert.strictEqual(lines[0].method, 'uploadStickerFile')
    assert.ok(lines[0].cooldownLeft > 190)
    // One probe, one upload: the same scope is gated again.
    assert.strictEqual(await outcomeOf(upload(13)), 429)
  })

  await test('a probe Telegram refuses until the same deadline says the limit is bot-wide', async () => {
    lines.length = 0
    respond = () => Promise.reject(limited(getUploadCooldownRemaining()))
    assert.strictEqual(await outcomeOf(upload(21)), 429)
    assert.strictEqual(await outcomeOf(upload(22)), 429)
    assert.strictEqual(lines.length, 1)
    assert.strictEqual(lines[0].outcome, 'limited')
    assert.strictEqual(lines[0].sameDeadline, true)
  })

  await test('the scopes whose 429s are the evidence are never the probe', async () => {
    lines.length = 0
    sent.length = 0
    respond = () => Promise.resolve({ file_id: 'up' })
    for (let i = 0; i < 9; i++) await outcomeOf(tg.callApi('sendDocument', { chat_id: 1, document: { source: Buffer.from('x') } }))
    assert.strictEqual(sent.length, 0)
    assert.strictEqual(lines.length, 0)
  })

  await test('an add\'s pre-check lets the probe through, and its upload then passes the gate', async () => {
    lines.length = 0
    sent.length = 0
    const waits = [31, 32, 33].map((user) => getStickerCooldown(user, { upload: true, probe: true }))
    assert.ok(waits[0] > 0 && waits[1] > 0)
    assert.strictEqual(waits[2], 0)
    assert.strictEqual(await outcomeOf(upload(33)), 'ok')
    assert.strictEqual(lines.length, 1)
    // Asking without an upload at hand takes no probe.
    assert.ok([34, 35, 36, 37].every((user) => getStickerCooldown(user, { upload: true }) > 0))
  })

  console.log = realLog
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main()
