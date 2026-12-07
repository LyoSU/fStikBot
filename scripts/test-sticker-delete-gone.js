// deleteSticker when Telegram says the sticker is already out of the set.
// Prod 2026-12-08: a sticker removed in a Telegram app stays on screen for
// hours (client cache); deleting it through the bot got "something went
// wrong" because only STICKER_INVALID counted as "already gone".
// No network, no DB — ctx is a hand-rolled stub.

const assert = require('assert')
const path = require('path')
const I18n = require('telegraf-i18n')
const { deleteSticker } = require('../handlers/sticker-delete')

const i18n = new I18n({
  directory: path.resolve(__dirname, '../locales'),
  defaultLanguage: 'en'
})
const t = (key) => i18n.t('en', key)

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

const OWN_PACK = { _id: 'own', name: 'own_by_bot', title: 'Mine', owner: 'me' }

const telegramError = (description) => Object.assign(new Error(description), {
  code: 400,
  description: `Bad Request: ${description}`
})

const makeCtx = (deleteError) => {
  const stickerDoc = {
    fileUniqueId: 'uid',
    stickerSet: OWN_PACK,
    getFileId: () => 'file_uid',
    save: async () => { stickerDoc.saved = true }
  }
  const ctx = {
    from: { id: 42 },
    chat: { id: 42, type: 'private' },
    options: { username: 'bot' },
    session: { userInfo: { id: 'me', _id: 'me', stickerSet: OWN_PACK } },
    i18n: { t },
    db: {
      Sticker: { findOne: () => ({ populate: async () => stickerDoc }) },
      StickerSet: {
        findById: () => ({ select: () => ({ lean: async () => null }) }),
        exists: async () => false,
        contentChanged: async () => {}
      }
    },
    tg: { getStickerSet: async () => ({ stickers: [] }) },
    deleteStickerFromSet: async () => { throw deleteError }
  }
  return { ctx, stickerDoc }
}

;(async () => {
  for (const code of ['STICKER_INVALID', 'STICKER_ALREADY_DELETED', 'STICKERSET_NOT_MODIFIED']) {
    await test(`${code} counts as deleted and marks the row`, async () => {
      const { ctx, stickerDoc } = makeCtx(telegramError(code))
      const result = await deleteSticker(ctx, 'uid')
      assert.ok(result.ok, `expected ok, got ${JSON.stringify(result)}`)
      assert.strictEqual(stickerDoc.deleted, true)
      assert.strictEqual(stickerDoc.saved, true)
    })
  }

  await test('any other Telegram error is still an error and leaves the row', async () => {
    const { ctx, stickerDoc } = makeCtx(telegramError('SOMETHING_NEW'))
    const result = await deleteSticker(ctx, 'uid')
    assert.strictEqual(result.error, t('error.unknown'))
    assert.notStrictEqual(stickerDoc.deleted, true)
  })

  await test('STICKERSET_INVALID with the pack gone: marked deleted, unselected, "not found"', async () => {
    const { ctx, stickerDoc } = makeCtx(telegramError('STICKERSET_INVALID'))
    const updates = []
    ctx.db.StickerSet.updateOne = async (query, update) => { updates.push([query, update]) }
    ctx.tg.getStickerSet = async () => { throw telegramError('STICKERSET_INVALID') }
    const result = await deleteSticker(ctx, 'uid')
    assert.strictEqual(result.error, t('callback.pack.answerCbQuer.not_found'))
    assert.strictEqual(updates.length, 1)
    assert.strictEqual(updates[0][1].deleted, true)
    assert.strictEqual(ctx.session.userInfo.stickerSet, null)
    assert.notStrictEqual(stickerDoc.deleted, true)
  })

  await test('STICKERSET_INVALID while the pack still opens: an error, nothing marked', async () => {
    const { ctx } = makeCtx(telegramError('STICKERSET_INVALID'))
    const updates = []
    ctx.db.StickerSet.updateOne = async (...args) => { updates.push(args) }
    const result = await deleteSticker(ctx, 'uid')
    assert.ok(result.error)
    assert.strictEqual(updates.length, 0)
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})()
