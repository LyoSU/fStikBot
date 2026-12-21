#!/usr/bin/env node
/* eslint-env browser */
// Screens for the blind usability test (BLIND_TEST_PROMPT.md): the chosen
// flows of out/<lang>.html as bare chats, without the flow's title, summary,
// narrator notes or "if: ..." flags, which would tell the tester the answer.
// Shuffled into out/blind/screen-NN.png; out/blind/key.txt maps them back.
// Run render.js first.
// Usage: node docs/bot-ui/blind.js [uk]
const fs = require('fs')
const path = require('path')
const puppeteer = require('puppeteer')

const lang = process.argv[2] || 'uk'
const page = path.join(__dirname, 'out', `${lang}.html`)
const dir = path.join(__dirname, 'out', 'blind')

// What a first-time user meets on the way through tasks T1–T12.
const FLOWS = [
  'start-new', 'start-returning', 'sticker-add-first-pack', 'sticker-add-photo', 'sticker-add-album',
  'packs-list', 'pack-menu-owner', 'pack-emoji', 'emoji-set', 'emoji-sticker',
  'sticker-delete-button', 'sticker-delete', 'sticker-restore', 'pack-rename', 'pack-boost',
  'boost-buy', 'coedit-invite', 'coedit-join', 'pack-hide', 'pack-restore',
  'pack-new-stickers', 'pack-new-emoji', 'catalog-publish-new', 'catalog-publish', 'pack-about',
  'pack-select-group', 'group-settings', 'start-add-to-group', 'help', 'commands-menu'
]

const shuffle = (list) => {
  const out = [...list]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

;(async () => {
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  const browser = await puppeteer.launch()
  const tab = await browser.newPage()
  await tab.setViewport({ width: 1400, height: 900, deviceScaleFactor: 2 })
  await tab.goto('file://' + page, { waitUntil: 'load' })
  await tab.addStyleTag({ content: '.flow-h,.note,.flags,.keys{display:none!important}' })
  await tab.evaluate(async () => {
    const urls = new Set()
    for (const el of document.querySelectorAll('.banner')) {
      const m = getComputedStyle(el).backgroundImage.match(/url\("?(.*?)"?\)/)
      if (m) urls.add(m[1])
    }
    await Promise.all([...urls].map((u) => { const i = new Image(); i.src = u; return i.decode().catch(() => {}) }))
  })
  const key = []
  let n = 0
  for (const id of shuffle(FLOWS)) {
    const el = await tab.$(`section.flow[id="${id}"]`)
    if (!el) { console.warn(`no flow ${id}`); continue }
    await el.scrollIntoView()
    const name = `screen-${String(++n).padStart(2, '0')}.png`
    await el.screenshot({ path: path.join(dir, name) })
    key.push(`${name} ${id}`)
  }
  await browser.close()
  // Outside the folder the tester reads.
  fs.writeFileSync(path.join(__dirname, 'out', 'blind-key.txt'), key.join('\n') + '\n')
  console.log(`${n} screens → ${path.relative(process.cwd(), dir)}`)
})()
