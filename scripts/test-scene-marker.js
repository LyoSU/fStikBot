// The Redis marker of the current mode (utils/scene-marker.js): written when
// a scene is entered, refreshed sparingly, deleted on leave, read once per
// fresh session, and never in the way when Redis is missing or failing.
const assert = require('assert')
const { createSceneMarker, PREFIX, REFRESH_S } = require('../utils/scene-marker')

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

  await test('entering a mode writes it with the time left (plus the refresh window) as TTL', async () => {
    const redis = fakeRedis()
    const marker = make(redis)
    const session = { __scenes: { current: 'photoClear', expires: t + 900 } }
    marker.sync(KEY, session)
    await flush()
    // Kept as long as the session would live, the deadline inside.
    assert.deepStrictEqual(redis.calls, [['set', PREFIX + KEY, 3600 + REFRESH_S]])
    assert.deepStrictEqual(JSON.parse(redis.data.get(PREFIX + KEY)), { c: 'photoClear', e: t + 900 + REFRESH_S })
  })

  await test('the marker never expires before the mode: a deadline moved within the window is covered', async () => {
    const redis = fakeRedis()
    const marker = make(redis)
    const session = { __scenes: { current: 'photoClear', expires: t + 900 } }
    marker.sync(KEY, session)
    // Used 45 s later: the deadline moves 45 s, Redis is not written.
    session.__scenes.expires = t + 945
    marker.sync(KEY, session)
    assert.strictEqual(redis.calls.length, 1)
    const [, , ttl] = redis.calls[0]
    const { e } = JSON.parse(redis.data.get(PREFIX + KEY))
    assert.ok(t + ttl >= session.__scenes.expires, 'Redis TTL outlives the deadline in memory')
    assert.ok(e >= session.__scenes.expires, 'the stored deadline is not earlier either')
    // A restart 5 s past the old deadline still finds the mode.
    const later = createSceneMarker({ redis: () => redis, sessionTtl: 3600, now: () => t + 905, logger: quiet })
    const restored = await later.load(KEY, {})
    assert.strictEqual(restored.current, 'photoClear')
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
    assert.deepStrictEqual(redis.calls, [['set', PREFIX + KEY, 3600 + REFRESH_S]])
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

  await test('a scene past its deadline stays marked while the session holds it', async () => {
    const redis = fakeRedis()
    const marker = make(redis)
    const session = { __scenes: { current: 'deleteSticker', expires: t + 300 } }
    marker.sync(KEY, session)
    session.__scenes.expires = t - 1
    marker.sync(KEY, session)
    assert.deepStrictEqual(redis.calls.map((c) => c[0]), ['set', 'set'])
    assert.ok(redis.data.has(PREFIX + KEY))
    delete session.__scenes
    marker.sync(KEY, session)
    assert.deepStrictEqual(redis.calls.map((c) => c[0]), ['set', 'set', 'del'])
  })

  await test('load: a mode whose deadline passed while the bot was down comes back expired', async () => {
    const redis = fakeRedis()
    // /clear at T, restart at T+10m, photo at T+20m (deadline T+15m).
    redis.data.set(PREFIX + KEY, JSON.stringify({ c: 'photoClear', e: t - 300 }))
    const m = await make(redis).load(KEY, {})
    assert.deepStrictEqual(m, { current: 'photoClear', expires: t - 300 })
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

  await test('Redis not ready on the first read: a later leave still deletes the marker', async () => {
    const redis = fakeRedis()
    redis.data.set(PREFIX + KEY, JSON.stringify({ c: 'deleteSticker', e: t + 200 }))
    redis.status = 'reconnecting'
    const marker = make(redis)
    const session = {}
    assert.strictEqual(await marker.load(KEY, session), null)
    // /cancel while reconnecting: nothing can be deleted yet.
    marker.sync(KEY, session)
    assert.strictEqual(redis.calls.length, 0)
    redis.status = 'ready'
    marker.sync(KEY, session)
    await flush()
    assert.deepStrictEqual(redis.calls, [['del', PREFIX + KEY]])
    assert.ok(!redis.data.has(PREFIX + KEY), 'a second restart finds no /delete')
    assert.strictEqual(session.__sceneMark, null)
  })

  await test('updates arriving together on a fresh session: the first gets the marker, the rest wait for it and get none', async () => {
    const redis = fakeRedis()
    redis.data.set(PREFIX + KEY, JSON.stringify({ c: 'deleteSticker', e: t + 200 }))
    let release
    const get = redis.get
    redis.get = (key) => new Promise((resolve) => { release = () => resolve(get(key)) })
    const marker = make(redis)
    const session = {}
    const order = []
    const first = marker.load(KEY, session).then((m) => { order.push(['first', m && m.current]); if (m) session.__scenes = { current: m.current, expires: m.expires } })
    const second = marker.load(KEY, session).then((m) => { order.push(['second', m && m.current, session.__scenes && session.__scenes.current]) })
    await flush()
    release()
    await Promise.all([first, second])
    assert.deepStrictEqual(order, [['first', 'deleteSticker'], ['second', null, 'deleteSticker']])
    assert.strictEqual(redis.calls.filter((c) => c[0] === 'get').length, 1)
  })

  await test('a slow read gives up in time and leaves the marker alone', async () => {
    const redis = fakeRedis()
    redis.data.set(PREFIX + KEY, JSON.stringify({ c: 'deleteSticker', e: t + 200 }))
    redis.get = () => new Promise(() => {})
    const marker = make(redis, { timeoutMs: 20, uptime: () => 1000 })
    const session = {}
    const started = Date.now()
    assert.strictEqual(await marker.load(KEY, session), null)
    assert.ok(Date.now() - started < 500)
    marker.sync(KEY, session)
    assert.deepStrictEqual(redis.calls, [], 'not deleted: the mode is most likely still on')
    assert.ok(redis.data.has(PREFIX + KEY))
  })

  await test('a failed read (not a slow one) marks the marker for deletion', async () => {
    const redis = fakeRedis()
    redis.get = () => Promise.reject(new Error('boom'))
    const marker = make(redis)
    const session = {}
    assert.strictEqual(await marker.load(KEY, session), null)
    marker.sync(KEY, session)
    assert.deepStrictEqual(redis.calls, [['del', PREFIX + KEY]])
  })

  await test('right after a start the read waits longer', async () => {
    const redis = fakeRedis()
    redis.data.set(PREFIX + KEY, JSON.stringify({ c: 'photoClear', e: t + 200 }))
    const get = redis.get
    redis.get = (key) => new Promise((resolve) => setTimeout(() => resolve(get(key)), 40))
    const marker = make(redis, { timeoutMs: 5, startupTimeoutMs: 1000, uptime: () => 10 })
    const m = await marker.load(KEY, {})
    assert.strictEqual(m && m.current, 'photoClear')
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

  await test('session store: updates arriving together on a cold session share one session', async () => {
    process.env.BOT_TOKEN = process.env.BOT_TOKEN || '1:test'
    const { sessionMiddleware } = require('../bot/session-store')
    const mw = sessionMiddleware()
    const ctxOf = () => ({ from: { id: 777 }, chat: { id: 777, type: 'private' } })
    const a = ctxOf()
    const b = ctxOf()
    let slowDone
    const slow = mw(a, () => new Promise((resolve) => { slowDone = resolve }))
    await flush()
    // The fast one leaves the mode the slow one also saw.
    await mw(b, async () => { b.session.__scenes = {} })
    a.session.__scenes = a.session.__scenes || {}
    slowDone()
    await slow
    assert.strictEqual(a.session, b.session)
    const c = ctxOf()
    await mw(c, async () => {})
    assert.strictEqual(c.session, a.session)
    assert.ok(!c.session.__scenes?.current)
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
  console.log('scene marker test OK')
}

main()
