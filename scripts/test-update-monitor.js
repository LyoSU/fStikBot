// Standalone test for utils/update-monitor.js
// Run: node scripts/test-update-monitor.js
//
// Verifies:
//   1. A Bot API outage of 60 s or more is reported once, after recovery
//   2. A short blip is logged but not reported
//   3. Error text never includes err.message (it carries the token URL)
//   4. Pending updates with a still handled counter alert once, then recover
//   5. A still counter with nothing pending is not a stall
//   6. Pending thresholds still alert

const assert = require('assert')
const { createUpdateMonitor, describeError } = require('../utils/update-monitor')

const silentLog = { error () {}, warn () {}, info () {} }

function setup () {
  const state = { t: Date.UTC(2026, 10, 5, 19, 10, 0), info: { pending_update_count: 0 }, fail: null, handled: 0, sent: [] }
  const monitor = createUpdateMonitor({
    log: silentLog,
    now: () => state.t,
    getWebhookInfo: async () => {
      if (state.fail) throw state.fail
      return state.info
    },
    handledCount: () => state.handled,
    notify: async (text) => { state.sent.push(text) }
  })
  const tick = async (advanceMs = 25000) => { await monitor(); state.t += advanceMs }
  return { state, tick }
}

const tokenUrlError = Object.assign(
  new Error('request to https://api.telegram.org/bot123:SECRET/getWebhookInfo failed, reason: '),
  { type: 'system', code: 'ECONNRESET' }
)
const badGateway = Object.assign(new Error('502: Bad Gateway'), { code: 502, description: 'Bad Gateway' })

;(async () => {
  // 1. Long outage
  {
    const { state, tick } = setup()
    state.fail = badGateway
    await tick(); await tick(); await tick(); await tick() // 4 failed checks, 75 s from first to last
    assert.strictEqual(state.sent.length, 0, 'nothing can be sent during the outage')
    state.fail = null
    state.handled = 5
    await tick()
    assert.strictEqual(state.sent.length, 1)
    assert.match(state.sent[0], /~100s/)
    assert.match(state.sent[0], /19:10–19:11 UTC/)
    assert.match(state.sent[0], /502 Bad Gateway/)
    await tick()
    assert.strictEqual(state.sent.length, 1, 'reported once')
    console.log('  ✓ long outage reported after recovery')
  }

  // 2. Short blip
  {
    const { state, tick } = setup()
    state.fail = badGateway
    await tick()
    state.fail = null
    await tick()
    assert.strictEqual(state.sent.length, 0)
    console.log('  ✓ short blip not reported')
  }

  // 3. No token
  {
    const text = describeError(tokenUrlError)
    assert.strictEqual(text, 'network error ECONNRESET')
    assert.ok(!text.includes('SECRET'))
    const { state, tick } = setup()
    state.fail = tokenUrlError
    await tick(); await tick(); await tick(); await tick()
    state.fail = null
    await tick()
    assert.strictEqual(state.sent.length, 1)
    assert.ok(!state.sent[0].includes('SECRET'))
    assert.ok(!state.sent[0].includes('api.telegram.org'))
    console.log('  ✓ error text keeps the token out')
  }

  // 4. Stall
  {
    const { state, tick } = setup()
    state.handled = 100
    await tick()
    state.info = { pending_update_count: 12 }
    await tick(); await tick()
    assert.strictEqual(state.sent.length, 0, 'two still checks are not yet a stall')
    await tick()
    assert.strictEqual(state.sent.length, 1)
    assert.match(state.sent[0], /No updates handled/)
    await tick()
    assert.strictEqual(state.sent.length, 1, 'alerted once')
    state.handled = 150
    await tick()
    assert.strictEqual(state.sent.length, 2)
    assert.match(state.sent[1], /handled again/)
    console.log('  ✓ stall alerted once and recovery reported')
  }

  // 5. Idle is not a stall
  {
    const { state, tick } = setup()
    state.handled = 100
    for (let i = 0; i < 6; i++) await tick()
    assert.strictEqual(state.sent.length, 0)
    console.log('  ✓ idle bot is not stalled')
  }

  // 6. Pending thresholds
  {
    const { state, tick } = setup()
    state.info = { pending_update_count: 300 }
    state.handled = 1
    await tick()
    assert.strictEqual(state.sent.length, 1)
    assert.match(state.sent[0], /pending updates: <b>300<\/b>/)
    console.log('  ✓ pending threshold still alerts')
  }

  // Default export stays a callable for bot.js.
  assert.strictEqual(typeof require('../utils/update-monitor'), 'function')

  console.log('update-monitor: all passed')
})().catch((err) => {
  console.error(err)
  process.exit(1)
})
