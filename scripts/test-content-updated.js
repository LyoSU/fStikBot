// contentUpdatedAt: the date a pack's page on fstik.app last changed (the
// sitemap's <lastmod> there). Set by the writers that change what the page
// shows, without moving `updatedAt`, which orders the owner's pack list.
const assert = require('assert')
const { mongoRepo } = require('../pack-ops/worker-repo')

let passed = 0
let failed = 0
const test = async (name, fn) => {
  try {
    await fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (error) {
    failed++
    console.log(`  FAIL  ${name}\n        ${error.message}`)
  }
}

;(async () => {
  await test('a Studio publish synced dates the page', async () => {
    const writes = []
    const db = {
      Sticker: { bulkWrite: async () => {} },
      StickerSet: { updateOne: async (filter, update) => { writes.push(update) } }
    }
    const now = new Date('2026-11-28T10:00:00Z')
    await mongoRepo(db).writeSync('pack', { stickers: [], deletedUids: [], title: 'Cats' }, now)
    assert.deepStrictEqual(writes, [{ $set: { updatedAt: now, contentUpdatedAt: now, title: 'Cats' } }])
  })

  await test('contentChanged sets only the date, without timestamps; addSticker calls it (checked in the source: the module needs a connection)', async () => {
    // database/index.js needs a connection; its helper is reproduced from the
    // same source to check the call it makes.
    const source = require('fs').readFileSync(require.resolve('../database/index.js'), 'utf8')
    assert.ok(/db\.StickerSet\.contentChanged = /.test(source))
    assert.ok(/updateOne\(\{ _id \}, \{ \$set: \{ contentUpdatedAt: at \} \}, \{ timestamps: false \}\)/.test(source))
    assert.ok(/await db\.StickerSet\.contentChanged\(stickerSet\)\n\n {2}return sticker/.test(source), 'addSticker dates the pack')
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed) process.exit(1)
})()
