// How wide a button label is drawn, and how much room a button has. Telegram
// does not wrap a label: what does not fit ends in "…". The room depends on
// how many buttons share the row. Used by scripts/test-button-width.js for
// the labels in locales, and here at send time for rows built at run time.
const { logEvent } = require('./error-line')

// Room per button by buttons in the row, on a 360-pt-wide phone.
const ROOM = { 1: 36, 2: 17, 3: 11, 4: 8 }
const roomFor = (n) => ROOM[n] || 6

const EMOJI = /\p{Extended_Pictographic}/u
const WIDE = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/u
const ZERO = /[\p{Mn}\p{Me}\p{Cf}️]/u

// An emoji or a CJK character is two, a combining mark nothing, a
// ${placeholder} nothing (its value is the user's: a pack title).
function width (label) {
  let w = 0
  for (const ch of String(label).replace(/\$\{\w+\}/g, '').trim()) {
    if (ZERO.test(ch)) continue
    w += EMOJI.test(ch) || WIDE.test(ch) ? 2 : 1
  }
  return w
}

const reported = new Set()
const MAX_REPORTED = 500

// Logs (once per row shape and label width) an inline keyboard row whose
// label is cut off on a phone. The label itself is not logged: it may hold a
// pack title. Only rows of two or more: a lone button's label may carry the
// user's text and is not ours to shorten.
function reportOverflow (method, replyMarkup) {
  const rows = replyMarkup?.inline_keyboard
  if (!Array.isArray(rows)) return
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 2) continue
    const room = roomFor(row.length)
    for (const button of row) {
      const w = width(button?.text || '')
      if (w <= room) continue
      const data = String(button.callback_data || button.url || '').split(/[:/?]/)[0].slice(0, 32)
      const id = `${method}|${row.length}|${data}|${w}`
      if (reported.has(id) || reported.size >= MAX_REPORTED) continue
      reported.add(id)
      logEvent('button_overflow', `button label ${w}/${room} in a row of ${row.length}`, {
        level: 'warn',
        fields: { method, size: row.length, width: w, room, action: data || undefined }
      })
    }
  }
}

module.exports = { width, roomFor, reportOverflow, ROOM }
