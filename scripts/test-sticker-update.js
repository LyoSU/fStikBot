// Unit tests for handlers/sticker-update.js — changing a sticker's emoji by
// sending emoji as text. Runs the handler against a fake ctx; no DB, no Telegram.

const assert = require('assert')
const handler = require('../handlers/sticker-update')

// MTProto's word on whether a pack exists; a test sets it, the default can't say.
let setExists = null
handler._deps.stickerSetExists = async () => setExists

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

const fakeSticker = (id, fileId, extra = {}) => {
  const s = {
    _id: id,
    id,
    fileUniqueId: `u_${id}`,
    deleted: false,
    emojis: '',
    saved: 0,
    getFileId () { return fileId },
    async save () { this.saved++ },
    ...extra
  }
  return s
}

const makeCtx = ({ previousSticker, byId, setStickers, fromDb, callApi, userId = 'owner', pack = { owner: 'owner', editors: [] } }) => {
  const ctx = {
    from: { id: 42 },
    message: { text: '😀', message_id: 1, chat: { id: 7 } },
    session: {
      // The bot always notes when (handlers/sticker.js rememberSticker).
      previousSticker: previousSticker && { at: Date.now(), ...previousSticker },
      userInfo: { _id: userId, stickerSet: { name: 'set_by_bot', inline: false } }
    },
    db: {
      Sticker: {
        async findById () { return byId },
        async findOne () { return fromDb }
      },
      // The caller owns the pack (utils/coedit.js access check); no co-editors,
      // so nothing is written to the activity log.
      StickerSet: {
        findById: () => ({ select: () => ({ lean: async () => pack }) }),
        async exists () { return null },
        // The page's date (contentUpdatedAt, the sitemap's lastmod).
        async contentChanged (pack) { ctx.dated.push(pack) }
      }
    },
    dated: [],
    tg: {
      async getStickerSet () { return { stickers: setStickers } },
      // The 👌 that answers a done change is kept apart from the calls a
      // test counts.
      callApi: async (method, data) => {
        if (method === 'setMessageReaction') return ctx.reactions.push(data.reaction[0].emoji)
        return callApi(method, data)
      }
    },
    reactions: [],
    i18n: { t: (k) => k },
    replies: [],
    async replyWithHTML (text) { this.replies.push(text) }
  }
  return ctx
}

const tgError = (description) => {
  const err = new Error(`400: ${description}`)
  err.code = 400
  err.description = description
  return err
}

