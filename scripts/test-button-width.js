// Button labels that Telegram would cut off. A label does not wrap: on a
// phone a button shows what fits and ends in "…". How much fits depends on
// how many buttons share the row, so this reads the code for every inline
// keyboard row (an array of two or more buttons), finds the locale keys of
// its labels and checks each one, in every locale, against the room a
// button has in a row that size.
//
// Width is counted the way a phone draws it: an emoji or a CJK character is
// two, a combining mark nothing, a ${placeholder} nothing (its value is the
// user's, e.g. a pack title, and is not ours to shorten).
//
// A button may come from a helper (const catalogButton = (ctx, set) =>
// Markup.callbackButton(...)) and a row may take some of its buttons from a
// spread (...(cond ? [button] : [])): both are followed. Rows built at run
// time (push in a loop, a spread of a named array) are not seen here and are
// listed in LOOP_ROWS.

const fs = require('fs')
const path = require('path')
const espree = require('espree')
const yaml = require('js-yaml')

const ROOT = path.resolve(__dirname, '..')
const SKIP_DIRS = new Set(['node_modules', 'docs', 'scripts', '.git', '.shots-i18n', 'locales'])

const { width, roomFor } = require('../utils/button-width')

const BUTTON_CALL = /^(callbackButton|urlButton|switchToChatButton|switchToCurrentChatButton|loginButton|gameButton|payButton|webApp|button)$/

function jsFiles (dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') && entry.name !== '.') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) out.push(...jsFiles(full))
    } else if (entry.name.endsWith('.js')) out.push(full)
  }
  return out
}

function walk (node, visit, parent) {
  if (!node || typeof node.type !== 'string') return
  visit(node, parent)
  for (const key of Object.keys(node)) {
    if (key === 'parent') continue
    const value = node[key]
    if (Array.isArray(value)) value.forEach((child) => walk(child, visit, node))
    else if (value && typeof value.type === 'string') walk(value, visit, node)
  }
}

// i18n keys named in a subtree: ctx.i18n.t('key') / i18n.t(lang, 'key').
function i18nKeys (node) {
  const keys = []
  walk(node, (n) => {
    if (n.type !== 'CallExpression') return
    const callee = n.callee
    const named = callee.type === 'MemberExpression' ? callee.property.name : callee.name
    if (named !== 't') return
    const arg = n.arguments.find((a) => a.type === 'Literal' && typeof a.value === 'string' && /^[a-zA-Z][\w.]*\.[\w.]+$/.test(a.value))
    if (arg) keys.push(arg.value)
  })
  return keys
}

const calleeName = (call) => call.callee.type === 'MemberExpression' ? call.callee.property.name : call.callee.name

// One slot of a row: the label keys that may stand in it, or null when the
// element is not a button.
function buttonKeys (node, bindings) {
  if (!node) return null
  switch (node.type) {
    case 'CallExpression':
      if (BUTTON_CALL.test(calleeName(node) || '')) return i18nKeys(node.arguments[0] || node)
      // catalogButton(ctx, set): a helper that returns a button.
      return node.callee.type === 'Identifier' ? bindings.get(node.callee.name) || null : null
    case 'ArrowFunctionExpression':
      return node.body.type === 'BlockStatement' ? null : buttonKeys(node.body, bindings)
    case 'ObjectExpression': {
      const spread = node.properties.find((p) => p.type === 'SpreadElement')
      if (spread) return buttonKeys(spread.argument, bindings)
      const text = node.properties.find((p) => p.key && (p.key.name === 'text' || p.key.value === 'text'))
      const isButton = node.properties.some((p) => p.key && /^(callback_data|url|switch_inline_query|web_app|pay)$/.test(p.key.name || p.key.value))
      return text && isButton ? i18nKeys(text.value) : null
    }
    case 'ConditionalExpression': {
      const a = buttonKeys(node.consequent, bindings)
      const b = buttonKeys(node.alternate, bindings)
      return a || b ? [...(a || []), ...(b || [])] : null
    }
    case 'LogicalExpression':
      return buttonKeys(node.right, bindings)
    case 'Identifier':
      return bindings.get(node.name) || null
    default:
      return null
  }
}

// The elements of a row, with the buttons of a spread array among them:
// ...(cond ? [a] : []) and ...[a, b]. A spread of anything else stays as it
// is and makes the row unreadable (skipped).
function spreadOut (elements) {
  const inner = (node) => {
    if (node.type === 'ArrayExpression') return node.elements
    if (node.type !== 'ConditionalExpression') return null
    const a = inner(node.consequent)
    const b = inner(node.alternate)
    return a && b ? (a.length >= b.length ? a : b) : null
  }
  return elements.flatMap((el) => (el && el.type === 'SpreadElement' && inner(el.argument)) || [el])
}

