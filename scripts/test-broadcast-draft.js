// The broadcast draft card (scenes/broadcast.js) driven through telegraf's own
// Stage, the typed buttons (broadcast/buttons.js) and times
// (broadcast/schedule.js), and the status card (handlers/admin/messaging.js).

process.env.BROADCAST_TIME_ZONE = 'Europe/Kyiv'
process.env.BOT_TOKEN = process.env.MAIN_BOT_TOKEN = '1:test'

const assert = require('assert')
const path = require('path')

const stub = (file, exports) => {
  const id = require.resolve(path.join(__dirname, '..', file))
  require.cache[id] = { id, filename: id, loaded: true, exports }
}
stub('database', { db: {} })
let releaseCount = null
stub('broadcast/audiences', {
  list: () => [{ key: 'en', label: 'English' }, { key: 'none', label: 'Nobody' }],
  get: (key) => ({
    en: { label: 'English', count: () => releaseCount ? new Promise((resolve) => releaseCount.push(resolve)) : Promise.resolve(90000) },
    none: { label: 'Nobody', count: async () => 0 }
  }[key] || null)
})

const Stage = require('telegraf/stage')
const Context = require('telegraf/context')
const { parseButtons } = require('../broadcast/buttons')
const { parseWhen, formatWhen, formatDuration } = require('../broadcast/schedule')
const { width, roomFor } = require('../utils/button-width')
const scenes = require('../scenes/broadcast')
const messaging = require('../handlers/admin/messaging')

