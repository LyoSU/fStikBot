// The owner's pack menu: a flat grid of at most five rows, every button in a
// fixed place (boost stays, as "Boost ✓", once active), catalog behind one
// button. Also the /frame buttons with the "✓" mark on the current shape.
// Runs without a DB or Telegram: ctx is a stub.

const assert = require('assert')

process.env.STUDIO_URL = 'https://studio.example'
const { buildPackMenu } = require('../handlers/pack-menu')
const { frameKeyboard } = require('../scenes/pack-frame')

let passed = 0
let failed = 0
const queue = []
const test = (name, fn) => queue.push([name, fn])

const OWNER_ID = 'u1'

const makeCtx = ({ stickers = 0 } = {}) => ({
  session: { userInfo: { id: OWNER_ID, _id: OWNER_ID } },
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

test('owner menu: at most 5 rows, no GIF search', async () => {
  for (const fields of [{}, { packType: 'custom_emoji' }, { boost: true, public: true }]) {
    const keyboard = await keyboardOf(makeCtx({ stickers: 20 }), pack(fields))
    assert.ok(keyboard.length <= 5, `${keyboard.length} rows for ${JSON.stringify(fields)}`)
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

test('hide and leave have the bottom row to themselves', async () => {
  const owner = await keyboardOf(makeCtx(), pack())
  assert.deepStrictEqual(owner[owner.length - 1].map((b) => b.callback_data), [`hide_pack:${'a'.repeat(24)}`])
  assert.ok(owner[0].some((b) => b.web_app), 'Studio shares the first row')

  const ctx = makeCtx()
  ctx.session.userInfo.id = 'u2'
  const coedit = require('../utils/coedit')
  const getAccess = coedit.getAccess
  coedit.getAccess = async () => ({ role: 'editor' })
  try {
    const member = await keyboardOf(ctx, pack())
    assert.deepStrictEqual(member[member.length - 1].map((b) => b.callback_data), [`ce:leave:${'a'.repeat(24)}`])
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
  assert.strictEqual(keyboard.length, 3)
  assert.ok(keyboard[1][0].callback_data.startsWith('hide_pack:'))
  assert.ok(keyboard[2][0].callback_data.startsWith('delete_pack:'))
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
