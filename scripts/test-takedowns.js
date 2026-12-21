// Unit tests for utils/takedowns.js: reading the document id out of a file_id,
// and which files may not go into a pack. No DB or Telegram connection needed.

process.env.LOG_LEVEL = 'silent'
const assert = require('assert')
const { documentIdOf, takenDown, TAKEN_DOWN } = require('../utils/takedowns')
const { failureReason } = require('../utils/failure-reason')

let passed = 0
let failed = 0

async function test (name, fn) {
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

// Two thumbnails of one getStickerSet (the vectors of fstikbot-api's test/file-key.test.js).
const REAL = 'AAMCAgADFQABavxKYDWsMd7lDHhR8WFRYRpLnsIAAgEAA8A2TxMYLnMwqz8tUQEAB20AAz0E'
const REAL_NEXT = 'AAMCAgADGQEYd3xZavxHcA71YaIHO1rAzRyuZ4Vx01sAAgIAA8A2TxMI9W5F-oSnWQEAB20AAz0E'
const REAL_ID = '1391391008142393345'
const REAL_NEXT_ID = '1391391008142393346'

const zeroEncode = (bytes) => {
  const out = []
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 0) { out.push(bytes[i]); continue }
    let n = 1
    while (bytes[i + 1] === 0 && n < 250) { n++; i++ }
    out.push(0, n)
  }
  return Buffer.from(out)
}

// A sticker's file_id, with a file reference of any length.
const fileId = (id, { reference = Buffer.alloc(0), accessHash = 7n } = {}) => {
  const head = Buffer.alloc(8)
  head.writeInt32LE(8 | (reference.length ? 1 << 25 : 0), 0)
  head.writeInt32LE(2, 4)
  const length = reference.length < 254
    ? Buffer.from([reference.length])
    : Buffer.from([254, reference.length & 255, reference.length >> 8, 0])
  let ref = reference.length ? Buffer.concat([length, reference]) : reference
  ref = Buffer.concat([ref, Buffer.alloc((4 - ref.length % 4) % 4)])
  const ids = Buffer.alloc(16)
  ids.writeBigInt64LE(id, 0)
  ids.writeBigInt64LE(accessHash, 8)
  return zeroEncode(Buffer.concat([head, ref, ids, Buffer.from([61, 4])])).toString('base64url')
}

// The model, holding these document ids.
const list = (...ids) => {
  const model = { asked: [] }
  model.find = ({ _id: { $in } }) => {
    model.asked.push($in)
    const query = { select: () => query, maxTimeMS: () => query, lean: async () => $in.filter((id) => ids.includes(id)).map((_id) => ({ _id })) }
    return query
  }
  return model
}

;(async () => {
  await test('the document id is read from real ids', () => {
    assert.strictEqual(documentIdOf(REAL), REAL_ID)
    assert.strictEqual(documentIdOf(REAL_NEXT), REAL_NEXT_ID)
  })

  await test('it does not depend on the file reference or the access hash', () => {
    for (const length of [0, 1, 25, 29, 253, 254, 300]) {
      assert.strictEqual(documentIdOf(fileId(5n ** 20n, { reference: Buffer.alloc(length, 9), accessHash: BigInt(length + 1) })), String(5n ** 20n), `reference of ${length}`)
    }
  })

  await test('what can\'t be read has no id', () => {
    for (const id of ['', 'F', 'CAACAgIAAxkBAAEBc2Fk1234567890abcdef', '________________', undefined, null, 42]) {
      assert.strictEqual(documentIdOf(id), null, String(id))
    }
  })

  await test('only the files on the list are refused, by any of their file_ids', async () => {
    const later = fileId(BigInt(REAL_ID), { reference: Buffer.alloc(20, 3) })
    const refused = await takenDown([REAL, REAL_NEXT, later, undefined], list(REAL_ID))
    assert.deepStrictEqual([...refused], [REAL, later])
  })

  await test('nothing to look up asks nothing', async () => {
    const model = list(REAL_ID)
    assert.strictEqual((await takenDown([undefined, 'F'], model)).size, 0)
    assert.strictEqual(model.asked.length, 0)
  })

  await test('a list that can\'t be read refuses nothing', async () => {
    const model = { find: () => { throw new Error('db down') } }
    assert.strictEqual((await takenDown([REAL], model)).size, 0)
  })

  await test('the refusal has its own name in the metrics', () => {
    assert.strictEqual(failureReason(TAKEN_DOWN), 'taken_down')
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})()
