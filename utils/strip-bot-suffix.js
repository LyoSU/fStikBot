// Pack titles in the DB carry the bot's suffix: "Cats :: @fStikBot". People
// see the title without it; the suffix is Telegram's business.
module.exports = (title) => String(title || '').replace(/ :: @\w+$/, '')
