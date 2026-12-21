// /packs (handlers/packs.js): the tabs fit a phone, a pack button carries the
// page it is on, opening a pack replaces the list in the same message, and
// GIF mode has a button to a chat. Runs without a DB or Telegram.

process.env.BOT_TOKEN = process.env.BOT_TOKEN || '1:test'

const assert = require('assert')
const handlePacks = require('../handlers/packs')

let passed = 0
let failed = 0
const queue = []
const test = (name, fn) => queue.push([name, fn])

const OWNER = 7
const packDoc = (n, fields = {}) => ({
  _id: String(n).padStart(24, 'a'),
  id: String(n).padStart(24, 'a'),
  name: `p${n}_by_TestBot`,
  title: `Pack ${n} :: @TestBot`,
  owner: OWNER,
  packType: 'regular',
  ...fields
})

// find(query).sort().skip(n).limit(n).lean(), honouring _id: { $ne }.
const chain = (packs, query) => {
  let skip = 0
  let limit = Infinity
  const q = {
    sort: () => q,
    skip: (n) => { skip = n; return q },
    limit: (n) => { limit = n; return q },
    lean: async () => packs.filter((p) => !query._id?.$ne || p._id !== query._id.$ne).slice(skip, skip + limit)
  }
  return q
}

function makeCtx ({ data, packs = [], shared = false, inlineType, pack, selected } = {}) {
  const out = { sent: [], edited: [], answers: [] }
  const ctx = {
    chat: { id: 1, type: 'private' },
    from: { id: 1 },
    options: { username: 'TestBot' },
    config: { stickerLinkPrefix: 't.me/addstickers/', emojiLinkPrefix: 't.me/addemoji/' },
    session: { userInfo: { _id: 'u', id: OWNER, inlineType, stickerSet: selected || null, packsCount: { regular: packs.length, custom_emoji: 0, inline: 0 } } },
    state: {},
    i18n: { t: (key, params) => (params ? `${key}:${JSON.stringify(params)}` : key) },
    db: {
      StickerSet: {
        find: (query) => chain(packs, query),
        findOne: (query) => ({ lean: async () => packs.find((p) => p._id === query._id) || null }),
        exists: async (query) => (query['editors.user'] ? shared : false),
        countDocuments: async () => packs.length,
        findById: () => Promise.resolve(pack),
        updateOne: async () => {}
      },
      User: { updateOne: () => Promise.resolve() }
    },
    answerCbQuery: async (text) => { out.answers.push(text) },
    reply: async (text, extra) => { out.sent.push({ text, extra }) },
    replyWithHTML: async (text, extra) => { out.sent.push({ text, extra }) },
    editMessageText: async (text, extra) => { out.edited.push({ text, extra }) }
  }
  if (data) {
    ctx.callbackQuery = { data, message: { message_id: 5, text: 'list' } }
    const m = data.match(/(set_pack):(.*)/)
    ctx.match = m || [data]
  }
  return { ctx, out }
}

const keyboardOf = (screen) => screen.extra.reply_markup.inline_keyboard

test('four tabs go in two rows of two', async () => {
  const { ctx, out } = makeCtx({ packs: [packDoc(1)], shared: true })
  await handlePacks(ctx)
  const keyboard = keyboardOf(out.sent[0])
  assert.deepStrictEqual(keyboard[0].map((b) => b.callback_data), ['packs:type:regular', 'packs:type:custom_emoji'])
  assert.deepStrictEqual(keyboard[1].map((b) => b.callback_data), ['packs:type:inline', 'packs:type:shared'])

  // Three share a row where every label fits a third of it.
  const solo = makeCtx({ packs: [packDoc(1)] })
  const key = solo.ctx.i18n.t
  solo.ctx.i18n.t = (name, params) => (name.startsWith('cmd.packs.types.') ? 'Emoji' : key(name, params))
  await handlePacks(solo.ctx)
  assert.strictEqual(keyboardOf(solo.out.sent[0])[0].length, 3)

  // A label too long for a third ("• ステッカー") moves the third tab down.
  const wide = makeCtx({ packs: [packDoc(1)] })
  wide.ctx.i18n.t = (name, params) => (name.startsWith('cmd.packs.types.') ? 'ステッカー' : key(name, params))
  await handlePacks(wide.ctx)
  assert.deepStrictEqual(keyboardOf(wide.out.sent[0]).slice(0, 2).map((row) => row.length), [2, 1])
})

test('the active tab has a dot, the selected pack a leading check', async () => {
  const packs = [packDoc(1), packDoc(2)]
  const { ctx, out } = makeCtx({ packs, selected: { _id: packs[1]._id } })
  await handlePacks(ctx)
  const keyboard = keyboardOf(out.sent[0])
  assert.strictEqual(keyboard[0][0].text, '• cmd.packs.types.regular')
  assert.ok(!keyboard.flat().some((b) => b.text.endsWith('✓')))
  const titles = keyboard.flat().filter((b) => b.callback_data.startsWith('set_pack:')).map((b) => b.text)
  assert.deepStrictEqual(titles, ['✓ Pack 2', 'Pack 1'], 'selected first')
})

