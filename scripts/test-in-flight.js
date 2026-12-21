// What the shutdown waits for (bot.js drainWork): telegraf's stop() resolves
// while handlers run, so they and the users' file queues are waited for apart.
const assert = require('assert')
const fs = require('fs')
const path = require('path')
const Telegraf = require('telegraf')
const inFlight = require('../utils/in-flight')
const userQueue = require('../utils/user-queue')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let failed = 0
const test = async (name, fn) => {
  try {
    await fn()
    console.log(`  PASS  ${name}`)
  } catch (err) {
    failed++
    console.log(`  FAIL  ${name}\n        ${err.message}`)
  }
}

;(async () => {
  await test('a polling bot: every handler started before stop() is finished once idle', async () => {
    let started = 0
    let finished = 0
    let id = 0
    const bot = new Telegraf('1:test', { handlerTimeout: 1 })
    inFlight.trackUpdates(bot)
    bot.catch(() => {})
    bot.telegram.getUpdates = async () => {
      await sleep(10)
      id++
      return [{ update_id: id, message: { text: 'x', chat: { id: 1 }, from: { id: 1 } } }]
    }
    bot.use(async () => {
      started++
      await sleep(150)
      finished++
      if (finished === 1) throw new Error('a failing handler is done as well')
    })
    bot.startPolling()
    await sleep(80)
    await bot.stop()
    assert.ok(started > finished, 'stop() alone leaves handlers running')
    await inFlight.idle()
    assert.strictEqual(finished, started)
    assert.strictEqual(inFlight.size(), 0)
  })

  await test('user-queue idle: waits for every user, waiting files included', async () => {
    await userQueue.idle()
    let done = 0
    const file = async () => { await sleep(20); done++ }
    for (let i = 0; i < 3; i++) userQueue.enqueue(1, file)
    userQueue.enqueue(2, file)
    await userQueue.idle()
    assert.strictEqual(done, 4)
    assert.strictEqual(userQueue._size(), 0)
  })

  // bot.js starts the bot when required, so its wiring is read, not run.
  await test('bot.js tracks updates and drains them after polling stops', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../bot.js'), 'utf8')
    assert.ok(source.includes('inFlight.trackUpdates(bot)'))
    assert.ok(source.includes('bot.stop().then(drainWork)'))
  })

  if (failed) process.exit(1)
  console.log('in-flight test OK')
  process.exit(0)
})()
