// The co-edit menu (handlers/coedit.js): a few members listed in it, more
// behind "Members (N)" with pages; a copy button for the link; a member's
// "Leave" asks before it takes the access away.
// Runs without a DB or Telegram: ctx and db are stubs.

const assert = require('assert')
const Context = require('telegraf/context')
const coedit = require('../utils/coedit')
const composer = require('../handlers/coedit')

let passed = 0
let failed = 0
const queue = []
const test = (name, fn) => queue.push([name, fn])

const PACK_ID = 'a'.repeat(24)
const OWNER = 'b'.repeat(24)

const member = (n) => ({ user: String(n).padStart(24, 'c'), telegramId: n, name: `User ${n}`, role: 'editor' })

const makePack = (count) => ({
  _id: PACK_ID,
  id: PACK_ID,
  name: 'cats_by_TestBot',
  title: 'Cats :: @TestBot',
  owner: OWNER,
  packType: 'regular',
  passcode: 'f'.repeat(32),
  coedit: { migrated: true },
  editors: Array.from({ length: count }, (_, i) => member(i + 1)),
  save: async () => {}
})

// Own data properties, so they shadow Context's getters (callbackQuery, ...).
const own = (target, props) => {
  for (const [key, value] of Object.entries(props)) {
    Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true })
  }
  return target
}

// Runs one button tap through the composer; returns what was shown.
async function tap (data, { pack, userId = OWNER } = {}) {
  const shown = { answers: [] }
  const ctx = own(Object.create(Context.prototype), {
    update: {},
    message: undefined,
    inlineQuery: undefined,
    updateType: 'callback_query',
    updateSubTypes: [],
    callbackQuery: { data },
    from: { id: 1, first_name: 'Me' },
    botInfo: { username: 'TestBot' },
    session: { userInfo: { _id: userId, id: userId, stickerSet: null } },
    config: { stickerLinkPrefix: 't.me/addstickers/', emojiLinkPrefix: 't.me/addemoji/' },
    i18n: { t: (key, params) => (params?.count !== undefined ? `${key}:${params.count}` : key), locale: () => 'en' },
    telegram: {},
    db: {
      StickerSet: { findById: () => Promise.resolve(pack) },
      PackActivity: { exists: async () => false, aggregate: () => Promise.resolve([]) }
    },
    answerCbQuery: async (text) => { shown.answers.push(text) },
    editMessageText: async (text, extra) => {
      shown.text = text
      shown.keyboard = extra.reply_markup.inline_keyboard
    },
    replyWithHTML: async () => { throw new Error('sent a new message') }
  })
  await composer.middleware()(ctx, async () => { shown.unhandled = true })
  return shown
}

const datas = (keyboard) => keyboard.flat().map((b) => b.callback_data).filter(Boolean)

test('three members are listed in the menu', async () => {
  const { keyboard } = await tap(`coedit:${PACK_ID}`, { pack: makePack(3) })
  assert.strictEqual(datas(keyboard).filter((d) => d.startsWith('ce:u:')).length, 3)
  assert.ok(!datas(keyboard).some((d) => d.startsWith('ce:m:')))
})

test('more go behind "Members (N)", every one reachable', async () => {
  const pack = makePack(23)
  const { keyboard } = await tap(`coedit:${PACK_ID}`, { pack })
  assert.ok(!datas(keyboard).some((d) => d.startsWith('ce:u:')), 'no members in the menu itself')
  const button = keyboard.flat().find((b) => b.callback_data === `ce:m:${PACK_ID}:0`)
  assert.strictEqual(button.text, 'coedit.btn.members:23')

  const reached = new Set()
  for (let page = 0; page < 3; page++) {
    const screen = await tap(`ce:m:${PACK_ID}:${page}`, { pack })
    for (const d of datas(screen.keyboard)) if (d.startsWith('ce:u:')) reached.add(d)
    assert.ok(datas(screen.keyboard).includes(`coedit:${PACK_ID}`), 'back to the menu')
  }
  assert.strictEqual(reached.size, 23)

  // A page past the end shows the last one, not an empty list.
  const late = await tap(`ce:m:${PACK_ID}:9`, { pack })
  assert.strictEqual(datas(late.keyboard).filter((d) => d.startsWith('ce:u:')).length, 3)
})

