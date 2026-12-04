// The Redis marker of the current mode (utils/scene-marker.js): written when
// a scene is entered, refreshed sparingly, deleted on leave, read once per
// fresh session, and never in the way when Redis is missing or failing.
const assert = require('assert')
const { createSceneMarker, PREFIX } = require('../utils/scene-marker')

let passed = 0
let failed = 0
const test = async (name, fn) => {
  try {
    await fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (err) {
    failed++
    console.log(`  FAIL  ${name}\n        ${err.message}`)
  }
}

const fakeRedis = () => {
  const data = new Map()
  const calls = []
  return {
    status: 'ready',
    data,
    calls,
    set: async (key, value, ex, ttl) => { calls.push(['set', key, ttl]); data.set(key, value) },
    del: async (key) => { calls.push(['del', key]); data.delete(key) },
    get: async (key) => { calls.push(['get', key]); return data.get(key) || null }
  }
}

const quiet = { warn: () => {} }
const flush = () => new Promise((resolve) => setImmediate(resolve))

async function main () {
  console.log('\nscene marker\n')
  const t = 1000
  const now = () => t
  const make = (redis, opts = {}) => createSceneMarker({ redis: () => redis, sessionTtl: 3600, now, logger: quiet, ...opts })
  const KEY = 'user:42'

  await test('entering a mode writes it with the time left as TTL', async () => {
    const redis = fakeRedis()
    const marker = make(redis)
    const session = { __scenes: { current: 'photoClear', expires: t + 900 } }
    marker.sync(KEY, session)
    await flush()
    assert.deepStrictEqual(redis.calls, [['set', PREFIX + KEY, 900]])
    assert.deepStrictEqual(JSON.parse(redis.data.get(PREFIX + KEY)), { c: 'photoClear', e: t + 900 })
  })

  await test('a deadline that moved a little is not rewritten; one that moved > 60 s is', async () => {
    const redis = fakeRedis()
    const marker = make(redis)
    const session = { __scenes: { current: 'photoClear', expires: t + 900 } }
    marker.sync(KEY, session)
    session.__scenes.expires += 30
    marker.sync(KEY, session)
    assert.strictEqual(redis.calls.length, 1)
    session.__scenes.expires += 40
    marker.sync(KEY, session)
    assert.strictEqual(redis.calls.length, 2)
  })

  await test('a wizard (no deadline) lives as long as the session', async () => {
    const redis = fakeRedis()
    const marker = make(redis)
    marker.sync(KEY, { __scenes: { current: 'newPackTitle' } })
    assert.deepStrictEqual(redis.calls, [['set', PREFIX + KEY, 3600]])
  })

  await test('leaving deletes; a session that never had a mode writes nothing', async () => {
    const redis = fakeRedis()
    const marker = make(redis)
    const session = { __scenes: { current: 'deleteSticker', expires: t + 300 } }
    marker.sync(KEY, session)
    session.__scenes = {}
    marker.sync(KEY, session)
    marker.sync(KEY, session)
    marker.sync(KEY, {})
    assert.deepStrictEqual(redis.calls.map((c) => c[0]), ['set', 'del'])
  })

  await test('an expired scene counts as none', async () => {
    const redis = fakeRedis()
    const marker = make(redis)
    const session = { __scenes: { current: 'deleteSticker', expires: t + 300 } }
    marker.sync(KEY, session)
    session.__scenes.expires = t - 1
    marker.sync(KEY, session)
    assert.deepStrictEqual(redis.calls.map((c) => c[0]), ['set', 'del'])
  })

  await test('group sessions are not marked', async () => {
    const redis = fakeRedis()
    make(redis).sync('42:-100', { __scenes: { current: 'photoClear', expires: t + 300 } })
    assert.strictEqual(redis.calls.length, 0)
  })

  await test('load: once per session, returns a live marker', async () => {
    const redis = fakeRedis()
    const marker = make(redis)
    redis.data.set(PREFIX + KEY, JSON.stringify({ c: 'photoClear', e: t + 100 }))
    const session = {}
    assert.deepStrictEqual(await marker.load(KEY, session), { current: 'photoClear', expires: t + 100 })
    assert.strictEqual(await marker.load(KEY, session), null)
    assert.strictEqual(redis.calls.filter((c) => c[0] === 'get').length, 1)
  })

  await test('load: a restored mode is not rewritten until it moves; dropped, it is deleted', async () => {
    const redis = fakeRedis()
    const marker = make(redis)
    redis.data.set(PREFIX + KEY, JSON.stringify({ c: 'photoClear', e: t + 100 }))
    const session = {}
    const m = await marker.load(KEY, session)
    session.__scenes = { current: m.current, expires: m.expires }
    marker.sync(KEY, session)
    assert.strictEqual(redis.calls.length, 1, 'only the read')
    delete session.__scenes
    marker.sync(KEY, session)
    assert.deepStrictEqual(redis.calls[1], ['del', PREFIX + KEY])
  })

  await test('load: nothing past the read window after start', async () => {
    const redis = fakeRedis()
    redis.data.set(PREFIX + KEY, JSON.stringify({ c: 'photoClear', e: t + 100 }))
    const marker = make(redis, { readWindow: 3900, uptime: () => 4000 })
    const session = {}
    assert.strictEqual(await marker.load(KEY, session), null)
    assert.strictEqual(redis.calls.length, 0)
    assert.strictEqual(session.__sceneMark, null, 'still marked as checked')
  })

  await test('no Redis: everything is a no-op', async () => {
    const marker = make(null)
    const session = { __scenes: { current: 'photoClear', expires: t + 300 } }
    marker.sync(KEY, session)
    assert.strictEqual(await marker.load(KEY, {}), null)
    assert.strictEqual(session.__sceneMark, undefined)
  })

  await test('Redis not connected: skipped without waiting', async () => {
    const redis = fakeRedis()
    redis.status = 'reconnecting'
    const marker = make(redis)
    marker.sync(KEY, { __scenes: { current: 'photoClear', expires: t + 300 } })
    assert.strictEqual(await marker.load(KEY, {}), null)
    assert.strictEqual(redis.calls.length, 0)
  })

  await test('a slow read gives up in time; the possible stale marker is deleted next', async () => {
    const redis = fakeRedis()
    redis.get = () => new Promise(() => {})
    const marker = make(redis, { timeoutMs: 20 })
    const session = {}
    const started = Date.now()
    assert.strictEqual(await marker.load(KEY, session), null)
    assert.ok(Date.now() - started < 500)
    marker.sync(KEY, session)
    assert.deepStrictEqual(redis.calls, [['del', PREFIX + KEY]])
  })

  await test('a failed write is retried on the next update', async () => {
    const redis = fakeRedis()
    let fail = true
    const set = redis.set
    redis.set = (...args) => fail ? Promise.reject(new Error('down')) : set(...args)
    const marker = make(redis)
    const session = { __scenes: { current: 'photoClear', expires: t + 300 } }
    marker.sync(KEY, session)
    await flush()
    fail = false
    marker.sync(KEY, session)
    await flush()
    assert.ok(redis.data.has(PREFIX + KEY))
  })

  await test('a garbage value reads as no marker', async () => {
    const redis = fakeRedis()
    redis.data.set(PREFIX + KEY, 'nope')
    assert.strictEqual(await make(redis).load(KEY, {}), null)
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
  console.log('scene marker test OK')
}

main()
