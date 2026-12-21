// The admin pack tools (scenes/admin-pack.js, scenes/admin-pack-bulk-delete.js)
// on the real scenes with a fake Telegram and database: a button acts only on
// the pack its message shows, and a removal reports what was really removed.
//
// Run: node scripts/test-admin-pack.js

process.env.BOT_TOKEN = '1:test'

const assert = require('assert')
const Telegraf = require('telegraf')
const Stage = require('telegraf/stage')
const Telegram = require('telegraf/telegram')

const packScenes = require('../scenes/admin-pack')
const bulkScene = require('../scenes/admin-pack-bulk-delete')

console.error = () => {}

const telegramError = (code, description, parameters) =>
  Object.assign(new Error(description), { code, description, parameters })

// telegraf makes a new client per update, so the stub sits on the prototype.
let world
Telegram.prototype.callApi = async function (method, data) {
  world.calls.push({ method, ...data })
  if (method === 'getStickerSet') {
    const files = world.packs[data.name]
    if (!files) throw telegramError(400, 'Bad Request: STICKERSET_INVALID')
    return {
      name: data.name,
      title: `T-${data.name}`,
      stickers: files.map(id => ({ file_id: id, file_unique_id: `u-${id}` }))
    }
  }
  if (method === 'deleteStickerFromSet') {
    await world.onDelete?.(data.sticker)
    if (world.errors[data.sticker]) throw world.errors[data.sticker]
    for (const name in world.packs) world.packs[name] = world.packs[name].filter(id => id !== data.sticker)
    return true
  }
  if (method === 'sendMessage') return { message_id: ++world.messageId }
  return true
}

const start = ({ packs, errors = {}, noRow = [] }) => {
  world = { calls: [], packs, errors, messageId: 1000, updateId: 0, session: {}, onDelete: null }
  world.sets = Object.keys(packs).filter(name => !noRow.includes(name))
    .map(name => ({ _id: `id-${name}`, name, owner: 'old', deleted: false, save: async () => {} }))
  // Every file also has a row in an unrelated pack, which must stay.
  world.rows = Object.entries(packs).flatMap(([name, files]) => files.flatMap(id => [
    { stickerSet: `id-${name}`, fileUniqueId: `u-${id}`, deleted: false },
    { stickerSet: 'id-other', fileUniqueId: `u-${id}`, deleted: false }
  ]))

  const setOf = (query) => world.sets.find(set => set.name === query.name) || null
  const updateSet = async (query, update) => {
    const set = setOf(query)
    if (set) Object.assign(set, update.$set || update)
    return set
  }
  const rowMatches = (row, query) => Object.entries(query).every(([key, want]) => {
    if (want && want.$ne !== undefined) return row[key] !== want.$ne
    if (want && want.$in) return want.$in.includes(row[key])
    return row[key] === want
  })

  const bot = new Telegraf('1:test', { username: 'bot' })
  bot.options.username = 'bot'
  bot.context.db = {
    StickerSet: { findOne: async (query) => setOf(query), updateOne: updateSet, findOneAndUpdate: updateSet },
    Sticker: {
      deleteOne: async (query) => {
        const index = world.rows.findIndex(row => rowMatches(row, query))
        if (index >= 0) world.rows.splice(index, 1)
      },
      updateMany: async (query, update) => {
        for (const row of world.rows) if (rowMatches(row, query)) Object.assign(row, update.$set)
      }
    },
    User: {
      findById: async () => ({ telegram_id: 1, first_name: 'x' }),
      findOne: async ({ telegram_id: id }) => ({ _id: `user-${id}`, telegram_id: id })
    }
  }
  bot.use((ctx, next) => { ctx.session = world.session; return next() })
  bot.use(new Stage([...packScenes, bulkScene]))
  bot.action('find', ctx => ctx.scene.enter('adminPackFind'))
  bot.action('edit', ctx => ctx.scene.enter('adminPackEdit'))
  bot.action('bulk', ctx => ctx.scene.enter('adminPackBulkDelete'))
  world.bot = bot
}

