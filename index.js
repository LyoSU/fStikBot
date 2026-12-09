require('dotenv').config({ path: './.env' })

// Node tries a host's addresses in turn and gives each 250 ms to connect. On a
// host without IPv6 that is all api.telegram.org gets: one slow handshake (a
// lost SYN is sent again after a second) and the request fails with an empty
// AggregateError [ETIMEDOUT] — "sendMessage failed, reason: " with nothing
// after it, about 20 a day in prod (2026-12-09). Long enough for the resend.
const net = require('net')
if (typeof net.setDefaultAutoSelectFamilyAttemptTimeout === 'function') {
  net.setDefaultAutoSelectFamilyAttemptTimeout(parseInt(process.env.CONNECT_ATTEMPT_TIMEOUT_MS, 10) || 5000)
}

// Validate the two env vars everything else needs BEFORE loading the bot:
// database/connection.js and utils/telegram.js both throw at require time
// when they are missing, which used to abort with a Mongoose stack trace
// instead of a message naming the variable.
const { requireBotToken, requireMongoUri } = require('./bot/preflight')

for (const check of [requireBotToken(), requireMongoUri()]) {
  if (!check.ok) {
    console.error(`✗ ${check.name} — ${check.detail}`)
    process.exit(1)
  }
}

require('./bot')
