// The owner's pack menu: a flat grid, every button in a fixed place (boost
// stays, as "Boost ✓", once active), catalog behind one button, "📁 My packs"
// last. The emoji screen, the list origin the menu goes back to, and the
// /frame buttons with the "✓" mark on the current shape.
// Runs without a DB or Telegram: ctx is a stub.

const assert = require('assert')

process.env.STUDIO_URL = 'https://studio.example'
const { buildPackMenu, emojiScreen, parseOrigin } = require('../handlers/pack-menu')
const { frameKeyboard } = require('../scenes/pack-frame')

let passed = 0
let failed = 0
const queue = []
const test = (name, fn) => queue.push([name, fn])

const OWNER_ID = 'u1'

const makeCtx = ({ stickers = 0 } = {}) => ({
  session: { userInfo: { id: OWNER_ID, _id: OWNER_ID, stickerSet: 'a'.repeat(24) } },
  chat: { type: 'private' },
  options: { username: 'TestBot' },
  config: { stickerLinkPrefix: 't.me/addstickers/', emojiLinkPrefix: 't.me/addemoji/' },
  i18n: { t: (key) => key },
  db: { Sticker: { countDocuments: async () => stickers } }
})

const pack = (fields = {}) => ({
  id: 'a'.repeat(24),
  _id: 'a'.repeat(24),
  name: 'cats_by_TestBot',
  title: 'Cats :: @TestBot',
  owner: OWNER_ID,
  packType: 'regular',
  ...fields
})

const keyboardOf = async (ctx, stickerSet) => (await buildPackMenu(ctx, stickerSet)).extra.reply_markup.inline_keyboard

test('owner menu: at most 6 rows above "My packs", no GIF search', async () => {
  for (const fields of [{}, { packType: 'custom_emoji' }, { boost: true, public: true }]) {
    const keyboard = await keyboardOf(makeCtx({ stickers: 20 }), pack(fields))
    assert.ok(keyboard.length - 1 <= 6, `${keyboard.length} rows for ${JSON.stringify(fields)}`)
    assert.ok(!keyboard.flat().some((b) => 'switch_inline_query_current_chat' in b), 'GIF search button')
  }
})

test('boost keeps its place once active', async () => {
  const before = await keyboardOf(makeCtx(), pack())
  const after = await keyboardOf(makeCtx(), pack({ boost: true }))
  const at = (keyboard, prefix) => {
    const r = keyboard.findIndex((row) => row.some((b) => (b.callback_data || '').startsWith(prefix)))
    return [r, keyboard[r]?.findIndex((b) => (b.callback_data || '').startsWith(prefix))]
  }
  assert.deepStrictEqual(at(before, 'boost:'), at(after, 'pack_boosted:'))
  assert.ok(after.flat().some((b) => b.text === 'callback.pack.btn.boost_on'))
})

test('catalog: one button, always there, labelled by state', async () => {
  const published = (await keyboardOf(makeCtx(), pack({ public: true }))).flat()
  assert.ok(published.some((b) => b.callback_data === `pack_catalog:${'a'.repeat(24)}` && b.text === 'callback.pack.btn.catalog_on'))
  assert.ok(!published.some((b) => (b.callback_data || '').startsWith('catalog:unpublish')))

  // A small pack keeps the button too: the tap says how many stickers it needs.
  for (const stickers of [3, 10]) {
    const unpublished = (await keyboardOf(makeCtx({ stickers }), pack())).flat()
    assert.ok(unpublished.some((b) => b.callback_data === `catalog:publish:${'a'.repeat(24)}` && b.text === 'callback.pack.btn.catalog'))
  }
})

test('hide and leave have a row to themselves, above "My packs"', async () => {
  const owner = await keyboardOf(makeCtx(), pack())
  assert.deepStrictEqual(owner[owner.length - 2].map((b) => b.callback_data), [`hide_pack:${'a'.repeat(24)}`])
  assert.ok(owner[0].some((b) => b.web_app), 'Studio shares the first row')

  const ctx = makeCtx()
  ctx.session.userInfo.id = 'u2'
  const coedit = require('../utils/coedit')
  const getAccess = coedit.getAccess
  coedit.getAccess = async () => ({ role: 'editor' })
  try {
    const member = await keyboardOf(ctx, pack())
    assert.deepStrictEqual(member[member.length - 2].map((b) => b.callback_data), [`ce:leave:${'a'.repeat(24)}`])
    assert.deepStrictEqual(member[member.length - 1].map((b) => b.callback_data), ['packs:list:shared:0'])
  } finally {
    coedit.getAccess = getAccess
  }
})

