// The "active" audiences (broadcast/audiences.js) over in-memory collections:
// who gets in, that nothing is read in one go, and that a run can be stopped.

const assert = require('assert')
const path = require('path')

const DAY = 24 * 60 * 60 * 1000
const ago = (days) => new Date(Date.now() - days * DAY)

let users, packs, finds, closed
const matches = (locale, value) => typeof locale === 'string' ? value === locale : !locale.$nin.includes(value)
const db = {
  User: {
    find (filter) {
      const q = {
        hint: (hint) => { finds.push({ filter, hint }); return q },
        select: () => q,
        lean: () => q,
        cursor: async function * () {
          try {
            for (const user of users) if (matches(filter.locale, user.locale) && !user.blocked) yield user
          } finally {
            closed = true
          }
        }
      }
      return q
    }
  },
  StickerSet: {
    aggregate: ([{ $match }]) => ({
      option: async () => {
        assert.ok($match.owner.$in.length <= 500, 'owners are looked up in pages')
        return $match.owner.$in.filter((id) => packs[id] >= 2).map((id) => ({ _id: id, packs: packs[id] }))
      }
    })
  }
}
const id = require.resolve(path.join(__dirname, '..', 'database'))
require.cache[id] = { id, filename: id, loaded: true, exports: { db } }

const audiences = require('../broadcast/audiences')

const user = (n, extra) => ({ _id: `u${n}`, telegram_id: n, locale: 'en', updatedAt: ago(1), createdAt: ago(365), ...extra })
const collect = async (key) => {
  const found = []
  for await (const doc of audiences.get(key).cursor()) if (doc) found.push(doc.telegram_id)
  return found
}

let passed = 0
let failed = 0
const test = async (name, fn) => {
  users = []
  packs = {}
  finds = []
  closed = false
  try {
    await fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (error) {
    failed++
    console.log(`  FAIL  ${name}\n        ${error.stack}`)
  }
}

;(async () => {
  await test('only active, not new, reachable owners of two packs', async () => {
    users = [
      user(1), user(2), user(3, { updatedAt: ago(60) }), user(4, { createdAt: ago(10) }),
      user(5, { banned: true }), user(6, { blocked: true }), user(7, { locale: 'de' }),
      user(8, { updatedAt: undefined }), user(9)
    ]
    for (const { _id } of users) packs[_id] = 2
    packs.u2 = 1
    assert.deepStrictEqual(await collect('en_active'), [1, 9])
    assert.deepStrictEqual(await collect('other_active'), [7])
    assert.deepStrictEqual(finds[0].hint, { locale: 1, blocked: 1 })
  })

  await test('nobody is lost or repeated across pages', async () => {
    users = Array.from({ length: 4501 }, (_, i) => user(i + 1))
    for (const { _id } of users) packs[_id] = 3
    const found = await collect('en_active')
    assert.strictEqual(found.length, 4501)
    assert.strictEqual(new Set(found).size, 4501)
  })

  await test('a long stretch with nobody in it still reports in, and stopping closes the query', async () => {
    users = Array.from({ length: 10000 }, (_, i) => user(i + 1, { updatedAt: ago(90) }))
    const cursor = audiences.get('en_active').cursor()
    assert.deepStrictEqual(await cursor.next(), { value: null, done: false })
    await cursor.return()
    assert.ok(closed)
  })

  await test('an active audience has no count', async () => {
    assert.strictEqual(await audiences.get('en_active').count(), null)
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})()
