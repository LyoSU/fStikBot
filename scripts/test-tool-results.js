// The buttons under the tools' results: /clear's "Another variant" counts
// the variants and stops after the last, /round's failure offers to try
// again, and /about's "All packs" is one message with pages instead of a
// burst of messages.
// No network, no DB: ctx is a hand-rolled stub.
const assert = require('assert')
process.env.BOT_TOKEN = process.env.BOT_TOKEN || '1:test'
const photoClear = require('../scenes/photo-clear')
const videoRound = require('../scenes/video-round')
const packAbout = require('../scenes/pack-about')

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

const i18n = { t: (key, vars) => `${key}${vars ? JSON.stringify(vars) : ''}` }

// An owner with 120 packs.
const OWNER = 77
const packs = Array.from({ length: 120 }, (_, i) => ({ name: `p${i}`, title: `Pack ${i}`, packType: 'regular', public: true }))

const aboutCtx = (data, message) => {
  const sent = []
  const edits = []
  const markups = []
  const ctx = {
    from: { id: 1 },
    chat: { id: 1, type: 'private' },
    session: {},
    config: { stickerLinkPrefix: 't.me/addstickers/', emojiLinkPrefix: 't.me/addemoji/' },
    i18n,
    callbackQuery: { data, message },
    match: data.match(/^about_packs:(\d+):(\d+)$/),
    db: { StickerSet: { find: () => ({ select: () => ({ sort: () => ({ limit: () => ({ lean: async () => packs }) }) }) }) } },
    answerCbQuery: async () => {},
    replyWithHTML: async (text, extra) => { sent.push({ text, extra }); return { message_id: 50 } },
    editMessageText: async (text, extra) => { edits.push({ text, extra }) },
    editMessageReplyMarkup: async (markup) => { markups.push(markup) }
  }
  return { ctx, sent, edits, markups }
}
const dataOf = (keyboard) => keyboard.flat().map((b) => b.callback_data)

async function main () {
  console.log('\ntool results\n')

  await test('/clear: "Another variant 2/3", then 3/3, then none', () => {
    const labels = [0, 1, 2].map((index) => photoClear.resultKeyboard({ i18n }, index))
    assert.deepStrictEqual(dataOf(labels[0]), ['add_sticker', 'clear_retry:1'])
    assert.strictEqual(labels[0][1][0].text, 'scenes.photoClear.retry 2/3')
    assert.deepStrictEqual(dataOf(labels[1]), ['add_sticker', 'clear_retry:2'])
    assert.strictEqual(labels[1][1][0].text, 'scenes.photoClear.retry 3/3')
    assert.deepStrictEqual(dataOf(labels[2]), ['add_sticker'], 'no way round to the first result again')
  })

  await test('/round: a failed try carries round_make', () => {
    const { reply_markup: markup } = videoRound.retryKeyboard({ i18n })
    assert.deepStrictEqual(dataOf(markup.inline_keyboard), ['round_make'])
  })

  const card = {
    message_id: 40,
    reply_markup: { inline_keyboard: [[{ text: 'File', callback_data: 'about_file' }], [{ text: 'All', callback_data: `about_packs:${OWNER}:0` }]] }
  }

  await test('/about "All packs" under a card: one message with page 1 of 3, the card keeps "File"', async () => {
    const { ctx, sent, edits, markups } = aboutCtx(`about_packs:${OWNER}:0`, card)
    await packAbout.sendAllPacks(ctx)
    assert.strictEqual(sent.length, 1, 'one message, not one per 50 packs')
    assert.strictEqual(edits.length, 0)
    assert.ok(sent[0].text.includes('Pack 0') && sent[0].text.includes('Pack 49') && !sent[0].text.includes('Pack 50'))
    assert.deepStrictEqual(dataOf(sent[0].extra.reply_markup.inline_keyboard), ['show_all_packs', `about_packs:${OWNER}:50`])
    assert.strictEqual(sent[0].extra.reply_markup.inline_keyboard[0][0].text, '1/3')
    assert.deepStrictEqual(dataOf(markups[0].inline_keyboard), ['about_file'], 'the button that opened it goes')
  })

  await test('/about: the arrows turn the page in place', async () => {
    const pageMessage = { message_id: 50, reply_markup: { inline_keyboard: [[{ text: '1/3', callback_data: 'show_all_packs' }, { text: '›', callback_data: `about_packs:${OWNER}:50` }]] } }
    const { ctx, sent, edits } = aboutCtx(`about_packs:${OWNER}:100`, pageMessage)
    await packAbout.sendAllPacks(ctx)
    assert.strictEqual(sent.length, 0)
    assert.strictEqual(edits.length, 1)
    assert.ok(edits[0].text.includes('Pack 100') && edits[0].text.includes('Pack 119'))
    assert.deepStrictEqual(dataOf(edits[0].extra.reply_markup.inline_keyboard), [`about_packs:${OWNER}:50`, 'show_all_packs'], 'the last page has no "›"')
  })

  await test('/about: a lookup\'s button (skip 50) opens page 2', async () => {
    const lookup = { message_id: 41, reply_markup: { inline_keyboard: [[{ text: 'All', callback_data: `about_packs:${OWNER}:50` }]] } }
    const { ctx, sent } = aboutCtx(`about_packs:${OWNER}:50`, lookup)
    await packAbout.sendAllPacks(ctx)
    assert.ok(sent[0].text.includes('Pack 50') && !sent[0].text.includes('Pack 49<'))
    assert.strictEqual(sent[0].extra.reply_markup.inline_keyboard[0][1].text, '2/3')
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
  console.log('tool results test OK')
  process.exit(0)
}

main()
