// The last findings of the December review: photo orientation, parallel adds
// to one pack, which row a delete takes, a mode entered while a pack is being
// made, GIF paging, a double tap on "Publish", /emoji, a new group's first
// messages, @username lookups. No network, no database.
process.env.BOT_TOKEN = '1:test'
process.env.REDIS_HOST = ''
process.env.LOG_LEVEL = 'error'

const assert = require('assert')
const sharp = require('sharp')

const stub = (path, exports) => {
  const id = require.resolve(path)
  require.cache[id] = { id, filename: id, loaded: true, exports }
}

let failed = 0
const test = async (name, fn) => {
  try {
    await fn()
    console.log(`  PASS  ${name}`)
  } catch (err) {
    failed++
    console.log(`  FAIL  ${name}\n        ${err.stack}`)
  }
}

// Stored 400x200, left half red, right half blue; EXIF 6 says "turn 90° right",
// so a viewer shows 200x400 with red on top.
const sideways = async () => {
  const half = (background) => sharp({ create: { width: 200, height: 200, channels: 3, background } }).png().toBuffer()
  const [red, blue] = await Promise.all([half('red'), half('blue')])
  return sharp({ create: { width: 400, height: 200, channels: 3, background: 'black' } })
    .composite([{ input: red, left: 0, top: 0 }, { input: blue, left: 200, top: 0 }])
    .withMetadata({ orientation: 6 }).jpeg().toBuffer()
}
const isRed = async (image) => {
  const { channels: [r, , b] } = await sharp(image).stats()
  return r.mean > 200 && b.mean < 60
}

const orientation = async () => {
  await test('mosaic cells and preview follow the photo as it is seen', async () => {
    const { splitImage } = require('../utils/mosaic-split')
    const { generatePreview } = require('../utils/mosaic-preview')
    const photo = await sideways()
    const cells = await splitImage(photo, 2, 1)
    assert.deepStrictEqual([await isRed(cells[0]), await isRed(cells[1])], [true, false])
    const { width, height } = await sharp(await generatePreview(photo, 2, 1)).metadata()
    assert.deepStrictEqual([width, height], [200, 400])
  })
}

const parallelAdds = async () => {
  const pack = [{ file_unique_id: 'old', emoji: '🌟' }]
  let uploads = 0
  let merge = false
  const telegram = {
    callApi: async (method, params) => {
      if (method === 'uploadStickerFile') return { file_id: `up${++uploads}` }
      await new Promise((resolve) => setTimeout(resolve, 5))
      if (merge && params.sticker.sticker === 'dup') return true
      pack.push({ file_unique_id: `in_${params.sticker.sticker}`, emoji: '🌟' })
      return true
    },
    getStickerSet: async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      return { stickers: [...pack] }
    }
  }
  const rows = {}
  const database = { db: { Sticker: { addSticker: async (set, emojis, info, file) => { rows[file.file_unique_id] = info.file_unique_id } } } }
  const Module = require('module')
  const load = Module._load
  Module._load = function (request, parent, ...rest) {
    if (parent?.filename?.endsWith('sticker-upload.js')) {
      if (/telegram-client$|\/telegram$/.test(request)) return telegram
      if (/\/database$/.test(request)) return database
    }
    return load.call(this, request, parent, ...rest)
  }
  const { uploadSticker } = require('../utils/sticker-upload')
  Module._load = load
  const { withPackLock } = require('../utils/pack-write-lock')

  const set = { _id: 's', name: 'p_by_bot', title: 'P', packType: 'regular' }
  const add = (uid, sticker, before) => uploadSticker(1, set, { file_unique_id: uid },
    { sticker, emojis: ['🌟'], sticker_format: 'static' }, before)

  await test('files added at once are each recorded with their own sticker', async () => {
    const before = [...pack]
    await Promise.all(['a', 'b', 'c'].map((uid) => add(uid, uid, before)))
    assert.deepStrictEqual(rows, { a: 'in_a', b: 'in_b', c: 'in_c' })
  })
  await test('a file Telegram merged is not recorded as its sibling', async () => {
    merge = true
    pack.push({ file_unique_id: 'x', emoji: '🌟' })
    const before = [...pack]
    await Promise.all([add('d', 'd', before), add('x', 'dup', before)])
    assert.deepStrictEqual([rows.d, rows.x], ['in_d', 'x'])
  })
  await test('a failed add does not hold up the next one', async () => {
    await assert.rejects(withPackLock('n', async () => { throw new Error('no') }))
    assert.strictEqual(await withPackLock('n', async () => 'ok'), 'ok')
  })
}

