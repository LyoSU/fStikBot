// "3 days ago" in the person's language. The bot stores no time zone, so a
// clock time or a calendar date could be off by hours or a day; a distance
// from now cannot.
const UNITS = [
  ['year', 365 * 24 * 3600],
  ['month', 30 * 24 * 3600],
  ['day', 24 * 3600],
  ['hour', 3600],
  ['minute', 60]
]

const formatterFor = (locale) => {
  try {
    return new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })
  } catch (_) {
    return new Intl.RelativeTimeFormat('en', { numeric: 'auto' })
  }
}

/**
 * @param {Date|string|number} date
 * @param {string} locale the user's interface language, e.g. 'uk'
 * @param {number} [now] ms timestamp, for tests
 * @returns {string}
 */
const timeAgo = (date, locale, now = Date.now()) => {
  const seconds = Math.max(0, Math.round((now - new Date(date).getTime()) / 1000))
  const format = formatterFor(locale)
  for (const [unit, size] of UNITS) {
    if (seconds >= size) return format.format(-Math.floor(seconds / size), unit)
  }
  return format.format(0, 'minute')
}

module.exports = { timeAgo }