;(async () => {
  await test('previousSticker that is already deleted is skipped; last sticker in the set is used instead', async () => {
    const deletedOne = fakeSticker('old', 'file_old', { deleted: true })
    const lastInSet = fakeSticker('last', 'file_last', { createdAt: new Date(Date.now() - 60 * 1000) })
    const calls = []
    const ctx = makeCtx({
      previousSticker: { id: 'old' },
      byId: deletedOne,
      setStickers: [{ file_unique_id: 'u_last' }],
      fromDb: lastInSet,
      callApi: async (method, data) => { calls.push({ method, data }); return true }
    })

    await handler(ctx, async () => { throw new Error('next() must not be called') })

    assert.strictEqual(calls.length, 1)
    assert.strictEqual(calls[0].method, 'setStickerEmojiList')
    assert.strictEqual(calls[0].data.sticker, 'file_last', 'must target the live sticker, not the deleted one')
    assert.strictEqual(ctx.session.previousSticker, null)
    assert.deepStrictEqual(ctx.replies, [])
    assert.deepStrictEqual(ctx.reactions, ['👌'])
    assert.strictEqual(lastInSet.emojis, '😀')
  })

  await test('a remembered sticker from an hour ago is left alone, the message goes on', async () => {
    let passedOn = false
    const ctx = makeCtx({
      previousSticker: { id: 'old', at: Date.now() - 60 * 60 * 1000 },
      byId: fakeSticker('old', 'file_old'),
      setStickers: [],
      callApi: async () => { throw new Error('must not call Telegram') }
    })
    await handler(ctx, async () => { passedOn = true })
    assert.ok(passedOn)
  })

  await test('an emoji replying to "Added" goes to that sticker, not to the last one', async () => {
    const calls = []
    const queries = []
    const ctx = makeCtx({
      previousSticker: { id: 'last' },
      byId: fakeSticker('last', 'file_last'),
      callApi: async (method, data) => { calls.push(data.sticker); return true }
    })
    ctx.botInfo = { id: 99 }
    ctx.db.Sticker.findOne = async (query) => { queries.push(query); return query.stickerSet ? fakeSticker('replied', 'file_replied') : null }
    const markup = { inline_keyboard: [[{ url: 'x' }, { callback_data: 'delete_sticker:u_replied' }]] }
    ctx.message.reply_to_message = { from: { id: 99 }, reply_markup: markup }
    await handler(ctx, async () => { throw new Error('next() must not be called') })
    assert.deepStrictEqual(calls, ['file_replied'])
    assert.strictEqual(queries[0].fileUniqueId, 'u_replied')

    // Someone else's message with such a button proves nothing.
    ctx.message.reply_to_message = { from: { id: 5 }, reply_markup: markup }
    await handler(ctx, async () => { throw new Error('next() must not be called') })
    assert.deepStrictEqual(calls, ['file_replied', 'file_last'])
  })

  await test('no remembered sticker: the last sticker in the set gets the emoji if it just landed (video conversion)', async () => {
    const fresh = fakeSticker('fresh', 'file_fresh', { createdAt: new Date(Date.now() - 2 * 60 * 1000) })
    const calls = []
    const ctx = makeCtx({
      previousSticker: null,
      setStickers: [{ file_unique_id: 'u_fresh' }],
      fromDb: fresh,
      callApi: async (method, data) => { calls.push(data.sticker); return true }
    })
    await handler(ctx, async () => { throw new Error('next() must not be called') })
    assert.deepStrictEqual(calls, ['file_fresh'])
    assert.deepStrictEqual(ctx.replies, [])
    assert.deepStrictEqual(ctx.reactions, ['👌'])
  })

  for (const [label, createdAt] of [['an hour ago', new Date(Date.now() - 60 * 60 * 1000)], ['with no date (legacy row)', undefined]]) {
    await test(`no remembered sticker: a last sticker added ${label} is left alone, the message goes on`, async () => {
      const old = fakeSticker('old', 'file_old', { createdAt })
      const calls = []
      let nextCalled = false
      const ctx = makeCtx({
        previousSticker: null,
        setStickers: [{ file_unique_id: 'u_old' }],
        fromDb: old,
        callApi: async (method) => { calls.push(method); return true }
      })
      ctx.message.text = '❤️'
      await handler(ctx, async () => { nextCalled = true })
      assert.strictEqual(nextCalled, true)
      assert.deepStrictEqual(calls, [], 'no Telegram call')
      assert.strictEqual(old.emojis, '')
      assert.deepStrictEqual(ctx.replies, [])
    })
  }

  await test('STICKER_ALREADY_DELETED from Telegram marks our row deleted and says the sticker was not found', async () => {
    const ghost = fakeSticker('ghost', 'file_ghost')
    const ctx = makeCtx({
      previousSticker: { id: 'ghost' },
      byId: ghost,
      setStickers: [],
      fromDb: null,
      callApi: async () => { throw tgError('Bad Request: STICKER_ALREADY_DELETED') }
    })
    const origError = console.error
    console.error = () => {}
    try {
      await handler(ctx, async () => {})
    } finally {
      console.error = origError
    }

    assert.strictEqual(ghost.deleted, true)
    assert.ok(ghost.deletedAt instanceof Date)
    assert.strictEqual(ghost.saved, 1)
    assert.strictEqual(ctx.session.previousSticker, null)
    assert.deepStrictEqual(ctx.replies, ['callback.sticker.error.not_found'])
  })

  await test('happy path: live previousSticker gets the new emoji', async () => {
    const live = fakeSticker('live', 'file_live')
    const ctx = makeCtx({
      previousSticker: { id: 'live' },
      byId: live,
      setStickers: [],
      fromDb: null,
      callApi: async () => true
    })
    await handler(ctx, async () => { throw new Error('next() must not be called') })
    assert.strictEqual(live.emojis, '😀')
    assert.deepStrictEqual(ctx.replies, [])
    assert.deepStrictEqual(ctx.reactions, ['👌'])
    // New emoji are a change to the pack's page.
    assert.strictEqual(ctx.dated.length, 1)
  })

  await test('a chat that refuses the 👌 gets the text instead', async () => {
    const live = fakeSticker('live', 'file_live')
    const ctx = makeCtx({ previousSticker: { id: 'live' }, byId: live, setStickers: [], fromDb: null, callApi: async () => true })
    ctx.tg.callApi = async (method) => {
      if (method === 'setMessageReaction') throw tgError('Bad Request: REACTION_INVALID')
      return true
    }
    await handler(ctx, async () => { throw new Error('next() must not be called') })
    assert.deepStrictEqual(ctx.replies, ['cmd.emoji.done'])
  })

  const contributorPack = { owner: 'owner', editors: [{ user: 'member', role: 'contributor' }] }

  await test('contributor may re-emoji the sticker they just added', async () => {
    const own = fakeSticker('own', 'file_own')
    const calls = []
    const ctx = makeCtx({
      previousSticker: { id: 'own', own: true },
      byId: own,
      userId: 'member',
      pack: contributorPack,
      callApi: async (method) => { calls.push(method); return true }
    })
    await handler(ctx, async () => { throw new Error('next() must not be called') })
    assert.deepStrictEqual(calls, ['setStickerEmojiList'])
    assert.deepStrictEqual(ctx.replies, [])
    assert.deepStrictEqual(ctx.reactions, ['👌'])
  })

  await test('contributor may not re-emoji a sticker only recognised as a duplicate', async () => {
    const someoneElses = fakeSticker('dup', 'file_dup')
    const calls = []
    const ctx = makeCtx({
      previousSticker: { id: 'dup', own: false },
      byId: someoneElses,
      userId: 'member',
      pack: contributorPack,
      callApi: async (method) => { calls.push(method); return true }
    })
    await handler(ctx, async () => { throw new Error('next() must not be called') })
    assert.deepStrictEqual(calls, [], 'no Telegram call')
    assert.deepStrictEqual(ctx.replies, ['coedit.no_rights'])
  })

  await test('inline pack: text captions a sticker added a moment ago', async () => {
    const sticker = { _id: 's1', stickerSet: 'p', deleted: false, async save () { this.saved = true } }
    const ctx = makeCtx({ previousSticker: { id: 's1', own: true, at: Date.now() }, byId: sticker })
    ctx.session.userInfo.stickerSet.inline = true
    ctx.message.text = 'funny cat'
    await handler(ctx, async () => { throw new Error('next() must not be called') })
    assert.strictEqual(sticker.emojis, 'funny cat')
    assert.deepStrictEqual(ctx.replies, [])
    assert.deepStrictEqual(ctx.reactions, ['👌'])
  })

  await test('inline pack: text an hour later is a message, not a caption', async () => {
    const sticker = { _id: 's1', stickerSet: 'p', deleted: false, async save () { this.saved = true } }
    const ctx = makeCtx({ previousSticker: { id: 's1', own: true, at: Date.now() - 60 * 60 * 1000 }, byId: sticker })
    ctx.session.userInfo.stickerSet.inline = true
    ctx.message.text = 'hello'
    let passedOn = false
    await handler(ctx, async () => { passedOn = true })
    assert.strictEqual(passedOn, true)
    assert.strictEqual(sticker.saved, undefined)
  })

  // The pack was deleted in @Stickers while our rows still list it: the add
  // said "already in the pack", and the emoji change it offered then failed.
  const packInvalidCtx = ({ packAlive, liveStickers = [], callApi }) => {
    const sticker = fakeSticker('dup', 'file_dup', { stickerSet: 'p1' })
    const pack = { _id: 'p1', owner: 'owner', editors: [], name: 'gone_by_bot', title: 'Котики :: @fStikBot' }
    const ctx = makeCtx({
      previousSticker: { id: 'dup' },
      byId: sticker,
      setStickers: [],
      fromDb: null,
      callApi: callApi || (async () => { throw tgError('Bad Request: STICKERSET_INVALID') }),
      pack
    })
    ctx.session.userInfo.stickerSet = { _id: 'p1', name: 'gone_by_bot', inline: false }
    ctx.updates = []
    // The access check chains .select().lean(); packGone awaits the query.
    ctx.db.StickerSet.findById = () => Object.assign(Promise.resolve(pack), { select: () => ({ lean: async () => pack }) })
    ctx.db.StickerSet.updateOne = async (filter, update) => { ctx.updates.push({ filter, update }) }
    ctx.tg.getStickerSet = async () => {
      if (packAlive) return { stickers: liveStickers }
      throw tgError('Bad Request: STICKERSET_INVALID')
    }
    ctx.replyWithHTML = async function (text, extra) { this.replies.push({ text, extra }) }
    return { ctx, sticker }
  }

  await test('STICKERSET_INVALID on a pack Telegram no longer has: pack marked deleted, person told so', async () => {
    const { ctx, sticker } = packInvalidCtx({ packAlive: false })
    const origError = console.error
    console.error = () => {}
    try {
      await handler(ctx, async () => { throw new Error('next() must not be called') })
    } finally {
      console.error = origError
    }

    assert.strictEqual(sticker.deleted, false)
    assert.strictEqual(ctx.updates.length, 1)
    assert.strictEqual(ctx.updates[0].update.deleted, true)
    assert.strictEqual(ctx.session.userInfo.stickerSet, null)
    assert.strictEqual(ctx.session.previousSticker, null)
    assert.strictEqual(ctx.replies.length, 1)
    assert.strictEqual(ctx.replies[0].text, 'sticker.add.where.gone')
    assert.ok(ctx.replies[0].extra.reply_markup.inline_keyboard[0].length === 2)
  })

  const quiet = async (fn) => {
    const origError = console.error
    console.error = () => {}
    try { await fn() } finally { console.error = origError }
  }

  await test('STICKERSET_INVALID while the pack has the sticker: retried with the pack\'s own file_id', async () => {
    const calls = []
    const { ctx, sticker } = packInvalidCtx({
      packAlive: true,
      liveStickers: [{ file_unique_id: 'u_dup', file_id: 'own_copy' }],
      callApi: async (method, data) => {
        calls.push(data.sticker)
        if (data.sticker !== 'own_copy') throw tgError('Bad Request: STICKERSET_INVALID')
        return true
      }
    })
    await quiet(() => handler(ctx, async () => { throw new Error('next() must not be called') }))

    assert.deepStrictEqual(calls, ['file_dup', 'own_copy'])
    assert.strictEqual(sticker.fileId, 'own_copy')
    assert.strictEqual(sticker.emojis, '😀')
    assert.deepStrictEqual(ctx.reactions, ['👌'])
    assert.strictEqual(ctx.updates.length, 0)
  })

  await test('STICKERSET_INVALID while the pack is there without the sticker: row marked deleted, "not found"', async () => {
    const { ctx, sticker } = packInvalidCtx({ packAlive: true })
    await quiet(() => handler(ctx, async () => { throw new Error('next() must not be called') }))

    assert.strictEqual(ctx.updates.length, 0)
    assert.ok(ctx.session.userInfo.stickerSet)
    assert.strictEqual(sticker.deleted, true)
    assert.deepStrictEqual(ctx.replies.map((r) => r.text), ['callback.sticker.error.not_found'])
  })

  await test('STICKERSET_INVALID and the retry fails too: nothing marked, the usual error', async () => {
    const { ctx, sticker } = packInvalidCtx({ packAlive: true, liveStickers: [{ file_unique_id: 'u_dup', file_id: 'own_copy' }] })
    await quiet(() => handler(ctx, async () => { throw new Error('next() must not be called') }))

    assert.strictEqual(ctx.updates.length, 0)
    assert.strictEqual(sticker.deleted, false)
    assert.deepStrictEqual(ctx.replies.map((r) => r.text), ['error.unknown'])
  })

  // Test bot 2026-12-09: a pack deleted outside the Bot API is listed by
  // getStickerSet for 15 more minutes while writes get STICKERSET_INVALID.
  await test('STICKERSET_INVALID, the Bot API still lists the pack, MTProto says it is gone: pack marked deleted, person told so', async () => {
    const { ctx, sticker } = packInvalidCtx({ packAlive: true, liveStickers: [{ file_unique_id: 'u_dup', file_id: 'file_dup' }] })
    setExists = false
    try {
      await quiet(() => handler(ctx, async () => { throw new Error('next() must not be called') }))
    } finally {
      setExists = null
    }
    assert.strictEqual(ctx.updates.length, 1)
    assert.strictEqual(ctx.updates[0].update.deleted, true)
    assert.strictEqual(sticker.deleted, false)
    assert.strictEqual(ctx.session.userInfo.stickerSet, null)
    assert.ok(ctx.replies[0].text.startsWith('sticker.add.where.gone'), ctx.replies[0].text)
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
  console.log('sticker-update test OK')
})()
