// The queries whose shape a mongoose or driver upgrade can break, against a
// real replica set: the unit tests stub the database and can't notice.
// Skipped without one:
//   TEST_REPLSET_URI=mongodb://localhost:27017/?directConnection=true node scripts/test-db-live.js
process.env.LOG_LEVEL = 'error'
process.env.BOT_TOKEN = '0:test' // a dummy: this test must never reach Telegram
process.env.REDIS_HOST = ''
if (!process.env.TEST_REPLSET_URI) {
  console.log('live database test SKIPPED: set TEST_REPLSET_URI')
  process.exit(0)
}
// A database of its own, dropped at the end.
const uri = new URL(process.env.TEST_REPLSET_URI)
uri.pathname = `/live_test_${Date.now()}`
process.env.MONGODB_URI = uri.href

const assert = require('assert')
const { db } = require('../database')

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

const warnings = []
process.on('warning', (warning) => warnings.push(warning.message))

const updateUser = (id, fields = {}) => {
  const ctx = { from: { id, first_name: 'A' }, session: {}, db, update: {}, i18n: { locale () {}, languageCode: 'en' }, ...fields }
  return require('../utils/user-update')(ctx).then(() => ctx.session.userInfo)
}

;(async () => {
  await db.connection.asPromise()
  for (const name of ['User', 'Group', 'StickerSet', 'Sticker', 'Broadcast', 'BroadcastRecipient', 'PackCommit']) await db[name].createIndexes()

  await test('a new user is made once, by two updates at a time', async () => {
    const users = await Promise.all([updateUser(1), updateUser(1), updateUser(1)])
    assert.strictEqual(new Set(users.map((user) => String(user._id))).size, 1)
    assert.strictEqual(users[0].balance, 0)
    assert.strictEqual(await db.User.countDocuments(), 1)
  })

  await test('a new group too, with its default rights', async () => {
    const ctx = { chat: { id: -1, title: 'G', username: 'g' }, db }
    const groupUpdate = require('../utils/group-update')
    await Promise.all([1, 2, 3, 4].map(() => groupUpdate(ctx, () => {})))
    const [group, ...rest] = await db.Group.find().lean()
    assert.strictEqual(rest.length, 0)
    assert.deepStrictEqual([group.title, group.username, group.settings.rights.add], ['G', 'g', 'all'])
    assert.ok(group.createdAt && group.updatedAt)
    await groupUpdate({ chat: { id: -1, title: 'G2' }, db }, () => {})
    const renamed = await db.Group.findOne().lean()
    assert.deepStrictEqual([renamed.title, renamed.username], ['G2', undefined])
  })

  let pack
  await test('a pack and its stickers: made, selected, read back, synced from Studio', async () => {
    const user = await updateUser(1)
    pack = await db.StickerSet.newSet({ owner: user._id, ownerTelegramId: 1, name: 'p_by_bot', title: 'P', create: true })
    user.stickerSet = pack._id
    await user.save()
    assert.strictEqual((await updateUser(1)).stickerSet.title, 'P')
    assert.strictEqual((await db.User.findOne().lean()).packsCount.regular, 1)

    await db.Sticker.addSticker(pack._id, ['🌟'], { file_id: 'f1', file_unique_id: 'u1' }, { file_id: 'src', file_unique_id: 'srcU' })
    assert.ok(await db.Sticker.findLiveBySource(pack._id, 'srcU'))

    const { mongoRepo } = require('../pack-ops/worker-repo')
    await mongoRepo(db).writeSync(pack._id, {
      stickers: [{ fileUniqueId: 'u2', fileId: 'f2', format: 'static', emojiList: ['😎'] }], deletedUids: ['u1'], title: 'P2'
    }, new Date())
    const rows = await db.Sticker.find({ stickerSet: pack._id }).sort({ fileUniqueId: 1 }).lean()
    assert.deepStrictEqual(rows.map((row) => [row.fileUniqueId, row.deleted]), [['u1', true], ['u2', false]])
  })

  await test('a sticker added again after a delete: the live row comes first', async () => {
    await db.Sticker.addSticker(pack._id, ['🌟'], { file_id: 'f1', file_unique_id: 'u1' })
    const row = await db.Sticker.findOne({ fileUniqueId: 'u1' }).sort({ deleted: 1 }).populate('stickerSet', '_id name')
    assert.deepStrictEqual([row.deleted, row.stickerSet.name], [false, 'p_by_bot'])
  })

  await test('a queued broadcast is claimed, once, and keeps its first start', async () => {
    const { claimNext } = require('../broadcast/worker')
    const startedAt = new Date(Date.now() - 60000)
    await db.Broadcast.collection.insertMany([
      { status: 'queued', scheduledAt: new Date(Date.now() - 2000), createdAt: new Date() },
      { status: 'queued', scheduledAt: new Date(Date.now() - 1000), startedAt, createdAt: new Date() }
    ])
    const [first, second, none] = [await claimNext(), await claimNext(), await claimNext()]
    assert.deepStrictEqual([first.status, second.status, none], ['sending', 'sending', null])
    assert.ok(first.startedAt instanceof Date && first.lockedUntil > new Date())
    assert.strictEqual(second.startedAt.getTime(), startedAt.getTime())
  })

  await test('an audience is walked whole, page by page', async () => {
    await db.User.collection.insertMany(Array.from({ length: 2500 }, (_, i) => ({ telegram_id: 1000 + i, locale: 'uk', blocked: false })))
    const audiences = require('../broadcast/audiences')
    const { key } = audiences.list().find(({ key }) => /^uk/.test(key) && !/active/.test(key))
    const ids = new Set()
    for await (const user of audiences.get(key).cursor()) ids.add(user.telegram_id)
    assert.strictEqual(ids.size, 2500)
    assert.strictEqual(await audiences.get(key).count(), 2500)
  })

  await test('duplicate recipients are told from other failures', async () => {
    const broadcastId = pack._id
    const rows = [1, 2, 3].map((id) => ({ broadcastId, telegram_id: id }))
    await db.BroadcastRecipient.insertMany(rows.slice(0, 2), { ordered: false })
    const error = await db.BroadcastRecipient.insertMany(rows, { ordered: false }).catch((err) => err)
    assert.strictEqual(error.writeErrors.length, 2)
    assert.ok(error.writeErrors.every((e) => (e.code ?? e.err?.code) === 11000))
    assert.strictEqual(await db.BroadcastRecipient.countDocuments(), 3)
  })

  await test('a Studio commit is claimed', async () => {
    const { mongoRepo } = require('../pack-ops/worker-repo')
    await db.PackCommit.collection.insertOne({ status: 'queued', name: 'p_by_bot', ownerTelegramId: 1, createdAt: new Date() })
    const commit = await mongoRepo(db).claimForPrepare(new Date(), 60000)
    assert.strictEqual(commit.status, 'preparing')
    assert.strictEqual(await mongoRepo(db).claimForPrepare(new Date(), 60000), null)
  })

  await test('no deprecation warnings', async () => {
    assert.deepStrictEqual(warnings.filter((text) => /deprecat/i.test(text)), [])
  })

  await db.connection.dropDatabase()
  await db.connection.close()
  if (failed) console.log(`${failed} failed`)
  process.exit(failed ? 1 : 0)
})()