function rowsOf (file) {
  const source = fs.readFileSync(file, 'utf8')
  let ast
  try {
    ast = espree.parse(source, { ecmaVersion: 'latest', sourceType: 'script', loc: true })
  } catch (_) {
    return []
  }

  // const open = Markup.urlButton(...) — a button kept in a name first.
  const bindings = new Map()
  walk(ast, (n) => {
    if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && n.init) {
      const keys = buttonKeys(n.init, bindings)
      if (keys && keys.length) bindings.set(n.id.name, keys)
    }
  })

  const rows = []
  walk(ast, (n) => {
    // [a, b] or row(a, b): a row helper that drops the falsy ones.
    const listed = n.type === 'ArrayExpression'
      ? n.elements
      : n.type === 'CallExpression' && n.callee.type === 'Identifier' && /^row$/i.test(n.callee.name) ? n.arguments : null
    const elements = listed && spreadOut(listed)
    if (!elements || elements.length < 2) return
    const slots = elements.map((el) => buttonKeys(el, bindings))
    if (slots.some((s) => s === null)) return
    if (slots.every((s) => s.length === 0)) return
    rows.push({ file: path.relative(ROOT, file), line: n.loc.start.line, size: elements.length, keys: [...new Set(slots.flat())] })
  })
  return rows
}

function flatten (obj, prefix = '', out = {}) {
  for (const [key, value] of Object.entries(obj || {})) {
    if (value && typeof value === 'object') flatten(value, `${prefix}${key}.`, out)
    else out[`${prefix}${key}`] = String(value)
  }
  return out
}

const locales = Object.fromEntries(
  fs.readdirSync(path.join(ROOT, 'locales'))
    .filter((f) => f.endsWith('.yaml'))
    .map((f) => [f.slice(0, -5), flatten(yaml.load(fs.readFileSync(path.join(ROOT, 'locales', f), 'utf8')))])
)

// Grids filled in a loop, which the scan above cannot see.
const LOOP_ROWS = [
  // /lang: every language's own name, two in a row.
  { file: 'handlers/language.js', line: 28, size: 2, keys: ['language_name'] },
  // Catalog languages: two in a row, a picked one gets "✓ " in front.
  { file: 'scenes/pack-catalog.js', line: 438, size: 2, keys: ['language_name'], prefix: '✓ ' },
  // Mosaic grid alternatives, two in a row ("4×5, 20 emoji").
  { file: 'scenes/mosaic.js', line: 33, size: 2, keys: ['cmd.mosaic.btn.option'] },
  // Pack menu: the Studio button is built in a helper, next to Open pack.
  { file: 'handlers/pack-menu.js', line: 85, size: 2, keys: ['callback.pack.btn.open_studio'] },
  // /packs tabs: three in a row where all three fit, else two in a row; the
  // open one gets "• " in front. Every tab has to fit a row of two.
  {
    file: 'handlers/packs.js',
    line: 144,
    size: 2,
    keys: ['cmd.packs.types.regular', 'cmd.packs.types.custom_emoji', 'cmd.packs.types.inline', 'cmd.packs.types.shared'],
    prefix: '• '
  }
]

const rows = [...jsFiles(ROOT).flatMap(rowsOf), ...LOOP_ROWS]

// One key, the narrowest row it is used in.
const tightest = new Map()
for (const row of rows) {
  for (const key of row.keys) {
    const seen = tightest.get(key)
    if (!seen || row.size > seen.size) tightest.set(key, row)
  }
}

const problems = []
for (const [key, row] of tightest) {
  const room = roomFor(row.size)
  for (const [lang, strings] of Object.entries(locales)) {
    const label = strings[key]
    if (label === undefined) continue
    const w = width((row.prefix || '') + label)
    if (w > room) problems.push({ key, lang, w, room, label: label.trim(), at: `${row.file}:${row.line}`, size: row.size })
  }
}

console.log(`  ${rows.length} keyboard rows, ${tightest.size} button labels, ${Object.keys(locales).length} locales`)

if (process.argv.includes('--list')) {
  for (const row of rows) console.log(`  ${row.file}:${row.line} [${row.size}] ${row.keys.join(', ')}`)
}

if (problems.length) {
  problems.sort((a, b) => a.key.localeCompare(b.key) || b.w - a.w)
  console.log(`  FAIL  ${problems.length} labels too long for their row:`)
  for (const p of problems) {
    console.log(`        ${p.key} [${p.lang}] ${p.w}/${p.room} in a row of ${p.size} (${p.at}): ${p.label}`)
  }
  process.exit(1)
}
console.log('  PASS  every button label fits its row')
