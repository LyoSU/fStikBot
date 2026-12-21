#!/usr/bin/env node
/* eslint-env browser */
// Screenshots every flow card of out/<lang>.html into out/shots/<lang>/<nn>-<id>.png,
// for reviewers that look at images. Run render.js first.
// Usage: node docs/bot-ui/shots.js [uk]
const fs = require('fs')
const path = require('path')
const puppeteer = require('puppeteer')

const lang = process.argv[2] || 'uk'
const page = path.join(__dirname, 'out', `${lang}.html`)
const dir = path.join(__dirname, 'out', 'shots', lang)

;(async () => {
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  const browser = await puppeteer.launch()
  const tab = await browser.newPage()
  await tab.setViewport({ width: 1400, height: 900, deviceScaleFactor: 2 })
  await tab.goto('file://' + page, { waitUntil: 'load' })
  // Banners are CSS background images, decoded lazily; decode them up front
  // or element shots catch a grey box.
  await tab.evaluate(async () => {
    const urls = new Set()
    for (const el of document.querySelectorAll('.banner')) {
      const m = getComputedStyle(el).backgroundImage.match(/url\("?(.*?)"?\)/)
      if (m) urls.add(m[1])
    }
    await Promise.all([...urls].map((u) => { const i = new Image(); i.src = u; return i.decode().catch(() => {}) }))
  })
  const ids = await tab.$$eval('section.flow', (els) => els.map((e) => e.id))
  let n = 0
  for (const id of ids) {
    const el = await tab.$(`section.flow[id="${id}"]`)
    await el.scrollIntoView()
    await new Promise((resolve) => setTimeout(resolve, 60))
    await el.screenshot({ path: path.join(dir, `${String(++n).padStart(3, '0')}-${id}.png`) })
  }
  await browser.close()
  console.log(`${n} shots → ${path.relative(process.cwd(), dir)}`)
})()