const small = async () => {
  await test('/emoji keeps whole emoji and does not count the command', async () => {
    stub('../utils/coedit', { ...require('../utils/coedit'), allowed: async () => true })
    const emoji = require('../handlers/emoji')
    const saved = []
    const ctx = {
      message: { message_id: 1, text: '/emoji@fStikBot 👨‍👩‍👧‍👦👩🏽‍🚀🐦‍🔥' },
      session: { userInfo: { stickerSet: { _id: 's' } } },
      i18n: { t: (key) => key },
      replyWithHTML: async () => {},
      db: { StickerSet: { updateOne: async (query, update) => saved.push(update.emojiSuffix) } }
    }
    await emoji(ctx)
    assert.deepStrictEqual(saved, ['👨‍👩‍👧‍👦👩🏽‍🚀🐦‍🔥'])
  })

  await test('two first messages of a group do not fail', async () => {
    const groupUpdate = require('../utils/group-update')
    let calls = 0
    let passed = 0
    const updateOne = async () => { if (++calls === 1) throw Object.assign(new Error('E11000'), { code: 11000 }) }
    const ctx = { chat: { id: -1, title: 'G' }, db: { Group: { updateOne } } }
    await groupUpdate(ctx, () => { passed++ })
    assert.deepStrictEqual([calls, passed], [2, 1])
    ctx.db.Group.updateOne = async () => { throw new Error('down') }
    await assert.rejects(groupUpdate(ctx, () => {}), /down/)
  })

  await test('MTProto that never connects does not hold the Studio worker', async () => {
    const { createFreshReader } = require('../pack-ops/fresh')
    const read = createFreshReader({ callApi: async () => 'bot api' }, () => new Promise(() => {}), {}, { timeoutMs: 20 })
    assert.strictEqual(await read('p'), 'bot api')
  })
}

// A query over rows held in memory, with the sort the handlers ask for.
const rowsQuery = (rows) => (query) => {
  let found = rows.filter((row) => Object.entries(query).every(([key, value]) => String(row[key]) === String(value)))
  return {
    sort ({ deleted }) {
      assert.strictEqual(deleted, 1)
      found = [...found].sort((a, b) => a.deleted - b.deleted)
      return this
    },
    populate: async () => found[0] || null
  }
}

const deleteAndRestore = async () => {
  const set = { _id: 'p', name: 'p_by_bot', title: 'P', owner: 'me' }
  const row = (id, deleted) => ({
    _id: id.repeat(24),
    fileUniqueId: 'uid',
    deleted,
    stickerSet: set,
    getFileId: () => 'f',
    getOriginalFileId: () => null,
    getOriginalFileUniqueId: () => null,
    save: async () => {}
  })
  const archived = row('a', true)
  const live = row('b', false)
  const base = {
    from: { id: 1 },
    chat: { id: 1, type: 'private' },
    options: { username: 'bot' },
    session: { userInfo: { id: 'me', _id: 'me' } },
    i18n: { t: (key) => key },
    tg: { getStickerSet: async () => ({ stickers: [] }) },
    deleteStickerFromSet: async () => {},
    db: {
      Sticker: { findOne: rowsQuery([archived, live]), findLiveBySource: async (id, uid, { except }) => { base.except = except; return {} } },
      StickerSet: { exists: async () => false, contentChanged: async () => {}, findById: () => ({ select: () => ({ lean: async () => null }) }) }
    }
  }
  await test('a delete takes the live row, and its Restore names that row', async () => {
    const { deleteSticker } = require('../handlers/sticker-delete')
    const result = await deleteSticker(base, 'uid')
    assert.strictEqual(live.deleted, true)
    const data = result.ok.extra.reply_markup.inline_keyboard[0][0].callback_data
    assert.strictEqual(data, `restore_sticker:#${live._id}`)
    assert.ok(Buffer.byteLength(data) <= 64)

    const answers = []
    const match = /(restore_sticker):(.*)/.exec(data)
    await require('../handlers/sticker-restore')({ ...base, match, callbackQuery: {}, answerCbQuery: async (text) => answers.push(text) })
    assert.strictEqual(base.except, live._id)
  })
}

const gifPaging = async () => {
  await test('the next page of GIFs is asked with Tenor\'s own cursor', async () => {
    const asked = []
    Object.assign(require('../utils/tenor'), {
      search: async (query, limit, pos) => { asked.push(pos); return { next: 'CAgQ-next', results: [{ id: '1', media_formats: { gif: { url: 'g' }, mp4: { url: 'm' } } }] } },
      trending: async (pos) => { asked.push(pos); return { next: 'x'.repeat(65), results: [{ id: '1', media_formats: { gif: { url: 'g' }, mp4: { url: 'm' } } }] } }
    })
    const handler = require('../handlers/inline-query')
    const Context = require('telegraf/context')
    const answers = []
    const ask = (query, offset) => handler.middleware()(Object.create(Context.prototype, Object.getOwnPropertyDescriptors({
      updateType: 'inline_query',
      updateSubTypes: [],
      inlineQuery: { id: 'q', query, offset },
      update: { inline_query: {} },
      from: { id: 1 },
      session: { userInfo: { inlineType: 'gif' } },
      i18n: { t: (key) => key },
      answerInlineQuery: async (results, extra) => answers.push(extra.next_offset)
    })), async () => {})
    await ask('cat', 'CAgQ-this')
    await ask('', '')
    assert.deepStrictEqual(asked, ['CAgQ-this', ''])
    assert.deepStrictEqual(answers, ['CAgQ-next', ''])
  })
}

