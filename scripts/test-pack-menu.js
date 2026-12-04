// The owner's pack menu: a flat grid of at most five rows, every button in a
// fixed place (boost stays, as "Boost ✓", once active), catalog behind one
// button. Also the /frame button matcher with its "✓" mark.
// Runs without a DB or Telegram: ctx is a stub.

const assert = require('assert')

process.env.STUDIO_URL = 'https://studio.example'
const { buildPackMenu } = require('../handlers/pack-menu')
const { frameOf } = require('../scenes/pack-frame')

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
const callbacks = (keyboard) => keyboard.flat().map((b) => b.callback_data).filter(Boolean)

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

test('catalog: one button — submenu when published, publish when not', async () => {
  const published = callbacks(await keyboardOf(makeCtx(), pack({ public: true })))
  assert.ok(published.includes(`pack_catalog:${'a'.repeat(24)}`))
  assert.ok(!published.some((c) => c.startsWith('catalog:unpublish')))

  const ready = callbacks(await keyboardOf(makeCtx({ stickers: 10 }), pack()))
  assert.ok(ready.includes(`catalog:publish:${'a'.repeat(24)}`))

  const small = callbacks(await keyboardOf(makeCtx({ stickers: 3 }), pack()))
  assert.ok(!small.some((c) => c.startsWith('catalog:') || c.startsWith('pack_catalog:')))
})

test('hidden pack: restore and delete on separate rows', async () => {
  const keyboard = await keyboardOf(makeCtx(), pack({ hide: true }))
  assert.strictEqual(keyboard.length, 3)
  assert.ok(keyboard[1][0].callback_data.startsWith('hide_pack:'))
  assert.ok(keyboard[2][0].callback_data.startsWith('delete_pack:'))
})

test('frame buttons match with and without the ✓ mark', () => {
  const ctx = { i18n: { t: (key) => ({ 'scenes.frame.types.square': 'Square', 'scenes.frame.types.circle': 'Circle' })[key] || key } }
  assert.strictEqual(frameOf(ctx, 'Square'), 'square')
  assert.strictEqual(frameOf(ctx, '✓ Circle'), 'circle')
  assert.strictEqual(frameOf(ctx, 'Triangle'), null)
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
