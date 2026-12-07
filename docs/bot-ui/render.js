#!/usr/bin/env node
// Renders docs/bot-ui/flows/*.json into a Telegram-looking chat gallery
// (out/<lang>.html) and a plain transcript for reviewers (out/<lang>.md).
// Usage: node docs/bot-ui/render.js [uk en ...]   (default: uk en)
const fs = require('fs')
const path = require('path')
const i18n = require('../../utils/i18n')
const { timeAgo } = require('../../utils/time-ago')

const ROOT = __dirname
const OUT = path.join(ROOT, 'out')
const BANNERS = path.resolve(ROOT, '../../banners/dist')
fs.mkdirSync(OUT, { recursive: true })
const langs = process.argv.slice(2).length ? process.argv.slice(2) : ['uk', 'en']

const flows = fs.readdirSync(path.join(ROOT, 'flows'))
  .filter(f => f.endsWith('.json'))
  .sort()
  .flatMap(f => {
    const list = JSON.parse(fs.readFileSync(path.join(ROOT, 'flows', f), 'utf8'))
    return list.map(fl => ({ ...fl, file: f }))
  })

const ids = new Set()
for (const fl of flows) {
  if (ids.has(fl.id)) console.warn(`duplicate flow id: ${fl.id} (${fl.file})`)
  ids.add(fl.id)
}

const usedKeys = new Set()
const problems = []

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

// Resolves one text spec into Telegram HTML.
const resolve = (lang, spec, where) => {
  if (spec == null) return ''
  if (typeof spec === 'string') return spec
  if (Array.isArray(spec)) return spec.map(s => resolve(lang, s, where)).join('')
  if (spec.raw != null) return spec.raw
  if (spec.label != null) return resolve(lang, spec.label, where)
  // ago: seconds before now, as utils/time-ago.js words it in this language ("3 days ago").
  if (spec.ago != null) return timeAgo(Date.now() - spec.ago * 1000, lang)
  if (spec.t) {
    usedKeys.add(spec.t)
    const repo = i18n.repository[lang] || {}
    const exists = spec.t.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), repo)
    if (exists === undefined) problems.push(`[${lang}] missing key ${spec.t} (${where})`)
    // A var may itself be a text spec (another key, or parts), as when the code
    // passes t('other.key') into a template.
    const vars = Object.fromEntries(Object.entries(spec.vars || {}).map(([k, v]) =>
      [k, v && typeof v === 'object' ? resolve(lang, v, where) : v]))
    let out
    try {
      out = i18n.t(lang, spec.t, vars)
    } catch (err) {
      // A key that is now a section, or a broken template: report, don't crash.
      problems.push(`[${lang}] cannot render ${spec.t} (${where})`)
      return ''
    }
    if (/\$\{[^}]+\}/.test(out)) problems.push(`[${lang}] unfilled var in ${spec.t} (${where}): ${out.match(/\$\{[^}]+\}/g).join(', ')}`)
    return out
  }
  problems.push(`bad text spec at ${where}: ${JSON.stringify(spec)}`)
  return ''
}

const keyOf = spec => {
  if (!spec) return []
  if (Array.isArray(spec)) return spec.flatMap(keyOf)
  return spec.t ? [spec.t] : []
}

// Telegram turns these into links by itself, in the bot's text and the
// user's alike, except inside <a>, <code> and <pre>.
// \w is ASCII-only even with the u flag, so word edges use \p{L}\p{N}: in
// "стікера/відео/GIF" the "/GIF" is not a command.
const W = '\\p{L}\\p{N}_'
const AUTOLINK = new RegExp([
  `(?<![${W}@./-])(?:https?:\\/\\/)?(?:[a-z0-9-]+\\.)+(?:me|app|com|org|net|io|ua|dev|su|gg|ph)(?![${W}])(?:\\/[^\\s<]*[^\\s<.,;:!?)»"'])?`, // url
  `(?<![${W}/])\\/[a-z][a-z0-9_]*(?:@\\w+)?(?![${W}/])`, // /command
  `(?<![${W}@])@[a-z]\\w{3,31}(?![${W}])`, // @username
  `(?<![${W}#&])#[\\p{L}\\d_]*\\p{L}[\\p{L}\\d_]*` // #hashtag
].map(x => `(${x})`).join('|'), 'giu')