const from = { id: 5, is_bot: false, first_name: 'a' }
const chat = { id: 5, type: 'private' }
const tap = (data, messageId) => world.bot.handleUpdate({
  update_id: ++world.updateId,
  callback_query: { id: '1', from, data, message: { message_id: messageId, chat, date: 1, text: 'x' } }
})
const send = (text) => world.bot.handleUpdate({
  update_id: ++world.updateId,
  message: { message_id: ++world.messageId, from, chat, date: 1, text }
})

const deletes = () => world.calls.filter(call => call.method === 'deleteStickerFromSet').map(call => call.sticker)
const texts = () => world.calls.filter(call => call.method === 'sendMessage').map(call => call.text)
const said = (pattern) => texts().some(text => pattern.test(text))
const stripped = (id) => world.calls.some(call => call.method === 'editMessageReplyMarkup' && call.message_id === id)
const listed = (name) => !world.sets.find(set => set.name === name).deleted
const liveRows = (setId) => world.rows.filter(row => row.stickerSet === setId && !row.deleted).map(row => row.fileUniqueId)

// Opens the pack and returns its card's message id.
const open = async (name) => {
  await tap('find', 1)
  await send(name)
  return world.messageId
}

const A = 'a_by_bot'
const B = 'b_by_bot'
const twoPacks = () => ({ [A]: ['a1', 'a2', 'a3'], [B]: ['b1', 'b2'] })
const limited = () => telegramError(429, 'Too Many Requests: retry after 900', { retry_after: 900 })

