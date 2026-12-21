// SVG from a user must never reach librsvg (utils/sniff-media.js isRasterImage):
// a tiny file of nested <use> renders for minutes. Checked by the bytes, since
// the mime type is the sender's.
const assert = require('assert')
const fs = require('fs')
const path = require('path')
const sharp = require('sharp')
const { isRasterImage } = require('../utils/sniff-media')
const { generatePreview } = require('../utils/mosaic-preview')
const { splitImage } = require('../utils/mosaic-split')

let passed = 0
let failed = 0
const test = async (name, fn) => {
  try {
    await fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (error) {
    failed++
    console.log(`  FAIL  ${name}\n        ${error.message}`)
  }
}

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"><rect width="400" height="400" fill="red"/></svg>'

;(async () => {
  const photo = sharp({ create: { width: 400, height: 400, channels: 3, background: 'red' } })

  await test('every raster format sharp writes passes', async () => {
    for (const format of ['jpeg', 'png', 'webp', 'gif', 'tiff', 'avif']) {
      assert.ok(isRasterImage(await photo.clone().toFormat(format).toBuffer()), format)
    }
  })

  await test('SVG is refused, however it starts', () => {
    const forms = [SVG, `<?xml version="1.0"?>${SVG}`, `\n  <!-- x -->${SVG}`, `\ufeff${SVG}`]
    for (const form of forms) assert.strictEqual(isRasterImage(Buffer.from(form)), false, form.slice(0, 20))
    assert.strictEqual(isRasterImage(Buffer.from(SVG, 'utf16le')), false)
    assert.strictEqual(isRasterImage(null), false)
  })

  await test('an SVG behind a fake image signature is not rendered by sharp', async () => {
    for (const magic of ['GIF89a', 'RIFF0000WEBP', '    ftypheic', '\xff\xd8\xff', 'II*\0']) {
      const buf = Buffer.concat([Buffer.from(magic, 'latin1'), Buffer.from(SVG)])
      await assert.rejects(sharp(buf, { failOn: 'none' }).png().toBuffer(), undefined, JSON.stringify(magic))
    }
  })

  await test('mosaic: SVG refused in the preview and in the cut, a photo still works', async () => {
    await assert.rejects(generatePreview(Buffer.from(SVG), 2, 2), /not a raster image/)
    await assert.rejects(splitImage(Buffer.from(SVG), 2, 2), /not a raster image/)
    const png = await photo.clone().png().toBuffer()
    assert.ok((await generatePreview(png, 2, 2)).length > 0)
    assert.strictEqual((await splitImage(png, 2, 2)).length, 4)
  })

  await test('the static add checks the bytes before sharp sees them', () => {
    const source = fs.readFileSync(path.join(__dirname, '../utils/add-sticker.js'), 'utf8')
    const check = source.indexOf('if (!isRasterImage(fileData))')
    assert.ok(check > 0 && check < source.indexOf('sharp(fileData'))
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed) process.exit(1)
  console.log('svg refused test OK')
})()
