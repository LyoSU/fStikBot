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
      Sticker: { findOne: () => ({ sort: () => ({ populate: async () => stickerDoc }) }) },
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

  // Telegram says STICKERSET_INVALID to a file_id of the pack the sticker
  // was taken from (test bot, 2026-12-08); this pack's own copy deletes.
  await test('STICKERSET_INVALID while the pack opens: retried with the pack\'s own file_id', async () => {
    const { ctx, stickerDoc } = makeCtx(null)
    const tried = []
    ctx.deleteStickerFromSet = async (fileId) => {
      tried.push(fileId)
      if (fileId !== 'own_file') throw telegramError('STICKERSET_INVALID')
    }
    ctx.tg.getStickerSet = async () => ({ stickers: [{ file_unique_id: 'other', file_id: 'x' }, { file_unique_id: 'uid', file_id: 'own_file' }] })
    const result = await deleteSticker(ctx, 'uid')
    assert.ok(result.ok, `expected ok, got ${JSON.stringify(result)}`)
    assert.deepStrictEqual(tried, ['file_uid', 'own_file'])
    assert.strictEqual(stickerDoc.deleted, true)
  })

  await test('STICKERSET_INVALID while the pack opens without the sticker: counts as deleted', async () => {
    const { ctx, stickerDoc } = makeCtx(telegramError('STICKERSET_INVALID'))
    const updates = []
    ctx.db.StickerSet.updateOne = async (...args) => { updates.push(args) }
    const result = await deleteSticker(ctx, 'uid')
    assert.ok(result.ok)
    assert.strictEqual(stickerDoc.deleted, true)
    assert.strictEqual(updates.length, 0)
  })

  // The pack lists the sticker under the file_id that was just refused, and
  // MTProto says the pack is there: the same call may go through a moment later.
  await test('STICKERSET_INVALID to the pack\'s own file_id: resent after a pause', async () => {
    const { ctx, stickerDoc } = makeCtx(null)
    const tried = []
    const pauses = []
    ctx.deleteStickerFromSet = async (fileId) => {
      tried.push(fileId)
      if (tried.length < 3) throw telegramError('STICKERSET_INVALID')
    }
    ctx.tg.getStickerSet = async () => ({ stickers: [{ file_unique_id: 'uid', file_id: 'file_uid', set_name: 'own_by_bot' }] })
    const result = await deleteSticker(ctx, 'uid', undefined, { pause: async (ms) => { pauses.push(ms) }, setExists: async () => true })
    assert.ok(result.ok, `expected ok, got ${JSON.stringify(result)}`)
    assert.deepStrictEqual(tried, ['file_uid', 'file_uid', 'file_uid'])
    assert.deepStrictEqual(pauses, [2000, 2000])
    assert.strictEqual(stickerDoc.deleted, true)
  })

  // Test bot 2026-12-09: a pack deleted outside the Bot API is listed by
  // getStickerSet for 15 more minutes while every write gets STICKERSET_INVALID.
  await test('STICKERSET_INVALID, the Bot API still lists the pack, MTProto says it is gone: pack marked deleted, no resend', async () => {
    const { ctx, stickerDoc } = makeCtx(null)
    const updates = []
    const pauses = []
    const asked = []
    let sent = 0
    ctx.deleteStickerFromSet = async () => { sent++; throw telegramError('STICKERSET_INVALID') }
    ctx.db.StickerSet.updateOne = async (...args) => { updates.push(args) }
    ctx.tg.getStickerSet = async () => ({ stickers: [{ file_unique_id: 'uid', file_id: 'file_uid', set_name: 'own_by_bot' }] })
    const result = await deleteSticker(ctx, 'uid', undefined, {
      pause: async (ms) => { pauses.push(ms) },
      setExists: async (name) => { asked.push(name); return false }
    })
    assert.strictEqual(result.error, t('callback.pack.answerCbQuer.not_found'))
    assert.deepStrictEqual(asked, ['own_by_bot'])
    assert.strictEqual(sent, 1)
    assert.deepStrictEqual(pauses, [])
    assert.strictEqual(updates.length, 1)
    assert.strictEqual(updates[0][1].deleted, true)
    assert.strictEqual(ctx.session.userInfo.stickerSet, null)
    assert.notStrictEqual(stickerDoc.deleted, true)
  })

  await test('the MTProto lookup fails: treated as unknown, the delete is resent', async () => {
    const { ctx, stickerDoc } = makeCtx(null)
    let sent = 0
    ctx.deleteStickerFromSet = async () => { if (sent++ < 1) throw telegramError('STICKERSET_INVALID') }
    ctx.tg.getStickerSet = async () => ({ stickers: [{ file_unique_id: 'uid', file_id: 'file_uid' }] })
    const result = await deleteSticker(ctx, 'uid', undefined, { pause: async () => {}, setExists: async () => { throw new Error('Not connected') } })
    assert.ok(result.ok, `expected ok, got ${JSON.stringify(result)}`)
    assert.strictEqual(sent, 2)
    assert.strictEqual(stickerDoc.deleted, true)
  })

  await test('STICKERSET_INVALID, then the sticker is out of the pack on the next read: counts as deleted', async () => {
    const { ctx, stickerDoc } = makeCtx(telegramError('STICKERSET_INVALID'))
    let reads = 0
    ctx.tg.getStickerSet = async () => ({ stickers: reads++ ? [] : [{ file_unique_id: 'uid', file_id: 'file_uid' }] })
    const result = await deleteSticker(ctx, 'uid', undefined, { pause: async () => {}, setExists: async () => null })
    assert.ok(result.ok, `expected ok, got ${JSON.stringify(result)}`)
    assert.strictEqual(stickerDoc.deleted, true)
  })

  await test('a resend refused for another reason follows that reason', async () => {
    const { ctx, stickerDoc } = makeCtx(null)
    let calls = 0
    ctx.deleteStickerFromSet = async () => { throw telegramError(calls++ ? 'STICKER_ALREADY_DELETED' : 'STICKERSET_INVALID') }
    ctx.tg.getStickerSet = async () => ({ stickers: [{ file_unique_id: 'uid', file_id: 'own_file' }] })
    const result = await deleteSticker(ctx, 'uid', undefined, { pause: async () => {}, setExists: async () => null })
    assert.ok(result.ok, `expected ok, got ${JSON.stringify(result)}`)
    assert.strictEqual(stickerDoc.deleted, true)
  })

  await test('STICKERSET_INVALID on every try, or the pack can\'t be read: generic text, one log line, nothing marked', async () => {
    const cases = [
      [async () => ({ stickers: [{ file_unique_id: 'uid', file_id: 'own_file', set_name: 'own_by_bot' }] }), 'own_file_id_refused', 3],
      [async () => ({ stickers: [{ file_unique_id: 'uid', file_id: 'file_uid', set_name: 'else_by_other' }] }), 'own_file_id_refused', 3],
      [async () => { throw new Error('ETIMEDOUT') }, 'pack_unreadable', 1]
    ]
    for (const [lookup, deleteCase, sends] of cases) {
      const { ctx, stickerDoc } = makeCtx(null)
      const updates = []
      let sent = 0
      ctx.deleteStickerFromSet = async () => { sent++; throw telegramError('STICKERSET_INVALID') }
      ctx.db.StickerSet.updateOne = async (...args) => { updates.push(args) }
      ctx.tg.getStickerSet = lookup
      const lines = []
      const realError = console.error
      console.error = (line) => { lines.push(line) }
      let result
      try {
        result = await deleteSticker(ctx, 'uid', undefined, { pause: async () => {}, setExists: async () => null })
      } finally {
        console.error = realError
      }
      // Not "Pack not found": the pack is there (or can't be told).
      assert.strictEqual(result.error, t('error.unknown'))
      assert.strictEqual(sent, sends)
      assert.strictEqual(updates.length, 0)
      assert.notStrictEqual(stickerDoc.deleted, true)
      assert.strictEqual(ctx.session.userInfo.stickerSet, OWN_PACK)
      assert.strictEqual(lines.length, 1)
      const line = JSON.parse(lines[0])
      assert.strictEqual(line.deleteCase, deleteCase)
      assert.strictEqual(line.where, 'sticker-delete')
      if (deleteCase !== 'pack_unreadable') assert.strictEqual(line.ownSetMatches, lookup === cases[0][0])
      assert.ok(!/own_by_bot|file_uid/.test(lines[0].replace(/"stack":"[^"]*"/, '')), 'no pack name or file_id in the line')
    }
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})()