test('rawTitle keeps the bot suffix on the card', async () => {
  const ctx = makeCtx()
  ctx.i18n.t = (key, params) => (params?.title ? `${key}:${params.title}` : key)
  const { text } = await buildPackMenu(ctx, pack(), { rawTitle: true })
  assert.ok(text.includes('Cats :: @TestBot'), text)
  const plain = await buildPackMenu(ctx, pack())
  assert.ok(plain.text.includes('Cats') && !plain.text.includes(':: @TestBot'), plain.text)
})

test('hidden pack: restore and delete on separate rows', async () => {
  const keyboard = await keyboardOf(makeCtx(), pack({ hide: true }))
  assert.strictEqual(keyboard.length, 4)
  assert.ok(keyboard[1][0].callback_data.startsWith('hide_pack:'))
  assert.ok(keyboard[2][0].callback_data.startsWith('delete_pack:'))
  assert.strictEqual(keyboard[3][0].callback_data, 'packs:hidden:regular:0')
})

test('"My packs" goes back to the list the pack was opened from', async () => {
  const ctx = makeCtx()
  const last = (keyboard) => keyboard[keyboard.length - 1][0].callback_data
  assert.strictEqual(last(await keyboardOf(ctx, pack())), 'packs:list:regular:0')
  assert.strictEqual(last(await keyboardOf(ctx, pack({ packType: 'custom_emoji' }))), 'packs:list:custom_emoji:0')
  assert.strictEqual(last(await keyboardOf(ctx, pack({ inline: true }))), 'packs:list:inline:0')
  const opened = await buildPackMenu(ctx, pack(), { back: 'packs:list:regular:3' })
  assert.strictEqual(last(opened.extra.reply_markup.inline_keyboard), 'packs:list:regular:3')
})

test('the page a pack was opened from is kept for the way back, unless it moved to the other list', async () => {
  const ctx = makeCtx()
  const last = async (fields) => { const k = await keyboardOf(ctx, pack(fields)); return k[k.length - 1][0].callback_data }
  ctx.session.packOrigin = { id: 'a'.repeat(24), back: 'packs:list:regular:2' }
  assert.strictEqual(await last({}), 'packs:list:regular:2')
  assert.strictEqual(await last({ hide: true }), 'packs:hidden:regular:0')
  ctx.session.packOrigin.id = 'b'.repeat(24)
  assert.strictEqual(await last({}), 'packs:list:regular:0')
})

test('a pack that is not the selected one: no "send a photo", a button that selects it', async () => {
  const ctx = makeCtx()
  const select = `set_pack:${'a'.repeat(24)}`
  const selected = await buildPackMenu(ctx, pack())
  assert.ok(selected.text.startsWith('callback.pack.set_pack'))
  assert.ok(!selected.extra.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === select))

  ctx.session.userInfo.stickerSet = { _id: 'b'.repeat(24) }
  const other = await buildPackMenu(ctx, pack())
  assert.ok(other.text.includes('Cats</a>') && !other.text.includes('set_pack'), other.text)
  assert.strictEqual(other.extra.reply_markup.inline_keyboard[1][0].callback_data, select)

  const hidden = await keyboardOf(ctx, pack({ hide: true }))
  assert.ok(!hidden.flat().some((b) => b.callback_data === select))
})

test('Mosaic carries its pack', async () => {
  const keyboard = await keyboardOf(makeCtx(), pack({ packType: 'custom_emoji' }))
  assert.ok(keyboard.flat().some((b) => b.callback_data === `mosaic:enter:${'a'.repeat(24)}`))
})

test('list origin: parsed from set_pack data, old buttons carry none', () => {
  assert.strictEqual(parseOrigin(['list', 'custom_emoji', '2']), 'packs:list:custom_emoji:2')
  assert.strictEqual(parseOrigin(['hidden', 'regular', '0']), 'packs:hidden:regular:0')
  assert.strictEqual(parseOrigin([]), null)
  assert.strictEqual(parseOrigin(['list', 'bogus', '1']), null)
  assert.strictEqual(parseOrigin(['list', 'shared', '-4']), 'packs:list:shared:0')
  // The longest set_pack data must fit Telegram's 64 bytes.
  const longest = `set_pack:${'a'.repeat(24)}:hidden:custom_emoji:999`
  assert.ok(Buffer.byteLength(longest) <= 64, `${Buffer.byteLength(longest)} bytes`)
})

test('emoji button: owner and editors, not inline packs or contributors', async () => {
  const has = (keyboard) => keyboard.flat().some((b) => (b.callback_data || '') === `pack_emoji:${'a'.repeat(24)}`)
  assert.ok(has(await keyboardOf(makeCtx(), pack())))
  assert.ok(has(await keyboardOf(makeCtx(), pack({ packType: 'custom_emoji' }))))
  assert.ok(!has(await keyboardOf(makeCtx(), pack({ inline: true }))))

  const coedit = require('../utils/coedit')
  const getAccess = coedit.getAccess
  try {
    for (const [role, expected] of [['editor', true], ['contributor', false]]) {
      coedit.getAccess = async () => ({ role })
      const ctx = makeCtx()
      ctx.session.userInfo.id = 'u2'
      assert.strictEqual(has(await keyboardOf(ctx, pack())), expected, role)
    }
  } finally {
    coedit.getAccess = getAccess
  }
})