const autolink = html => {
  let skip = 0
  return html.split(/(<[^>]+>)/).map(part => {
    if (part.startsWith('<')) {
      if (/^<(a|code|pre)\b/i.test(part)) skip++
      else if (/^<\/(a|code|pre)>/i.test(part)) skip = Math.max(0, skip - 1)
      return part
    }
    if (skip) return part
    return part.replace(AUTOLINK, (m, url) => {
      return `<a class="auto" href="${url ? (/^https?:/.test(url) ? url : 'https://' + url) : '#'}">${m}</a>`
    })
  }).join('')
}

// Links without a scheme (t.me/addstickers/x) open in Telegram; in a browser
// they would resolve against this page.
const fixHref = html => html.replace(/<a ([^>]*?)href="(?!https?:|tg:|#|mailto:)([^"]+)"/g, '<a $1href="https://$2"')

// Telegram HTML → browser HTML: keep the allowed tags, newlines → <br>.
const tgHtml = html => autolink(fixHref(html))
  .replace(/<tg-spoiler>/g, '<span class="spoiler">').replace(/<\/tg-spoiler>/g, '</span>')
  .replace(/<blockquote expandable>/g, '<blockquote class="expandable">')
  .replace(/\n/g, '<br>')

const tgText = html => html
  .replace(/<br\s*\/?>/g, '\n')
  .replace(/<a [^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/g, '$2 ($1)')
  .replace(/<\/?(b|strong)>/g, '**').replace(/<\/?(i|em)>/g, '_')
  .replace(/<[^>]+>/g, '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"')

const MEDIA_ICON = { photo: '🖼', video: '🎬', gif: 'GIF', sticker: '🧩', document: '📄', video_note: '⭕', voice: '🎤', invoice: '⭐', animation: 'GIF', audio: '🎵' }

const btnKind = b => b.url ? 'url' : b.webapp ? 'webapp' : b.switch_inline != null ? 'switch' : b.switch_inline_current != null ? 'switch' : b.pay ? 'pay' : b.copy ? 'copy' : 'cb'
const STYLE_NAME = { danger: 'червона', primary: 'синя', success: 'зелена' }
const BTN_MARK = { url: '↗', webapp: '▣', switch: '↪', pay: '⭐', copy: '⧉', cb: '' }

const renderButtons = (lang, rows, where, cls) => {
  if (!rows?.length) return ''
  return `<div class="${cls}">` + rows.map(row => '<div class="kb-row">' + row.map(b => {
    // label: parts, for a label the code builds around a key ("✓ " + t(...)).
    const label = resolve(lang, b.t ? { t: b.t, vars: b.vars } : b.label != null ? b.label : b, where)
    const kind = btnKind(b)
    const meta = [b.cb && `callback: ${b.cb}`, b.url && `url: ${b.url}`, b.webapp && `web_app: ${b.webapp}`, (b.t || b.label) && `key: ${keyOf(b.t ? { t: b.t } : b.label).join(', ')}`].filter(Boolean).join('\n')
    // Button labels are plain text in Telegram: no tags, no links.
    const inner = `<span class="lbl">${esc(tgText(label))}</span>${BTN_MARK[kind] ? `<span class="mark">${BTN_MARK[kind]}</span>` : ''}`
    if (b.go && !ids.has(b.go)) problems.push(`go → unknown flow "${b.go}" (${where})`)
    const style = b.style ? ` st-${b.style}` : ''
    return b.go
      ? `<a class="btn @@B@@ ${kind}${style}" href="#${esc(b.go)}" title="${esc(meta)}">${inner}</a>`
      : `<span class="btn @@B@@ ${kind}${style}" title="${esc(meta)}">${inner}</span>`
  }).join('') + '</div>').join('') + '</div>'
}

const mediaBox = m => {
  if (!m) return ''
  const [kind, desc] = Object.entries(m).find(([k]) => k !== 'caption') || []
  return `<div class="media media-${kind}"><span class="mi">${MEDIA_ICON[kind] || '📎'}</span><span class="md">${esc(desc)}</span></div>`
}

const renderFlow = (lang, fl) => {
  const where = `${fl.file}#${fl.id}`
  let html = `<section class="flow" id="${esc(fl.id)}"><header class="flow-h"><div class="flow-group">${esc(fl.group || '')}</div><h2>${esc(fl.title)}</h2>${fl.summary ? `<p>${esc(fl.summary)}</p>` : ''}<div class="src">${(fl.source || []).map(esc).join(' · ')}</div></header><div class="tg-head"><div class="av">f</div><div><div class="nm">${fl.chat === 'group' ? (lang === 'uk' ? 'Група друзів' : 'Friends group') : 'fStik'}</div><div class="st">${fl.chat === 'group' ? (lang === 'uk' ? '5 учасників' : '5 members') : (lang === 'uk' ? 'бот' : 'bot')}</div></div></div><div class="chat chat-${fl.chat || 'private'}">`
  let md = `\n## ${fl.title}  \`#${fl.id}\`\n${fl.summary ? `_${fl.summary}_\n` : ''}Джерело: ${(fl.source || []).join(', ')}\n\n`

  let lastBot = null
  fl.steps.forEach((st, i) => {
    const w = `${where} step ${i + 1}`
    if (st.profile) {
      // The empty chat before Start: what Telegram shows from setMyName /
      // setMyDescription (bot/locale-sync.js).
      const name = resolve(lang, { t: 'name' }, w)
      const about = resolve(lang, { t: 'description.long' }, w)
      html += `<div class="profile"><div class="pf-name">${esc(name)}</div><div class="pf-card"><b>${lang === 'uk' ? 'Що вміє цей бот?' : 'What can this bot do?'}</b><div class="txt">${tgHtml(esc(about))}</div></div><div class="pf-start">${lang === 'uk' ? 'РОЗПОЧАТИ' : 'START'}</div></div>`
      md += `**🪪 Порожній чат до Start:** назва «${name}»\n${about.split('\n').map(l => `> ${l}`).join('\n')}\n  [START]\n\n`
    } else if (st.note) {
      html += `<div class="note">${tgHtml(esc(st.note))}</div>`
      md += `> ℹ️ ${st.note}\n\n`
    } else if (st.user != null) {
      const u = typeof st.user === 'string' ? { text: st.user } : st.user
      const body = u.text != null ? `<div class="txt">${tgHtml(esc(u.text))}</div>` : ''
      const cap = u.caption ? `<div class="txt">${tgHtml(esc(u.caption))}</div>` : ''
      const reaction = st.reaction ? `<span class="reaction">${esc(st.reaction)}${st.reaction_until ? `<small> до: ${esc(st.reaction_until)}</small>` : ''}</span>` : ''
      html += `<div class="msg out">${mediaBox(u.text != null ? null : u)}${body}${cap}${reaction}<span class="time">12:00 ✓✓</span></div>`
      const mk = Object.keys(u).find(k => k !== 'text' && k !== 'caption')
      md += `**👤 Користувач:** ${u.text != null ? u.text : `[${mk}: ${u[mk]}]`}${u.caption ? ` + «${u.caption}»` : ''}${st.reaction ? ` — бот ставить реакцію ${st.reaction}${st.reaction_until ? ` (знімає: ${st.reaction_until})` : ''}` : ''}\n\n`
    } else if (st.tap) {
      const label = tgText(resolve(lang, st.tap, w))
      // The button pressed, in the latest keyboard that has it.
      const at = html.lastIndexOf(`<span class="lbl">${esc(label)}</span>`)
      const mark = at < 0 ? -1 : html.lastIndexOf(' @@B@@', at)
      if (mark >= 0) html = html.slice(0, mark) + ' pressed' + html.slice(mark + 6)
      html += `<div class="tap">натискає <b>${esc(label)}</b></div>`
      md += `**👆 Натискає:** [${label}]\n\n`
    } else if (st.bot) {
      const b = st.bot
      const text = resolve(lang, b.text, w)
      const keys = keyOf(b.text)
      const flags = [b.chat_action && `статус «${b.chat_action}»`, b.temp && `тимчасове — видаляється: ${b.temp === true ? 'пізніше' : b.temp}`, b.edit && 'редагує попереднє', b.reply_to && 'у відповідь', b.condition && `якщо: ${b.condition}`].filter(Boolean)
      if (b.toast) {
        // plain: the code strips tags itself (sticker-restore's plain()), so a link shows only its text.
        const tt = b.toast.plain ? tgText(resolve(lang, b.toast, w).replace(/<[^>]+>/g, '').trim()) : tgText(resolve(lang, b.toast, w))
        html += `<div class="toast ${b.toast.alert ? 'alert' : ''}">${b.toast.alert ? '<b>fStik</b><br>' : ''}${esc(tt)}${b.toast.alert ? '<div class="ok">OK</div>' : ''}</div>`
        md += `**🔔 ${b.toast.alert ? 'Алерт' : 'Спливаюче'}:** ${tt}\n\n`
      }
      if (text || b.banner || b.media || b.keyboard) {
        const hasMedia = b.banner || b.media
        // An edit changes the message in place: the earlier state is dimmed.
        if (b.edit && lastBot != null) html = html.replace(` @@W${lastBot}@@`, ' was')
        lastBot = i
        html += `<div class="bot-wrap @@W${i}@@${b.keyboard?.length ? ' has-kb' : ''}">${flags.length ? `<div class="flags">${flags.map(esc).join(' · ')}</div>` : ''}<div class="msg in ${hasMedia ? 'with-media' : ''} ${b.edit ? 'edited' : ''} ${b.temp ? 'temp' : ''}" title="${esc(keys.join('\n') + (b.source ? `\n${b.source}` : ''))}">` +
          (b.banner && bannerSrc(b.banner, w) ? `<div class="banner bn-${esc(b.banner)}" role="img" aria-label="${esc(b.banner)}"></div>` : '') +
          mediaBox(b.media) +
          (text ? `<div class="txt">${tgHtml(text)}</div>` : '') +
          `<span class="time">${b.edit ? 'змінено ' : ''}12:00</span></div>` +
          renderButtons(lang, b.keyboard, w, 'ikb') +
          (keys.length ? `<div class="keys">${keys.map(esc).join(', ')}</div>` : '') +
          '</div>'
        md += `**🤖 Бот${flags.length ? ` (${flags.join('; ')})` : ''}:**${b.banner ? ` [банер ${b.banner}]` : ''}${b.media ? ` [${Object.entries(b.media).map(([k, v]) => `${k}: ${v}`).join('')}]` : ''}\n`
        if (text) md += tgText(text).split('\n').map(l => `> ${l}`).join('\n') + '\n'
        if (b.keyboard?.length) {
          md += b.keyboard.map(row => '  ' + row.map(x => {
            const k = btnKind(x)
            return `[${tgText(resolve(lang, x.t ? { t: x.t, vars: x.vars } : x, w))}${x.style ? ` (${STYLE_NAME[x.style] || x.style})` : ''}${k !== 'cb' ? ` ${BTN_MARK[k]}${k}` : ''}${x.go ? ` → #${x.go}` : ''}]`
          }).join(' ')).join('\n') + '\n'
        }
        md += '\n'
      }
      if (b.reply_keyboard?.length) {
        html += renderButtons(lang, b.reply_keyboard, w, 'rkb')
        md += 'Клавіатура під полем вводу:\n' + b.reply_keyboard.map(row => '  ' + row.map(x => `[${tgText(resolve(lang, x.t ? { t: x.t, vars: x.vars } : x, w))}]`).join(' ')).join('\n') + '\n\n'
      }
      if (b.remove_keyboard) {
        html += '<div class="note">клавіатуру під полем вводу прибрано</div>'
        md += '_(клавіатуру прибрано)_\n\n'
      }
    } else {
      problems.push(`unknown step at ${w}: ${JSON.stringify(st)}`)
    }
  })
  html += `</div><div class="tg-input"><span>📎</span><span class="field">${lang === 'uk' ? 'Повідомлення' : 'Message'}</span><span>🎤</span></div></section>`
  // Markers left over: buttons nobody pressed, messages never edited.
  html = html.replace(/ @@B@@/g, '').replace(/ @@W\d+@@/g, '')
  return { html, md }
}

// Banners are embedded as small JPEGs so the page works as one file.
const bannerCache = {}
const bannerSrc = (name, where) => {
  if (bannerCache[name]) return bannerCache[name]
  const src = path.join(BANNERS, name + '.png')
  if (!fs.existsSync(src)) { problems.push(`unknown banner ${name} (${where})`); return '' }
  const tmp = path.join(OUT, '.banners', name + '.jpg')
  if (!fs.existsSync(tmp) || fs.statSync(tmp).mtimeMs < fs.statSync(src).mtimeMs) {
    fs.mkdirSync(path.dirname(tmp), { recursive: true })
    require('child_process').execFileSync('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '60', '-Z', '640', src, '--out', tmp], { stdio: 'ignore' })
  }
  return (bannerCache[name] = 'data:image/jpeg;base64,' + fs.readFileSync(tmp).toString('base64'))
}

const CSS = fs.readFileSync(path.join(ROOT, 'tg.css'), 'utf8')

// (out dir is created above, before banners are cached)
for (const lang of langs) {
  const groups = []
  for (const fl of flows) {
    let g = groups.find(x => x.name === (fl.group || 'Інше'))
    if (!g) groups.push(g = { name: fl.group || 'Інше', flows: [] })
    g.flows.push(fl)
  }
  let body = ''
  let md = `# fStikBot — усі екрани (${lang})\n\nКожен розділ — один сценарій розмови з ботом, як його бачить користувач. Кнопки в [дужках]; «→ #id» — куди веде кнопка.\n`
  for (const g of groups) {
    body += `<h1 class="group" id="g-${esc(g.name)}">${esc(g.name)}</h1>`
    md += `\n# ${g.name}\n`
    for (const fl of g.flows) {
      const r = renderFlow(lang, fl)
      body += r.html
      md += r.md
    }
  }
  const nav = groups.map(g => `<div class="nav-g">${esc(g.name)}</div>` + g.flows.map(f => `<a href="#${esc(f.id)}">${esc(f.title)}</a>`).join('')).join('')
  const otherLangs = langs.filter(l => l !== lang).map(l => `<a href="${l}.html">${l}</a>`).join(' ')
  const page = `<!DOCTYPE html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>fStikBot UI — ${lang}</title><style>${CSS}${Object.entries(bannerCache).map(([n, src]) => `.msg .banner.bn-${n}{background-image:url(${src})}`).join('')}</style></head><body>
<nav><div class="brand">fStikBot · ${lang} ${otherLangs ? `<span class="langs">${otherLangs}</span>` : ''}</div><label class="toggle"><input type="checkbox" id="kt"> ключі i18n</label><label class="toggle"><input type="checkbox" id="kc"> обрізані кнопки</label>${nav}</nav>
<main>${body}</main>
<script>document.getElementById('kt').onchange=e=>document.body.classList.toggle('show-keys',e.target.checked)
document.getElementById('kc').onchange=e=>document.body.classList.toggle('show-cut',e.target.checked)
// A label Telegram would cut off ends in "…" here too; mark it for the toggle.
for(const l of document.querySelectorAll('.btn .lbl'))if(l.scrollWidth>l.clientWidth+1)l.parentElement.classList.add('cut')</script></body></html>`
  fs.writeFileSync(path.join(OUT, `${lang}.html`), page)
  fs.writeFileSync(path.join(OUT, `${lang}.md`), md)
}

// Coverage: locale keys no flow shows. Pure metadata keys are skipped.
const flat = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object') ? flat(v, p + k + '.') : [p + k])
const all = flat(i18n.repository.en || {})
const skip = /^(language_name|name|description\.|cmd\.start\.commands\.)/
const unused = all.filter(k => !usedKeys.has(k) && !skip.test(k))
fs.writeFileSync(path.join(OUT, 'coverage.txt'),
  `flows: ${flows.length}\nkeys used: ${usedKeys.size} / ${all.length}\n\nproblems (${problems.length}):\n${[...new Set(problems)].join('\n')}\n\nkeys not shown in any flow (${unused.length}):\n${unused.join('\n')}\n`)

console.log(`${flows.length} flows → ${langs.map(l => `out/${l}.html`).join(', ')}; ${usedKeys.size}/${all.length} keys used; ${new Set(problems).size} problems (see out/coverage.txt)`)
