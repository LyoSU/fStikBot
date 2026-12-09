// /round keeps one person's videos from filling the converter: two of them in
// work at a time, the rest wait in the bot, and past the user queue's cap a
// video is refused. No network, no DB: the queue job is a stub.
const assert = require('assert')
process.env.BOT_TOKEN = process.env.BOT_TOKEN || '1:test'

// The converter's side: every job waits until the test finishes it.
const jobs = []
const queueJobPath = require.resolve('../utils/queue-job')
require(queueJobPath)
require.cache[queueJobPath].exports = {
  ...require.cache[queueJobPath].exports,
  runQueueJob: (queue, data, { onQueued } = {}) => new Promise((resolve) => {
    // Job ids nobody is waiting behind: the converter took them at once.
    if (onQueued) onQueued({ id: `job${jobs.length}` })
    jobs.push({ data, finish: () => resolve({ error: 'timeout' }) })
  })
}

const videoRound = require('../scenes/video-round')
const { MAX_PENDING } = require('../utils/user-queue')
const { processVideo, ROUNDS_AT_ONCE } = videoRound._test

let passed = 0
let failed = 0
const test = async (name, fn) => {
  try {
    await fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (err) {
    failed++
    console.log(`  FAIL  ${name}\n        ${err.stack}`)
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

const ctxOf = (userId, sent, session) => ({
  session,
  from: { id: userId },
  chat: { id: userId },
  message: { message_id: 1 },
  i18n: { t: (key) => key, locale: () => 'en' },
  telegram: {
    deleteMessage: async () => {},
    editMessageText: async () => {},
    callApi: async (method, extra) => { sent.push(`${method}:${extra.reaction[0]?.emoji || ''}`) }
  },
  replyWithChatAction: async () => {},
  replyWithHTML: async (text) => { sent.push(text); return { message_id: 2 } }
})

const drainAll = async () => {
  while (jobs.length) {
    jobs.shift().finish()
    await tick()
    await tick()
  }
}

async function main () {
  console.log('\n/round per-user queue\n')

  await test('one person has two videos in the converter; the next starts when one is done', async () => {
    const sent = []
    const waits = [1, 2, 3, 4, 5].map((n) => processVideo(ctxOf(10, sent), `https://x/${n}`))
    await tick()
    assert.strictEqual(jobs.length, ROUNDS_AT_ONCE)
    assert.deepStrictEqual(jobs.map((job) => job.data.fileUrl), ['https://x/1', 'https://x/2'])

    jobs.shift().finish()
    await tick()
    await tick()
    assert.deepStrictEqual(jobs.map((job) => job.data.fileUrl), ['https://x/2', 'https://x/3'])

    await drainAll()
    await Promise.all(waits)
    assert.strictEqual(sent.filter((text) => text === 'scenes.videoRound.error').length, 5)
  })

  await test('someone else\'s video goes to the converter while that person\'s wait', async () => {
    const sent = []
    const waits = [1, 2, 3, 4].map((n) => processVideo(ctxOf(20, sent), `https://a/${n}`))
    waits.push(processVideo(ctxOf(21, sent), 'https://b/1'))
    await tick()
    assert.deepStrictEqual(jobs.map((job) => job.data.fileUrl), ['https://a/1', 'https://a/2', 'https://b/1'])
    await drainAll()
    await Promise.all(waits)
  })

  await test('past the cap a video is refused with the queue-full text, and nothing is lost before it', async () => {
    const sent = []
    const session = {}
    const waits = Array.from({ length: MAX_PENDING + 3 }, (_, n) => processVideo(ctxOf(30, sent, session), `https://c/${n}`))
    await tick()
    // In words once, then a reaction: not a message per refused video.
    assert.strictEqual(sent.filter((text) => text === 'sticker.add.error.queue_full').length, 1)
    assert.strictEqual(sent.filter((text) => text === 'setMessageReaction:🤷').length, 2)
    assert.strictEqual(sent.filter((text) => text === 'setMessageReaction:👀').length, MAX_PENDING - ROUNDS_AT_ONCE)
    let made = 0
    while (jobs.length) {
      jobs.shift().finish()
      made++
      await tick()
      await tick()
    }
    await Promise.all(waits)
    assert.strictEqual(made, MAX_PENDING)
  })

  await test('adding stickers is not held up by the same person\'s circles', async () => {
    const userQueue = require('../utils/user-queue')
    const sent = []
    const waits = [1, 2, 3].map((n) => processVideo(ctxOf(40, sent), `https://d/${n}`))
    await tick()
    let ran = false
    const queued = userQueue.enqueue(40, async () => { ran = true })
    await tick()
    assert.ok(queued.started && ran)
    await drainAll()
    await Promise.all(waits)
  })

  await test('a video the converter has taken says it is being made, not "in queue: 0"', async () => {
    const sent = []
    const wait = processVideo(ctxOf(50, sent), 'https://e/1')
    await tick()
    await tick()
    assert.ok(sent.includes('scenes.videoRound.making'), sent.join(' | '))
    assert.ok(!sent.includes('scenes.videoRound.processing'))
    await drainAll()
    await wait
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main()