test('emoji screen: quick picks with the current one marked, hint for the selected pack', () => {
  const ctx = makeCtx()
  ctx.session.userInfo.stickerSet = null
  ctx.i18n.t = (key, params) => (params?.emoji ? `${key}:${params.emoji}` : key)
  const screen = emojiScreen(ctx, pack({ emojiSuffix: '🔥' }))
  const buttons = screen.extra.reply_markup.inline_keyboard.flat()
  assert.strictEqual(buttons.filter((b) => b.text.startsWith('✓ ')).map((b) => b.text).join(), '✓ 🔥')
  assert.ok(buttons.every((b) => Buffer.byteLength(b.callback_data) <= 64))
  assert.strictEqual(buttons[buttons.length - 1].callback_data, `pack_view:${'a'.repeat(24)}`)
  assert.ok(!screen.text.includes('emoji_any'), 'no /emoji hint for a pack that is not selected')

  ctx.session.userInfo.stickerSet = { _id: 'a'.repeat(24) }
  const own = emojiScreen(ctx, pack(), { back: false })
  assert.ok(own.text.includes('callback.pack.emoji:🌟') && own.text.includes('emoji_any'), own.text)
  assert.ok(!own.extra.reply_markup.inline_keyboard.flat().some((b) => b.callback_data.startsWith('pack_view')))
})

test('emoji pick: saved, said in a toast, back on the menu; contributors refused', async () => {
  const Context = require('telegraf/context')
  const { actions } = require('../handlers/pack-menu')

  const run = async (data, { userId = OWNER_ID } = {}) => {
    const stored = pack({ editors: [{ user: 'u2', role: 'contributor' }] })
    const updates = []
    const out = { answers: [], edited: [] }
    const base = makeCtx()
    base.session.userInfo.id = userId
    base.session.userInfo._id = userId
    base.session.userInfo.stickerSet = { _id: stored._id, emojiSuffix: '🌟' }
    base.db.StickerSet = { findById: () => Promise.resolve(stored), updateOne: async (q, u) => { updates.push(u) } }
    const ctx = Object.create(Context.prototype)
    for (const [key, value] of Object.entries({
      ...base,
      update: {},
      message: undefined,
      inlineQuery: undefined,
      updateType: 'callback_query',
      updateSubTypes: [],
      callbackQuery: { data },
      answerCbQuery: async (text) => { out.answers.push(text) },
      editMessageText: async (text, extra) => { out.edited.push(extra.reply_markup.inline_keyboard) }
    })) Object.defineProperty(ctx, key, { value, writable: true, enumerable: true, configurable: true })

    await actions.middleware()(ctx, async () => {})
    return { out, updates, ctx }
  }

  const id = 'a'.repeat(24)
  const picked = await run(`pack_emoji:${id}:5`)
  assert.deepStrictEqual(picked.updates, [{ $set: { emojiSuffix: '😎' } }])
  assert.deepStrictEqual(picked.out.answers, ['cmd.emoji.pack_done'])
  assert.strictEqual(picked.ctx.session.userInfo.stickerSet.emojiSuffix, '😎', 'the selected pack in the session too')
  assert.ok(picked.out.edited[0].flat().some((b) => b.callback_data === `hide_pack:${id}`), 'back on the menu')

  const screen = await run(`pack_emoji:${id}`)
  assert.strictEqual(screen.out.edited[0].flat().length, 13)

  const refused = await run(`pack_emoji:${id}:1`, { userId: 'u2' })
  assert.deepStrictEqual(refused.updates, [])
  assert.deepStrictEqual(refused.out.answers, ['coedit.no_rights'])
})

test('frame buttons: inline, the current shape marked, Cancel last', () => {
  const ctx = { i18n: { t: (key) => ({ 'scenes.frame.types.square': 'Square', 'scenes.frame.types.circle': 'Circle' })[key] || key } }
  const rows = frameKeyboard(ctx, 'circle').inline_keyboard
  const buttons = rows.flat()
  assert.strictEqual(buttons.find((b) => b.callback_data === 'wiz:frame:circle').text, '✓ Circle')
  assert.strictEqual(buttons.find((b) => b.callback_data === 'wiz:frame:square').text, 'Square')
  assert.strictEqual(buttons.filter((b) => b.text.startsWith('✓')).length, 1)
  assert.deepStrictEqual(rows[rows.length - 1], [{ text: 'scenes.btn.cancel', callback_data: 'scene:cancel' }])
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
