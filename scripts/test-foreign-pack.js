// Unit tests for utils/foreign-pack.js — which pack records the bot must not
// add to (prod 2026-12-09: createNewStickerSet with a third-party pack's name,
// "invalid sticker set name is specified").

const assert = require('assert')
const { isForeignPack } = require('../utils/foreign-pack')

let passed = 0
let failed = 0

function test (name, fn) {
  try {
    fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (error) {
    failed++
    console.log(`  FAIL  ${name}`)
    console.log(`        ${error.message}`)
  }
}

const BOT = 'fStikBot'

test('a catalog record of a third-party pack is foreign', () => {
  assert.strictEqual(isForeignPack({ name: 'Cats', create: false, thirdParty: true }, BOT), true)
  assert.strictEqual(isForeignPack({ name: 'cats_by_otherbot', create: false, thirdParty: true }, BOT), true)
})

test('a never-created record whose name is not this bot\'s is foreign', () => {
  assert.strictEqual(isForeignPack({ name: 'cats_by_otherbot', create: false }, BOT), true)
  assert.strictEqual(isForeignPack({ name: '', create: false }, BOT), true)
})

test('packs the bot made are not foreign', () => {
  assert.strictEqual(isForeignPack({ name: 'cats_by_fStikBot', create: true }, BOT), false)
  // Made under an earlier bot username.
  assert.strictEqual(isForeignPack({ name: 'cats_by_OldName', create: true }, BOT), false)
  // Not created in Telegram yet, but named for this bot (any letter case).
  assert.strictEqual(isForeignPack({ name: 'cats_by_fstikbot', create: false }, BOT), false)
})

test('inline packs and missing input are not foreign', () => {
  assert.strictEqual(isForeignPack({ name: 'x', inline: true, create: false }, BOT), false)
  assert.strictEqual(isForeignPack(null, BOT), false)
  // Without the bot's username only the explicit mark counts.
  assert.strictEqual(isForeignPack({ name: 'cats', create: false }, undefined), false)
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
console.log('foreign-pack test OK')
