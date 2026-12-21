// The texts of /admin → Product metrics: an overview, why files weren't
// added, the wizards by step, and every counter as it is stored. Pure: takes
// `metrics.recent()` (newest day first), returns HTML.

// The wizards' counters (utils/wizard-steps.js) have a screen of their own.
const isStep = (name) => /^(new|copy)_step_/.test(name)

const TEXT_MAX = 4096 // Telegram's limit for a message
const BAR = 10

const number = (n) => String(n).replace(/\B(?=(\d{3})+$)/g, ' ')
const percent = (part, whole) => whole ? Math.min(100, Math.round((part / whole) * 100)) : 0

// Full only at 100% and empty only at 0: 98% must not look like "all of them",
// nor 3% like "none".
const bar = (pct) => {
  const full = pct > 0 ? Math.max(1, Math.floor(pct / (100 / BAR))) : 0
  return '▰'.repeat(full) + '▱'.repeat(BAR - full)
}

const SPARKS = '▁▂▃▄▅▆▇█'
const sparkline = (values) => {
  const max = Math.max(...values)
  return max ? values.map((v) => SPARKS[Math.round((v / max) * (SPARKS.length - 1))]).join('') : ''
}

const summarize = (days, todayKey = new Date().toISOString().slice(0, 10)) => {
  const total = {}
  for (const { counts } of days) {
    for (const [name, count] of Object.entries(counts)) total[name] = (total[name] || 0) + count
  }
  const today = days.find(({ day }) => day === todayKey)?.counts || {}
  const get = (name) => total[name] || 0
  const now = (name) => today[name] || 0
  return { days, total, today, get, now }
}

const withToday = (n, today) => `<b>${number(n)}</b>${today ? ` · <i>today ${number(today)}</i>` : ''}`
const NO_DATA = '<i>No data yet.</i>'
const NOTE = '<i>Last 7 days</i>'

const overview = (days, todayKey) => {
  const { get, now, total } = summarize(days, todayKey)
  if (!Object.keys(total).length) return `📈 <b>Product metrics</b>\n\n${NO_DATA}`

  const rate = (label, from, to) => from ? [`${bar(percent(to, from))} <b>${percent(to, from)}%</b> ${label}`] : []
  const count = (label, name) => get(name) ? [`${label}: ${withToday(get(name), now(name))}`] : []
  // Whole days only, oldest first: today would always look like a fall.
  const past = days.filter(({ day }) => day !== (todayKey || new Date().toISOString().slice(0, 10))).reverse()
  const spark = sparkline(past.map(({ counts }) => counts.sticker_received || 0))
  const added = get('sticker_added') + get('video_added')

  // Finished attempts only: a duplicate is not a failure, and a queued video
  // has no outcome until the worker reports it.
  const sections = [
    ['📥 <b>Files</b>', [
      ...count('Sent', 'sticker_received'),
      ...(added ? [`Added: ${withToday(added, now('sticker_added') + now('video_added'))}`] : []),
      ...(past.length > 1 && spark ? [`By day: <code>${spark}</code>`] : [])
    ]],
    ['✅ <b>Success rate</b>', [
      ...rate('stickers', get('sticker_added') + get('sticker_failed'), get('sticker_added')),
      ...rate('videos', get('video_added') + get('video_failed'), get('video_added')),
      ...rate('/new', get('new_step_started'), get('new_step_created')),
      ...rate('pack copies', get('copy_started'), get('copy_created'))
    ]],
    ['📦 <b>New packs</b>', [
      ...count('Made in the bot', 'pack_created'),
      ...count('of them for a first file', 'first_pack_auto'),
      ...count('Copies', 'copy_created'),
      ...count('Studio', 'studio_pack_created')
    ]],
    ['👋 <b>/start</b>', [
      ...count('New people', 'start_new'),
      ...count('Came back', 'start_returning')
    ]]
  ]
  return [
    '📈 <b>Product metrics</b>', NOTE,
    ...sections.filter(([, lines]) => lines.length).map(([title, lines]) => ['', title, ...lines].join('\n'))
  ].join('\n')
}

// Names from utils/failure-reason.js; one without a label shows as it is.
const REASONS = {
  pack_full: 'pack is full',
  rate_limited: 'Telegram limit',
  pack_invalid: 'pack is gone or broken',
  pack_deleted: 'pack was deleted',
  too_big: 'sticker is too big',
  file_too_big: 'file is too big',
  convert: 'conversion failed',
  invalid_image: 'unreadable image',
  cannot_reach_user: "bot can't write to the person",
  owner_unreachable: "bot can't reach the owner",
  file_unavailable: 'file is unavailable',
  invalid_sticker_format: 'wrong sticker format',
  invalid_emoji: 'wrong emoji',
  unconfirmed: 'no answer from Telegram',
  queue_full: 'too many files at once'
}
const reasonLabel = (reason) => REASONS[reason] ||
  (/^telegram_/.test(reason) ? `Telegram error ${reason.slice(9)}` : reason.replace(/_/g, ' '))

