// MTProto client (gram.js), used only for messages.GetStickerSet — the Bot API
// does not expose a set's owner, and the MTProto set id encodes it
// (utils/decode-sticker-set-id.js).
//
// Lazy: nothing connects until the first getClient() call, so requiring the
// utils barrel (scripts, tests) never opens a network session. Optional:
// without TELEGRAM_API_ID / TELEGRAM_API_HASH getClient() resolves to null and
// the owner lookup is simply skipped.
const { Api, TelegramClient, Logger } = require('telegram')
const { StringSession } = require('telegram/sessions')
const fs = require('fs')
const path = require('path')
const log = require('./logger').scope('mtproto')

const SESSION_FILE = path.join(__dirname, '../.mtproto-session')
// After a failed connect, don't retry on every request — gram.js already
// retries internally, and a dead MTProto should not slow every /about.
const RETRY_AFTER_FAILURE_MS = 60 * 1000

// gram.js stores the users and chats of every result and every update pushed to
// this connection, with no option to turn it off: session._entities is a Set of
// freshly built arrays, so a user gets one more row per update, forever, and
// _entityCache keeps one entry per user ever seen. Those stores only serve peer
// lookups; this bot invokes GetStickerSet alone, which addresses a set by name.
class NoEntitiesSession extends StringSession {
  processEntities () {}
}

// gram.js prints with its own console logger ("[time] [ERROR] - [Error: Not
// connected]", in red). Its lines go through ours instead, and the one that is
// not an error is not logged as one: Telegram drops this connection now and
// then (prod 2026-12-09: 234 times a day, by day, almost never at night), the
// receive loop reports that as an Error at error level and the sender then
// reconnects by itself and sends the pending requests again. The drops are
// counted for the [mem] line; a reconnect that fails still logs as an error
// ("Automatic reconnection failed"). Warnings are let through as well, since
// they are where gram.js names a cause other than a closed socket ("Invalid
// buffer", "Broken authorization key", "Security error").
const ROUTINE_DROP = /^(Error: )?Not connected$|^Connection closed while receiving data/
let drops = 0
class MtprotoLogger extends Logger {
  log (level, message) {
    const text = message instanceof Error ? `${message.name}: ${message.message}` : String(message)
    if (ROUTINE_DROP.test(text)) {
      if (level === 'error') drops++
      return log.debug('connection dropped, reconnecting')
    }
    ;(log[level] || log.info)(text)
  }
}

let client = null
let connecting = null
let lastFailureAt = 0

const isConfigured = () => !!(process.env.TELEGRAM_API_ID && process.env.TELEGRAM_API_HASH)

async function connect () {
  let savedSession = ''
  if (fs.existsSync(SESSION_FILE)) {
    savedSession = fs.readFileSync(SESSION_FILE, 'utf8').trim()
  }

  const fresh = new TelegramClient(
    new NoEntitiesSession(savedSession),
    parseInt(process.env.TELEGRAM_API_ID, 10),
    process.env.TELEGRAM_API_HASH,
    { connectionRetries: 5, baseLogger: new MtprotoLogger('warn') }
  )
  fresh._entityCache.add = () => {}

  await fresh.start({ botAuthToken: process.env.BOT_TOKEN })

  // Persist the session so the next boot skips the auth round-trip. Best
  // effort: a read-only deployment (Docker, non-owner user) must not turn a
  // working connection into a failure.
  const sessionString = fresh.session.save()
  if (sessionString && sessionString !== savedSession) {
    try {
      fs.writeFileSync(SESSION_FILE, sessionString)
    } catch (err) {
      log.warn(`could not persist session to ${SESSION_FILE}: ${err.message}`)
    }
  }

  log.info('connected')
  return fresh
}

/**
 * The shared MTProto client, connecting on first use.
 *
 * @returns {Promise<TelegramClient|null>} null when MTProto is not configured
 *   or the connection is (currently) unavailable
 */
async function getClient () {
  if (!isConfigured()) return null
  if (client && client.connected) return client
  if (connecting) return connecting
  if (Date.now() - lastFailureAt < RETRY_AFTER_FAILURE_MS) return null

  connecting = connect()
    .then((fresh) => {
      client = fresh
      return fresh
    })
    .catch((err) => {
      log.error('connection failed:', err.message)
      client = null
      lastFailureAt = Date.now()
      return null
    })
    .finally(() => {
      connecting = null
    })

  return connecting
}

// What gram.js keeps for the current client, for the [mem] line in bot.js.
function _entityCounts () {
  return {
    rows: client?.session?._entities?.size ?? 0,
    cached: client?._entityCache?.cacheMap?.size ?? 0,
    drops
  }
}

module.exports = {
  Api,
  getClient,
  _entityCounts
}
