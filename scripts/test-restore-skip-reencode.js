// Restore of a video sticker (handlers/sticker-restore.js) uploads its bytes
// as they are (skip_reencode). addSticker used to swap the file for the
// "original" found by file_unique_id: for a sticker copied from another fStik
// pack that was the other pack's raw mp4 source, and Telegram answered
// "file is too big", shown as "something went wrong" (prod 2026-12-11).
// No network, no DB.

process.env.BOT_TOKEN = process.env.BOT_TOKEN || '1:test'
const assert = require('assert')
const fs = require('fs')
const path = require('path')
const yaml = require('js-yaml')
const { matchTelegramErrorReason, reasonKey } = require('../utils/telegram-error')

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
    console.log(`        ${error.stack}`)
  }
}

// Stops addSticker at its getStickerSet, after the original lookup.
const STOP = Object.assign(new Error('stop'), { description: 'stop' })

const addCtx = (lookups) => ({
  from: { id: 1 },
  session: { userInfo: { _id: 'u1' } },
  i18n: { locale: () => 'en', t: (key) => key },
  db: {
    Sticker: {
      findOne: async (query) => {
        lookups.push(query)
        return {
          hasOriginal: () => true,
          getOriginalFileId: () => 'RAW_MP4',
          getOriginalFileUniqueId: () => 'RAW_UID',
          getOriginalStickerType: () => 'video'
        }
      }
    }
  },
  telegram: { getStickerSet: async () => { throw STOP } }
})

const stickerSet = { _id: 's1', name: 'p_by_bot', title: 'p', ownerTelegramId: 1, packType: 'regular' }

;(async () => {
  const addSticker = require('../utils/add-sticker')

  await test('skip_reencode keeps the file it was given: no original lookup', async () => {
    const lookups = []
    const result = await addSticker(addCtx(lookups), {
      file_id: 'STICKER_WEBM', file_unique_id: 'SRC_UID', is_video: true, skip_reencode: true
    }, stickerSet, true)
    assert.strictEqual(result.error?.telegram, STOP)
    assert.deepStrictEqual(lookups, [])
  })

  await test('a plain add still goes to the original', async () => {
    const lookups = []
    await addSticker(addCtx(lookups), { file_id: 'F', file_unique_id: 'SRC_UID' }, stickerSet, true)
    assert.deepStrictEqual(lookups, [{ fileUniqueId: 'SRC_UID' }])
  })

  await test('"file is too big" has its own reason and a text in every locale', async () => {
    const reason = matchTelegramErrorReason({ code: 400, description: 'Bad Request: file is too big' })
    assert.strictEqual(reason, 'file_too_big')
    const key = reasonKey(reason)
    const dir = path.join(__dirname, '../locales')
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.yaml'))) {
      const lang = yaml.load(fs.readFileSync(path.join(dir, file), 'utf8'))
      const text = key.split('.').reduce((node, part) => node?.[part], lang)
      assert.ok(typeof text === 'string' && text.length > 0, `${file}: ${key}`)
    }
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})()