test('the pinned pack is shown once: page 1 holds it and 9 others', async () => {
  const packs = Array.from({ length: 25 }, (_, i) => packDoc(i + 1))
  const selected = { _id: packs[14]._id }
  const seen = []
  for (let page = 0; page < 3; page++) {
    const { ctx, out } = makeCtx({ packs, selected, data: `packs:list:regular:${page}` })
    await handlePacks(ctx)
    const keyboard = keyboardOf(out.edited[0])
    const ids = keyboard.flat().filter((b) => b.callback_data.startsWith('set_pack:')).map((b) => b.callback_data.split(':')[1])
    assert.ok(ids.length <= 10, `${ids.length} on page ${page + 1}`)
    seen.push(...ids)
    const nav = keyboard.find((r) => r.some((b) => /^packs:list:regular:\d+$/.test(b.callback_data) && !b.callback_data.startsWith('packs:type')))
    if (page === 2) assert.deepStrictEqual(nav.map((b) => b.text), ['‹ 2'], 'the last page goes back')
  }
  assert.strictEqual(seen.length, 25)
  assert.strictEqual(new Set(seen).size, 25, 'no pack twice, none lost')
  assert.strictEqual(seen[0], packs[14]._id)
})

test('the page line is in words', async () => {
  const packs = Array.from({ length: 27 }, (_, i) => packDoc(i + 1))
  const { ctx, out } = makeCtx({ packs })
  await handlePacks(ctx)
  assert.ok(out.sent[0].text.includes('cmd.packs.page:{"total":27,"page":1,"pages":3}'), out.sent[0].text)
})

test('titles lose the bot suffix, stray spaces too', async () => {
  const packs = [packDoc(1, { title: 'Pink :: @fStikBot' }), packDoc(2, { title: 'Blue ::@fStikBot ' })]
  const { ctx, out } = makeCtx({ packs })
  await handlePacks(ctx)
  const titles = keyboardOf(out.sent[0]).flat().filter((b) => b.callback_data.startsWith('set_pack:')).map((b) => b.text)
  assert.deepStrictEqual(titles, ['Pink', 'Blue'])
})

test('a pack button carries its list and page, within 64 bytes', async () => {
  const { ctx, out } = makeCtx({ data: 'packs:list:custom_emoji:2', packs: Array.from({ length: 21 }, (_, i) => packDoc(i + 1, { packType: 'custom_emoji' })) })
  await handlePacks(ctx)
  const button = keyboardOf(out.edited[0]).flat().find((b) => b.callback_data.startsWith('set_pack:'))
  assert.strictEqual(button.callback_data, `set_pack:${packDoc(21).id}:list:custom_emoji:2`)
  assert.ok(Buffer.byteLength(button.callback_data) <= 64)
})

test('opening a pack edits the list into its menu, back goes to the same page', async () => {
  const pack = packDoc(3)
  const { ctx, out } = makeCtx({ data: `set_pack:${pack.id}:list:regular:2`, pack })
  await handlePacks(ctx)
  assert.strictEqual(out.sent.length, 0, 'no new message')
  assert.strictEqual(out.edited.length, 1)
  assert.strictEqual(out.answers.length, 1)
  const keyboard = keyboardOf(out.edited[0])
  assert.strictEqual(keyboard[keyboard.length - 1][0].callback_data, 'packs:list:regular:2')
  assert.strictEqual(String(ctx.session.userInfo.stickerSet._id), pack.id, 'the pack is selected')
})

test('an old button with only the id still opens the menu in place', async () => {
  const pack = packDoc(4, { packType: 'custom_emoji' })
  const { ctx, out } = makeCtx({ data: `set_pack:${pack.id}`, pack })
  await handlePacks(ctx)
  assert.strictEqual(out.edited.length, 1)
  const keyboard = keyboardOf(out.edited[0])
  assert.strictEqual(keyboard[keyboard.length - 1][0].callback_data, 'packs:list:custom_emoji:0')
})

test('GIF mode: a button to send it in a chat', async () => {
  const on = makeCtx({ data: 'packs:type:inline', packs: [packDoc(1, { inline: true })], inlineType: 'gif' })
  await handlePacks(on.ctx)
  const rows = keyboardOf(on.out.edited[0])
  const at = rows.findIndex((r) => r.some((b) => b.callback_data === 'set_pack:gif'))
  assert.ok(rows[at][0].text.startsWith('✓ '))
  assert.strictEqual(rows[at + 1][0].switch_inline_query, '')

  const off = makeCtx({ data: 'packs:type:inline', packs: [packDoc(1, { inline: true })], inlineType: 'packs' })
  await handlePacks(off.ctx)
  const plain = keyboardOf(off.out.edited[0]).flat()
  assert.strictEqual(plain.find((b) => b.callback_data === 'set_pack:gif').text, 'cmd.packs.gif_search')
  assert.ok(!plain.some((b) => 'switch_inline_query' in b))

  const tapped = makeCtx({ data: 'set_pack:gif', packs: [packDoc(1, { inline: true })] })
  await handlePacks(tapped.ctx)
  assert.deepStrictEqual(tapped.out.answers.filter(Boolean), ['cmd.packs.gif_on'])
})

test('an empty tab: "no packs yet" only for someone with none', async () => {
  const none = makeCtx({ data: 'packs:type:regular' })
  await handlePacks(none.ctx)
  assert.ok(none.out.edited[0].text.startsWith('cmd.packs.empty') && !none.out.edited[0].text.startsWith('cmd.packs.empty_tab'))
  for (const [data, selected] of [['packs:type:custom_emoji', null], ['packs:type:regular', 'b'.repeat(24)]]) {
    const { ctx, out } = makeCtx({ data, selected })
    await handlePacks(ctx)
    assert.ok(out.edited[0].text.startsWith('cmd.packs.empty_tab'), data)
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
      console.log(`        ${error.stack}`)
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})()
