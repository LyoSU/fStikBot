// Dates and durations of the broadcast admin. Times are typed and shown in one
// named zone: they used to be in the server's, which nobody could see.

const TIME_ZONE = process.env.BROADCAST_TIME_ZONE || 'Europe/Kyiv'
const ZONE_LABEL = TIME_ZONE.split('/').pop().replace(/_/g, ' ')
const DAY_MS = 24 * 60 * 60 * 1000

const partsFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIME_ZONE,
  hourCycle: 'h23',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric'
})
const showFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIME_ZONE,
  hourCycle: 'h23',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit'
})

const partsOf = (date) => Object.fromEntries(
  partsFormat.formatToParts(date).filter((p) => p.type !== 'literal').map((p) => [p.type, Number(p.value)])
)

// Wall-clock time in TIME_ZONE → Date. null when there is no such moment: the
// 31st of February, or the hour skipped when clocks go forward.
const fromZone = (year, month, day, hour, minute) => {
  const wall = Date.UTC(year, month - 1, day, hour, minute)
  const shift = (at) => {
    const p = partsOf(new Date(at))
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - at
  }
  const date = new Date(wall - shift(wall - shift(wall)))
  const p = partsOf(date)
  const same = p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute
  return same ? date : null
}

// Day `offset` from today in the zone, at hour:minute.
const onDay = (offset, hour, minute, now = new Date()) => {
  const today = partsOf(now)
  const day = new Date(Date.UTC(today.year, today.month - 1, today.day + offset))
  return fromZone(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hour, minute)
}

// "18:30" — the next time the clock shows it; "24.12 18:30"; "24.12.2027 18:30".
// → { date } or { error }.
const parseWhen = (text, now = new Date()) => {
  const match = String(text || '').trim().match(/^(?:(\d{1,2})\.(\d{1,2})(?:\.(\d{4}))?\s+)?(\d{1,2}):(\d{2})$/)
  if (!match) return { error: 'format' }
  const [day, month, year, hour, minute] = match.slice(1).map((v) => (v === undefined ? null : Number(v)))

  if (day === null) {
    let date = onDay(0, hour, minute, now)
    if (date && date <= now) date = onDay(1, hour, minute, now)
    return date ? { date } : { error: 'format' }
  }

  const thisYear = partsOf(now).year
  const date = fromZone(year || thisYear, month, day, hour, minute)
  if (date && date > now) return { date }
  // "12.01" typed in December is next January. A date that has only just
  // passed is a mistake: it used to be scheduled a year ahead without a word.
  if (!year && (!date || now - date > 180 * DAY_MS)) {
    const next = fromZone(thisYear + 1, month, day, hour, minute)
    if (next && next - now < 190 * DAY_MS) return { date: next }
  }
  return { error: date ? 'past' : 'format' }
}

const formatWhen = (date) => `${showFormat.format(new Date(date))} (${ZONE_LABEL})`

const formatDuration = (seconds) => {
  if (seconds < 60) return 'under a minute'
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `about ${minutes} min`
  const hours = Math.round(minutes / 60)
  return hours < 48 ? `about ${hours} h` : `about ${Math.round(hours / 24)} days`
}

module.exports = { ZONE_LABEL, parseWhen, onDay, formatWhen, formatDuration }