const adminLookup = async () => {
  const telegramApi = require('../utils/telegram-api')
  const findUser = require('../handlers/admin/find-user')
  const asked = []
  const ctx = { db: { User: { findOne: async (query) => { asked.push(query); return query.telegram_id === 7 ? { telegram_id: 7 } : null } } } }
  const real = telegramApi.userIdByUsername
  await test('a @username is looked up in Telegram, never in our own records', async () => {
    telegramApi.userIdByUsername = async () => 7
    assert.strictEqual((await findUser(ctx, '@name')).user.telegram_id, 7)
    assert.strictEqual((await findUser(ctx, '7')).user.telegram_id, 7)
    for (const answer of [null, false, 8]) {
      telegramApi.userIdByUsername = async () => answer
      assert.ok((await findUser(ctx, 'name')).error)
    }
    assert.ok((await findUser(ctx, '')).error)
    assert.ok((await findUser(ctx, '-5')).error)
    assert.ok(asked.every((query) => Object.keys(query).join() === 'telegram_id'))
  })
  telegramApi.userIdByUsername = real
}

const publishTwice = async () => {
  const scene = require('../scenes/pack-catalog').find(({ id }) => id === 'catalogPublishConfirm')
  const Context = require('telegraf/context')
  await test('a double tap on "Publish" saves once', async () => {
    let saves = 0
    let left = 0
    const stickerSet = {
      _id: 's',
      name: 'p',
      title: 'P',
      owner: 'me',
      about: {},
      save: async () => {
        if (++saves > 1) throw new Error('ParallelSaveError')
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    }
    const session = { userInfo: { id: 'me' }, scene: { publish: { stickerSet, tags: [], languages: ['en'], description: 'd' } } }
    const tap = () => scene.middleware()(Object.create(Context.prototype, Object.getOwnPropertyDescriptors({
      updateType: 'callback_query',
      updateSubTypes: [],
      callbackQuery: { data: 'catalog:confirm', message: { message_id: 5 } },
      update: { callback_query: {} },
      from: { id: 1 },
      options: { username: 'bot' },
      session,
      i18n: { t: (key) => key },
      scene: { leave: async () => { left++ } },
      answerCbQuery: async () => {},
      editMessageText: async () => {}
    })), async () => {})
    await Promise.all([tap(), tap()])
    assert.deepStrictEqual([saves, left, session.scene.publish], [1, 1, null])
  })
}

const modeKept = async () => {
  const scene = require('../scenes/pack-new').find(({ id }) => id === 'newPackConfirm')
  const Context = require('telegraf/context')
  const run = async (entered) => {
    const scenes = { current: { id: 'newPackConfirm' }, leave: async () => { scenes.current = null }, enter: async (id) => { scenes.current = { id } } }
    const session = { userInfo: { id: 'me', _id: 'me' }, scene: { newPack: { title: 'T', name: 'tt', packType: 'regular' } } }
    const telegram = {
      callApi: async (method) => {
        if (method === 'createNewStickerSet' && entered) scenes.current = { id: entered }
        return method === 'uploadStickerFile' ? { file_id: 'f' } : true
      },
      getStickerSet: async () => ({ stickers: [{ file_unique_id: 'u' }] }),
      deleteMessage: async () => {}
    }
    const replies = []
    const ctx = Object.create(Context.prototype, Object.getOwnPropertyDescriptors({
      updateType: 'message',
      updateSubTypes: [],
      update: { message: {} },
      message: { message_id: 1 },
      from: { id: 1 },
      chat: { id: 1, type: 'private' },
      options: { username: 'bot' },
      config: { charTitleMax: 64 },
      session,
      telegram,
      tg: telegram,
      scene: scenes,
      i18n: { t: (key) => key, locale: () => 'en' },
      replyWithHTML: async (text) => { replies.push(text); return { message_id: 2 } },
      db: { StickerSet: { newSet: async (set) => ({ _id: 'n', ...set }), exists: async () => false }, User: { updateOne: async () => {} } }
    }))
    await scene.enterMiddleware()(ctx, async () => {})
    assert.ok(replies.includes('scenes.new_pack.ok'), JSON.stringify(replies))
    assert.ok(!session.scene.newPack)
    return scenes.current?.id
  }
  await test('a mode entered while the pack is being made stays on', async () => {
    assert.strictEqual(await run('packDeleteMode'), 'packDeleteMode')
    assert.strictEqual(await run(null), undefined)
  })
}

;(async () => {
  await orientation()
  await parallelAdds()
  await small()
  await deleteAndRestore()
  await gifPaging()
  await adminLookup()
  await publishTwice()
  await modeKept()
  if (failed) console.log(`${failed} failed`)
  process.exit(failed ? 1 : 0)
})()