const failures = (days, todayKey) => {
  const { total, today, get, now } = summarize(days, todayKey)
  const reasons = new Map()
  for (const [name, count] of Object.entries(total)) {
    const reason = name === 'queue_full' ? name : name.match(/^(?:sticker|video)_failed_(.+)$/)?.[1]
    if (!reason) continue
    const row = reasons.get(reason) || { count: 0, today: 0 }
    row.count += count
    row.today += today[name] || 0
    reasons.set(reason, row)
  }
  const rows = [...reasons].sort(([, a], [, b]) => b.count - a.count)
  const all = rows.reduce((sum, [, { count }]) => sum + count, 0)
  if (!all) return `🚫 <b>Why files weren't added</b>\n\n${NO_DATA}`

  const line = ([reason, { count, today }]) => `${reasonLabel(reason)} — ${withToday(count, today)}`
  const top = rows.slice(0, 5)
  const rest = rows.slice(5, 40) // a message has a limit; reasons are few
  return [
    "🚫 <b>Why files weren't added</b>", NOTE, '',
    ...top.map(([reason, { count, today }]) => {
      const pct = percent(count, all)
      return `${bar(pct)} <b>${pct}%</b> ${reasonLabel(reason)}\n${withToday(count, today)}`
    }),
    ...(rest.length ? ['', `<blockquote expandable><b>The rest</b>\n${rest.map(line).join('\n')}</blockquote>`] : []),
    ...(get('sticker_duplicate') ? ['', `Already in the pack, not a failure — ${withToday(get('sticker_duplicate'), now('sticker_duplicate'))}`] : [])
  ].join('\n')
}

const PATH = [
  ['type_chosen', 'chose the type'],
  ['paid', 'agreed to pay'],
  ['title_chosen', 'gave a title'],
  ['created', 'got the pack']
]

// [label, asked, answered, the scenes of the question]. Title and link are
// one: the link is asked from the title question, and leads back to it.
const QUESTIONS = [
  ['Type', 'type_asked', 'type_chosen', ['type']],
  ['Payment', 'pay_asked', 'paid', ['pay']],
  ['Title or link', 'title_asked', 'title_chosen', ['title', 'link']]
]

const wizard = (title, kind, { get, now }) => {
  const step = (name) => get(`${kind}_step_${name}`)
  const started = step('started')
  if (!started) return `${title}\n${NO_DATA}`

  const stops = QUESTIONS.flatMap(([label, asked, answered, scenes]) => {
    const lost = step(asked) - step(answered)
    if (lost <= 0) return []
    const sum = (how) => scenes.reduce((acc, scene) => acc + step(`${how}_${scene}`), 0)
    const cancelled = sum('cancel')
    const left = sum('left')
    const silent = Math.max(0, lost - cancelled - left)
    const how = [[cancelled, 'cancelled'], [left, 'moved on'], [silent, 'went silent']]
      .filter(([n]) => n).map(([n, word]) => `${number(n)} ${word}`)
    return [`${label} — <b>${number(lost)}</b>: ${how.join(', ')}`]
  })
  const extra = [['link_asked', 'Wanted an own link'], ['name_refused', 'Link refused'], ['failed', 'Creating failed']]
    .filter(([name]) => step(name)).map(([name, label]) => `${label} — <b>${number(step(name))}</b>`)

  return [
    title,
    `Started: ${withToday(started, now(`${kind}_step_started`))}`,
    ...PATH.filter(([name]) => step(name)).map(([name, label]) => {
      const pct = percent(step(name), started)
      return `${bar(pct)} <b>${pct}%</b> ${label}`
    }),
    ...(stops.length ? ['', '<b>Where they stopped</b>', ...stops] : []),
    ...(extra.length ? ['', ...extra] : [])
  ].join('\n')
}

const steps = (days, todayKey) => {
  const summary = summarize(days, todayKey)
  return [
    wizard('🪜 <b>/new by step</b>', 'new', summary),
    wizard('📑 <b>Copying a pack by step</b>', 'copy', summary),
    '<i>Last 7 days, share of those who started</i>'
  ].join('\n\n')
}

// Every counter by its stored name, for looking one up. Cut to fit a message.
const counters = (days, todayKey) => {
  const { total, today } = summarize(days, todayKey)
  const names = Object.keys(total).filter((name) => !isStep(name)).sort()
  const title = '🔢 <b>All counters</b>'
  if (!names.length) return `${title}\n\n${NO_DATA}`
  const lines = []
  let length = 200 // the title, the note and "and N more"
  for (const name of names) {
    const line = `${name} — ${number(total[name])}${today[name] ? ` · today ${number(today[name])}` : ''}`
    if (length + line.length + 1 > TEXT_MAX) break
    length += line.length + 1
    lines.push(line)
  }
  const more = names.length - lines.length
  return `${title}\n${NOTE}\n\n<blockquote expandable>${lines.join('\n')}</blockquote>${more ? `\n<i>and ${more} more</i>` : ''}`
}

module.exports = { overview, failures, steps, counters }