test('a member opened from the list goes back to it', async () => {
  const pack = makePack(5)
  const { keyboard } = await tap(`ce:u:${PACK_ID}:${member(5).user}`, { pack })
  assert.ok(datas(keyboard).includes(`ce:m:${PACK_ID}:0`))
  const few = makePack(2)
  const back = await tap(`ce:u:${PACK_ID}:${member(1).user}`, { pack: few })
  assert.ok(datas(back.keyboard).includes(`coedit:${PACK_ID}`))
})

test('the link has a copy button with the full link', async () => {
  const { keyboard } = await tap(`coedit:${PACK_ID}`, { pack: makePack(0) })
  const copy = keyboard.flat().find((b) => b.copy_text)
  assert.ok(copy, 'copy button')
  assert.strictEqual(copy.copy_text.text, `https://t.me/TestBot?start=s_${'f'.repeat(32)}`)
})

test('leave asks first; only the confirmation removes the member', async () => {
  const removeMember = coedit.removeMember
  const track = coedit.track
  const notify = coedit.notify
  const removed = []
  coedit.removeMember = async (db, pack, userId) => { removed.push(userId) }
  coedit.track = () => {}
  coedit.notify = () => {}
  try {
    const pack = makePack(2)
    const me = member(2).user
    const ask = await tap(`ce:leave:${PACK_ID}`, { pack, userId: me })
    assert.strictEqual(removed.length, 0)
    const confirm = ask.keyboard.flat().find((b) => b.callback_data === `ce:leave:${PACK_ID}:y`)
    assert.strictEqual(confirm.style, 'danger')
    assert.ok(datas(ask.keyboard).includes(`pack_view:${PACK_ID}`), 'back to the pack menu')

    await tap(`ce:leave:${PACK_ID}:y`, { pack, userId: me })
    assert.deepStrictEqual(removed, [me])
  } finally {
    coedit.removeMember = removeMember
    coedit.track = track
    coedit.notify = notify
  }
})

test('removing one member asks first; Back returns to them', async () => {
  const saved = { removeMember: coedit.removeMember, track: coedit.track, notify: coedit.notify }
  const removed = []
  coedit.removeMember = async (db, pack, userId) => { removed.push(userId) }
  coedit.track = () => {}
  coedit.notify = () => {}
  try {
    const data = `ce:rm:${PACK_ID}:${member(2).user}`
    const ask = await tap(data, { pack: makePack(2) })
    assert.strictEqual(ask.text, 'coedit.remove_confirm')
    assert.deepStrictEqual(removed, [])
    assert.deepStrictEqual(datas(ask.keyboard), [`${data}:y`, `ce:u:${PACK_ID}:${member(2).user}`])
    assert.ok(Buffer.byteLength(`${data}:y`) <= 64)
    await tap(`${data}:y`, { pack: makePack(2) })
    assert.deepStrictEqual(removed, [member(2).user])
  } finally {
    Object.assign(coedit, saved)
  }
})

test('a new link asks first: the old one is dead for good', async () => {
  const track = coedit.track
  coedit.track = () => {}
  try {
    const pack = makePack(1)
    const ask = await tap(`coedit:reset:${PACK_ID}`, { pack })
    assert.strictEqual(ask.text, 'coedit.reset_confirm')
    assert.strictEqual(pack.passcode, 'f'.repeat(32))
    assert.deepStrictEqual(datas(ask.keyboard), [`coedit:reset:${PACK_ID}:y`, `coedit:${PACK_ID}`])
    const done = await tap(`coedit:reset:${PACK_ID}:y`, { pack })
    assert.notStrictEqual(pack.passcode, 'f'.repeat(32))
    assert.deepStrictEqual(done.answers, ['coedit.reset'])
  } finally {
    coedit.track = track
  }
})

test('every button is answered and its data fits 64 bytes', async () => {
  const pack = makePack(12)
  for (const data of [`coedit:${PACK_ID}`, `ce:m:${PACK_ID}:1`, `ce:u:${PACK_ID}:${member(12).user}`]) {
    const shown = await tap(data, { pack })
    assert.strictEqual(shown.answers.length, 1, data)
    for (const d of datas(shown.keyboard)) assert.ok(Buffer.byteLength(d) <= 64, d)
  }
})

;(async () => {
  for (const [name, fn] of queue) {
    try {
      await fn()
      passed++
      console.log(`  PASS  ${name}`)
    } catch (error) {
      failed++
      console.log(`  FAIL  ${name}`)
      console.log(`        ${error.message}`)
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})()