let passed = 0
let failed = 0
const test = async (name, fn) => {
  try {
    await fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (error) {
    failed++
    console.log(`  FAIL  ${name}\n        ${error.stack}`)
  }
}

// One admin's private chat: every call to Telegram is recorded, `live` is the
// latest text and buttons of every message.
const makeChat = ({ refuse, campaigns = {} } = {}) => {
  const session = { userInfo: { _id: 'admin' } }
  const calls = []
  const created = []
  const live = new Map()
  let nextId = 100
  const telegram = {
    callApi: async (method, payload) => {
      calls.push({ method, payload })
      if (refuse && refuse(method, payload)) throw Object.assign(new Error('refused'), { code: 400, description: 'Bad Request: BUTTON_URL_INVALID' })
      if (/^send/.test(method)) {
        live.set(++nextId, { ...payload })
        return { message_id: nextId }
      }
      if (method === 'editMessageText') live.set(payload.message_id, { ...payload })
      if (method === 'editMessageReplyMarkup') live.set(payload.message_id, { ...live.get(payload.message_id), reply_markup: payload.reply_markup })
      return true
    }
  }
  const query = (value) => ({ lean: async () => value })
  const db = {
    Broadcast: {
      create: async (doc) => { created.push(doc); return { _id: 'c'.repeat(24) } },
      findById: (id) => query(campaigns[id] || null)
    }
  }
  const stage = new Stage(scenes)
  const handle = async (update) => {
    const ctx = new Context({ update_id: 1, ...update }, telegram, { username: 'bot' })
    ctx.session = session
    ctx.db = db
    ctx.replyWithHTML = (text, extra) => telegram.callApi('sendMessage', { chat_id: 1, text, ...extra })
    ctx.editMessageText = (text, extra) => telegram.callApi('editMessageText', { chat_id: 1, message_id: ctx.callbackQuery.message.message_id, text, ...extra })
    ctx.editMessageReplyMarkup = (markup) => telegram.callApi('editMessageReplyMarkup', { chat_id: 1, message_id: ctx.callbackQuery.message.message_id, reply_markup: markup })
    ctx.answerCbQuery = (text, alert) => telegram.callApi('answerCallbackQuery', { text, alert })
    await stage.middleware()(ctx, () => messaging.middleware()(ctx, async () => {}))
  }
  const from = { id: 1 }
  const chat = { id: 1, type: 'private' }
  const last = () => live.get(Math.max(...live.keys()))
  const buttonsOf = (message) => (message.reply_markup?.inline_keyboard || []).flat()
  return {
    session,
    calls,
    created,
    live,
    last,
    labels: () => buttonsOf(last()).map((b) => b.text),
    send: (message) => handle({ message: { message_id: ++nextId, from, chat, date: 1, ...message } }),
    data: (data, messageId = Math.max(...live.keys())) => handle({ callback_query: { id: '1', from, data, message: { message_id: messageId, chat } } }),
    tap (label, message = last()) {
      const button = buttonsOf(message).find((b) => b.text.includes(label))
      assert.ok(button, `no button "${label}" among: ${buttonsOf(message).map((b) => b.text).join(', ')}`)
      const id = [...live].find(([, m]) => m === message)[0]
      return this.data(button.callback_data, id)
    }
  }
}

const withDraft = async (options, message = { text: 'Hello & welcome' }) => {
  const chat = makeChat(options)
  await chat.data('admin:messaging:create', 1)
  await chat.send(message)
  return chat
}

;(async () => {
  console.log('\ntyped buttons\n')

  await test('a line is a row, | splits a row', () => {
    const { rows } = parseButtons('Open - https://a.com/x-y\n\nOne — t.me/one | Two @two_chan')
    assert.deepStrictEqual(rows, [
      [{ text: 'Open', url: 'https://a.com/x-y' }],
      [{ text: 'One', url: 'https://t.me/one' }, { text: 'Two', url: 'https://t.me/two_chan' }]
    ])
  })
  await test('a dash and a colon inside the label stay', () => {
    assert.strictEqual(parseButtons('Sale: 50 - 70% - https://a.com').rows[0][0].text, 'Sale: 50 - 70%')
  })
  await test('a line with no link names itself', () => {
    assert.ok(/^Line 2/.test(parseButtons('Ok - https://a.com\nNo link here').error))
    assert.ok(parseButtons('https://a.com').error, 'a link with no label')
    assert.ok(parseButtons('X - https://localhost').error)
    assert.ok(parseButtons('').error)
  })

  console.log('\ntimes\n')

  const now = new Date('2026-12-19T10:00:00Z') // 12:00 in Kyiv
  const at = (text) => parseWhen(text, now).date?.toISOString()
  await test('a clock time is today, or tomorrow once it has passed', () => {
    assert.strictEqual(at('18:30'), '2026-12-19T16:30:00.000Z')
    assert.strictEqual(at('9:00'), '2026-12-20T07:00:00.000Z')
  })
  await test('a date rolls to next year only from afar', () => {
    assert.strictEqual(at('24.12 18:30'), '2026-12-24T16:30:00.000Z')
    assert.strictEqual(at('12.01 09:00'), '2027-01-12T07:00:00.000Z')
    assert.strictEqual(parseWhen('19.12 11:59', now).error, 'past')
  })
  await test('summer time and impossible dates', () => {
    assert.strictEqual(at('01.07.2027 12:00'), '2027-07-01T09:00:00.000Z')
    assert.strictEqual(parseWhen('28.03.2027 03:30', now).error, 'format', 'the skipped hour')
    assert.strictEqual(parseWhen('31.02.2027 10:00', now).error, 'format')
    assert.strictEqual(parseWhen('tomorrow', now).error, 'format')
  })
  await test('times name their zone', () => {
    assert.ok(/24 Dec 2026.*18:30 \(Kyiv\)/.test(formatWhen(new Date('2026-12-24T16:30:00Z'))))
    assert.strictEqual(formatDuration(3600 * 15), 'about 15 h')
  })

  console.log('\nthe draft\n')

  await test('the post opens the card, named after the post', async () => {
    const chat = await withDraft()
    assert.ok(/Name:<\/b> Hello &amp; welcome/.test(chat.last().text))
    assert.ok(!chat.labels().some((l) => l.includes('Publish')), 'no publishing without an audience')
  })

  await test('audience, time, publish, confirm', async () => {
    const chat = await withDraft()
    await chat.tap('Choose the audience')
    await chat.tap('English')
    assert.ok(/90,000 users<\/b>, about 1 h/.test(chat.last().text), chat.last().text)
    await chat.tap('Time')
    await chat.send({ text: '23:59' })
    await chat.tap('Publish')
    assert.strictEqual(chat.created.length, 0, 'asks first')
    await chat.tap('Yes, schedule it')
    const [doc] = chat.created
    assert.strictEqual(doc.audience.type, 'en')
    assert.strictEqual(doc.audience.snapshotCount, 90000)
    assert.ok(doc.scheduledAt > new Date())
    assert.strictEqual(chat.session.__scenes?.current, undefined, 'the mode is over')
  })

  await test('two quick taps on the confirmation make one campaign', async () => {
    const chat = await withDraft()
    await chat.tap('Choose the audience')
    await chat.tap('English')
    await chat.tap('Publish')
    const card = chat.last()
    await Promise.all([chat.tap('Yes, send it', card), chat.tap('Yes, send it', card)])
    assert.strictEqual(chat.created.length, 1)
  })

  await test('an empty audience is not published', async () => {
    const chat = await withDraft()
    await chat.tap('Choose the audience')
    await chat.tap('Nobody')
    await chat.tap('Publish')
    assert.ok(chat.calls.some((c) => c.method === 'answerCallbackQuery' && c.payload.alert))
    assert.ok(!chat.labels().some((l) => l.includes('Yes')))
  })

  await test('a slow count does not overwrite the panel opened meanwhile', async () => {
    const chat = await withDraft()
    releaseCount = []
    await chat.tap('Choose the audience')
    const counting = chat.tap('English')
    while (!releaseCount.length) await new Promise((resolve) => setImmediate(resolve))
    await chat.tap('Time')
    releaseCount[0](5)
    releaseCount = null
    await counting
    assert.ok(/When to send/.test(chat.last().text))
    await chat.tap('Back')
    assert.ok(/5 users/.test(chat.last().text))
  })

  await test('buttons are added below, shown on the post, removed by a tap', async () => {
    const chat = await withDraft()
    await chat.tap('Buttons')
    await chat.send({ text: 'A - https://a.com | B - https://b.com' })
    await chat.send({ text: 'C - https://c.com' })
    const shown = chat.calls.filter((c) => c.payload.text === 'Hello & welcome').pop()
    assert.strictEqual(shown.payload.reply_markup.inline_keyboard.length, 2)
    const editor = chat.last()
    await chat.tap('✖️ A', editor)
    await chat.data(editor.reply_markup.inline_keyboard[0][0].callback_data)
    assert.deepStrictEqual(chat.session.scene.draft.message.replyMarkup.inline_keyboard.flat().map((b) => b.text), ['B', 'C'],
      'the second quick tap removes nothing')
  })

  await test('buttons Telegram refuses are not kept', async () => {
    const chat = await withDraft({ refuse: (method, p) => JSON.stringify(p.reply_markup || {}).includes('https://bad.com') })
    await chat.tap('Buttons')
    await chat.send({ text: 'Bad - https://bad.com' })
    assert.strictEqual(chat.session.scene.draft.message.replyMarkup, null)
    assert.ok(/Not added/.test(chat.last().text))
  })

  await test('a new post keeps the buttons and the settings', async () => {
    const chat = await withDraft()
    await chat.tap('Buttons')
    await chat.send({ text: 'A - https://a.com' })
    await chat.tap('Back')
    await chat.tap('Choose the audience')
    await chat.tap('English')
    await chat.tap('New post')
    await chat.send({ photo: [{ file_id: 'p' }], caption: 'New one' })
    const { draft } = chat.session.scene
    assert.strictEqual(draft.message.type, 'photo')
    assert.strictEqual(draft.message.replyMarkup.inline_keyboard[0][0].text, 'A')
    assert.strictEqual(draft.audience, 'en')
  })

  await test('an album is refused once', async () => {
    const chat = makeChat()
    await chat.data('admin:messaging:create', 1)
    for (let i = 0; i < 3; i++) await chat.send({ photo: [{ file_id: `p${i}` }], media_group_id: 'g' })
    assert.strictEqual(chat.calls.filter((c) => /album/.test(c.payload.text || '')).length, 1)
    assert.strictEqual(chat.session.scene.draft, undefined)
  })

  await test('an older card does nothing', async () => {
    const chat = await withDraft()
    const old = Math.max(...chat.live.keys())
    await chat.tap('Preview')
    await chat.data('broadcast:draft:time', old)
    assert.strictEqual(chat.session.scene.draft.panel, 'card')
  })

  await test('a card from before a restart says so', async () => {
    const chat = makeChat()
    await chat.data('broadcast:draft:publish', 50)
    assert.ok(chat.calls.some((c) => c.method === 'answerCallbackQuery' && /closed/.test(c.payload.text)))
  })

  await test('labels fit a phone', async () => {
    const chat = await withDraft()
    const check = () => {
      for (const row of chat.last().reply_markup.inline_keyboard) {
        for (const b of row) assert.ok(width(b.text) <= roomFor(row.length), `"${b.text}" in a row of ${row.length}`)
      }
    }
    check()
    for (const panel of ['Time', 'Buttons', 'Name', 'Discard']) {
      await chat.tap(panel)
      check()
      await chat.tap('Back')
    }
  })

  console.log('\nthe status card\n')

  const id = 'a'.repeat(24)
  const campaign = {
    _id: id,
    name: 'Sale <1>',
    status: 'sending',
    audience: { type: 'en' },
    message: { type: 'text', data: { text: 'Hi' }, replyMarkup: null },
    scheduledAt: new Date(),
    startedAt: new Date(),
    progress: { total: 1000, sent: 400, failed: 100, materialized: true },
    errorCounts: { blocked: 100 },
    errorSamples: []
  }

  await test('progress counts everyone dealt with', async () => {
    const chat = makeChat({ campaigns: { [id]: campaign } })
    await chat.data(`admin:messaging:status:${id}`, 7)
    const card = chat.live.get(7)
    assert.ok(/50%/.test(card.text), card.text)
    assert.ok(/blocked the bot: 100/.test(card.text))
    assert.ok(/Sale &lt;1&gt;/.test(card.text))
    for (const row of card.reply_markup.inline_keyboard) {
      for (const b of row) assert.ok(width(b.text) <= roomFor(row.length), b.text)
    }
  })

  await test('collecting shows how far it got', async () => {
    const collecting = { ...campaign, progress: { total: 329166, collected: 45000, sent: 0, failed: 0, materialized: false } }
    const chat = makeChat({ campaigns: { [id]: collecting } })
    await chat.data(`admin:messaging:status:${id}`, 7)
    assert.ok(/Collecting the audience… 45,000 of about 329,166/.test(chat.live.get(7).text), chat.live.get(7).text)
  })

  await test('a campaign is copied into a new draft', async () => {
    const chat = makeChat({ campaigns: { [id]: campaign } })
    await chat.data(`admin:messaging:copy:${id}`, 7)
    const { draft } = chat.session.scene
    assert.strictEqual(draft.name, 'Sale <1>')
    assert.strictEqual(draft.audience, 'en')
    assert.strictEqual(draft.count, 90000)
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})()
