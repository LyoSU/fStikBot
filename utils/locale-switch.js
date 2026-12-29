// Which language to move a returning user to, or null to leave them as is.
//
// ru → uk: gentle Ukrainization. en → fa: people whose Telegram is in Persian
// were saved with the English fallback before the bot had Persian.
// Only for users who never picked a language themselves (localeChosen is set
// by /lang): before that guard, choosing Russian via /lang was undone on the
// very next update.
const SWITCHES = { uk: 'ru', fa: 'en' }

const localeSwitch = (user, languageCode) => {
  if (!user || user.localeChosen || !languageCode) return null
  const language = languageCode.toLowerCase().split('-')[0]
  const from = SWITCHES[language]
  return from && user.locale === from ? language : null
}

module.exports = { localeSwitch }
