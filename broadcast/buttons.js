// Inline buttons typed by the operator, one row per line:
//
//   Open the catalog - https://example.com
//   Channel - t.me/one | Chat - t.me/two      ← two buttons in a row
//
// The dash is optional: the link is whatever comes last.

const MAX_PER_ROW = 8
const MAX_TOTAL = 100

const LINK = /^(.*?)(?:\s+[-–—:]\s*|\s+)((?:https?:\/\/|tg:\/\/|(?:t|telegram)\.me\/|@)\S+)$/i

const normalizeUrl = (raw) => {
  if (raw.startsWith('@')) return /^@\w{4,32}$/.test(raw) ? `https://t.me/${raw.slice(1)}` : null
  const url = /^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`
  try {
    const { protocol, hostname } = new URL(url)
    if (protocol === 'tg:') return url
    return hostname.includes('.') ? url : null
  } catch (_) {
    return null
  }
}

// → { rows } or { error } naming the line to fix.
const parseButtons = (text) => {
  const rows = []
  const lines = String(text || '').split('\n')
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue
    const row = []
    for (const part of lines[i].split(/\s\|\s/)) {
      const match = part.trim().match(LINK)
      const url = match && normalizeUrl(match[2])
      const label = match && match[1].trim()
      if (!url || !label) return { error: `Line ${i + 1}: can't read "${part.trim().slice(0, 60)}"` }
      row.push({ text: label, url })
    }
    if (row.length > MAX_PER_ROW) return { error: `Line ${i + 1}: at most ${MAX_PER_ROW} buttons in a row` }
    rows.push(row)
  }
  return rows.length ? { rows } : { error: 'No buttons found' }
}

const rowsOf = (message) => message?.replyMarkup?.inline_keyboard || []
const countButtons = (message) => rowsOf(message).reduce((sum, row) => sum + row.length, 0)

const withRows = (message, rows) => ({
  ...message,
  replyMarkup: rows.length ? { inline_keyboard: rows } : null
})

const addRows = (message, rows) => withRows(message, [...rowsOf(message), ...rows])

const removeButton = (message, rowIndex, columnIndex) => withRows(message, rowsOf(message)
  .map((row, r) => (r === rowIndex ? row.filter((_, c) => c !== columnIndex) : row))
  .filter((row) => row.length))

module.exports = { MAX_TOTAL, parseButtons, rowsOf, countButtons, withRows, addRows, removeButton }
