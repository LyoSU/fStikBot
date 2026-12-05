// Unit tests for utils/removebg-priority.js: one person's long album no longer
// holds everyone else's pictures behind it in the removebg queue.

const assert = require('assert')
const { removebgPlace, FREE_RUN } = require('../utils/removebg-priority')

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
    console.log(`        ${error.stack}`)
  }
}

const album = (user, priority, n) => Array.from({ length: n }, () => removebgPlace(user, priority))
const releaseAll = (places) => places.forEach((place) => place.release())

test('the first pictures of an album keep their priority, the rest step down', () => {
  const places = album(1, 10, FREE_RUN + 3)
  assert.deepStrictEqual(places.map((p) => p.priority), [10, 10, 10, 10, 11, 12, 13])
  releaseAll(places)
})

test("another person's one picture goes ahead of the album's tail", () => {
  const places = album(2, 10, 17)
  const other = removebgPlace(3, 10)
  assert.strictEqual(other.priority, 10)
  assert.ok(places.at(-1).priority > other.priority)
  other.release()
  releaseAll(places)
})

test('a Boost album stays ahead of the free chat', () => {
  const places = album(4, 5, 30)
  assert.ok(places.every((p) => p.priority < 10))
  assert.strictEqual(places[0].priority, 5)
  releaseAll(places)
})

test('released pictures free their places; a release twice counts once', () => {
  const first = album(5, 10, FREE_RUN + 2)
  first[0].release()
  first[0].release()
  // FREE_RUN + 1 in work after one release: the next is the (FREE_RUN + 2)th.
  const next = removebgPlace(5, 10)
  assert.strictEqual(next.priority, 10 + 2)
  releaseAll([...first, next])
  const again = removebgPlace(5, 10)
  assert.strictEqual(again.priority, 10)
  again.release()
})

test('no sender: the priority as given', () => {
  const place = removebgPlace(undefined, 15)
  assert.strictEqual(place.priority, 15)
  place.release()
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