const tests = {
  'an older card acts on nothing and loses its buttons': async () => {
    for (const action of ['remove:confirm', 'remove:cancel', 'remove', 'change_owner']) {
      start({ packs: twoPacks() })
      const cardA = await open(A)
      await open(B)
      world.calls.length = 0
      await tap(`admin:pack:edit:${action}`, cardA)
      assert.deepStrictEqual(deletes(), [], action)
      assert.deepStrictEqual(texts(), [], action)
      assert(stripped(cardA), action)
    }
  },
  'the question is dead once cancelled': async () => {
    start({ packs: twoPacks() })
    const card = await open(A)
    await tap('admin:pack:edit:remove', card)
    await tap('admin:pack:edit:remove:cancel', card)
    await tap('admin:pack:edit:remove:confirm', card)
    assert.deepStrictEqual(deletes(), [])
  },
  'a full removal: pack and its rows marked, other packs untouched': async () => {
    start({ packs: twoPacks(), errors: { a2: telegramError(400, 'Bad Request: STICKER_INVALID') } })
    await tap('admin:pack:edit:remove:confirm', await open(A))
    assert(said(/has been removed/))
    assert(!listed(A))
    assert.deepStrictEqual(liveRows('id-a_by_bot'), [])
    assert.strictEqual(world.rows.filter(row => row.stickerSet === 'id-a_by_bot').length, 3, 'rows are kept, marked')
    assert.strictEqual(liveRows('id-other').length, 5)
  },
  'a partial removal is told and the pack stays listed': async () => {
    start({ packs: twoPacks(), errors: { a2: telegramError(400, 'Bad Request: something') } })
    await tap('admin:pack:edit:remove:confirm', await open(A))
    assert(said(/2 of 3 removed/))
    assert(!said(/has been removed/))
    assert(listed(A))
    assert.deepStrictEqual(liveRows('id-a_by_bot'), ['u-a2'])
  },
  'a long rate limit stops the removal': async () => {
    start({ packs: twoPacks(), errors: { a2: limited(), a3: limited() } })
    await tap('admin:pack:edit:remove:confirm', await open(A))
    assert.deepStrictEqual(deletes(), ['a1', 'a2'])
    assert(said(/1 of 3 removed.*rate limit.*900 s/))
    assert(listed(A))
  },
  'a double tap removes once, and opening another pack changes nothing': async () => {
    start({ packs: twoPacks() })
    const card = await open(A)
    let moved = false
    world.onDelete = async () => {
      if (moved) return
      moved = true
      await tap('admin:pack:edit:remove:confirm', card)
      await open(B)
    }
    await tap('admin:pack:edit:remove:confirm', card)
    assert.deepStrictEqual(deletes(), ['a1', 'a2', 'a3'])
    assert(!listed(A))
    assert(listed(B))
    assert.strictEqual(world.session.admin.editPack.name, B, 'the admin stays at the pack opened meanwhile')
    assert.strictEqual(world.session.__scenes.current, 'adminPackEdit')
  },
  'a pack with no database row is removed too': async () => {
    start({ packs: twoPacks(), noRow: [A] })
    await tap('admin:pack:edit:remove:confirm', await open(A))
    assert.deepStrictEqual(deletes(), ['a1', 'a2', 'a3'])
    assert(said(/has been removed/))
  },
  'the owner prompt names the pack, the id goes to it': async () => {
    start({ packs: twoPacks() })
    const card = await open(A)
    await tap('admin:pack:edit:change_owner', card)
    assert(texts().pop().includes(A))
    await send('77')
    assert.strictEqual(world.sets.find(set => set.name === A).owner, 'user-77')
    assert.strictEqual(world.sets.find(set => set.name === B).owner, 'old')
  },
  'no pack in the session (a restart): the search opens, nothing throws': async () => {
    start({ packs: twoPacks() })
    await tap('edit', 1)
    assert.strictEqual(world.session.__scenes.current, 'adminPackFind')
    world.session.__scenes = { current: 'adminPackEdit' }
    await tap('admin:pack:edit:remove', 1)
    assert(stripped(1))
  },
  'bulk: only the latest list, once': async () => {
    start({ packs: twoPacks() })
    await tap('bulk', 1)
    await send(`https://t.me/addstickers/${A}`)
    const first = world.messageId
    await send(`https://t.me/addstickers/${B}`)
    const second = world.messageId
    await tap('admin:pack:bulk_delete:confirm', first)
    assert.deepStrictEqual(deletes(), [])
    assert(stripped(first))
    await Promise.all([tap('admin:pack:bulk_delete:confirm', second), tap('admin:pack:bulk_delete:confirm', second)])
    assert.deepStrictEqual(deletes(), ['b1', 'b2'])
    assert(listed(A) && !listed(B))
  },
  'bulk: a partly removed pack is told apart and stays listed': async () => {
    start({ packs: twoPacks(), errors: { a2: telegramError(400, 'Bad Request: something') } })
    await tap('bulk', 1)
    await send(`https://t.me/addstickers/${A} https://t.me/addstickers/${B}`)
    await tap('admin:pack:bulk_delete:confirm', world.messageId)
    assert(said(/Fully deleted: 1 of 2/))
    assert(said(/a_by_bot: 2 of 3 removed/))
    assert(listed(A) && !listed(B))
    assert.deepStrictEqual(liveRows('id-a_by_bot'), ['u-a2'])
  },
  'bulk: a long rate limit leaves the next packs alone': async () => {
    start({ packs: twoPacks(), errors: { a1: limited() } })
    await tap('bulk', 1)
    await send(`https://t.me/addstickers/${A} https://t.me/addstickers/${B}`)
    await tap('admin:pack:bulk_delete:confirm', world.messageId)
    assert.deepStrictEqual(deletes(), ['a1'])
    assert(said(/Not started: b_by_bot/))
    assert(listed(A) && listed(B))
  }
}

;(async () => {
  let failed = 0
  for (const [name, test] of Object.entries(tests)) {
    try {
      await test()
      console.log(`PASS ${name}`)
    } catch (error) {
      failed++
      console.log(`FAIL ${name}: ${error.message.split('\n')[0]}`)
    }
  }
  process.exit(failed ? 1 : 0)
})()
