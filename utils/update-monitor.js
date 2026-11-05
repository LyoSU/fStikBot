/* eslint-disable camelcase */
const escapeHTML = require('./html-escape')
const defaultLog = require('./logger').scope('update-monitor')

// Backlog and outage monitor, run every MONITOR_INTERVAL_MS from bot.js.
//
// It is NOT a hang detector: it runs inside the event loop via setInterval,
// so if the loop were truly blocked it would never fire either. What it can
// see:
//   - a growing queue of pending updates (getWebhookInfo), meaning we are not
//     processing fast enough;
//   - Bot API unreachable (getWebhookInfo itself fails). An alert sent through
//     the same Bot API cannot arrive during the outage, so the owner gets one
//     message after recovery, with how long it lasted;
//   - updates waiting while the handled-updates counter stands still, e.g. a
//     polling loop that died without taking the process down.
//
// Historical landmine: previous versions called `process.exit(1)` at
// pending>100 to "recover". That caused a self-destructive loop on any
// legitimate burst: exit → restart → Telegram replays all pending (now even
// larger) → monitor fires again → exit → … Removed. If a real hang ever needs
// self-healing, do it from a worker_thread watchdog, not from within the loop
// that's "hung".
//
// Thresholds:
//   - WARN (>40, every 10 updates of growth): post an alert, keep running.
//   - ALERT (>250, sampled once per call): post an alert with a louder tag.
//   - Outage: reported after recovery when it lasted at least
//     OUTAGE_REPORT_MS, measured from the first failed check, so the real
//     outage may have started up to one interval earlier.
//   - Stall: pending > 0 and nothing handled for STALL_CHECKS checks in a row.
//     Prod handles ~8 updates/s on average, so a still counter is abnormal.
const WARN_THRESHOLD = 40
const ALERT_THRESHOLD = 250
const OUTAGE_REPORT_MS = 60 * 1000
const STALL_CHECKS = 3

// What went wrong, without err.message: a failed fetch puts the request URL,
// and so the bot token, into the message.
function describeError (err) {
  if (!err) return 'unknown error'
  if (err.description) {
    const code = err.code || err.response?.error_code
    return code ? `${code} ${err.description}` : String(err.description)
  }
  if (err.code) return `network error ${err.code}`
  if (err.errno) return `network error ${err.errno}`
  if (err.type) return `network error (${err.type})`
  return 'network error'
}

const hhmm = (ms) => new Date(ms).toISOString().slice(11, 16)

function createUpdateMonitor (deps = {}) {
  const log = deps.log || defaultLog
  const now = deps.now || Date.now
  const getWebhookInfo = deps.getWebhookInfo || (() => require('./telegram').getWebhookInfo())
  // Number of updates that reached the end of the middleware chain, or null
  // when perf timing is off and nothing counts them.
  const handledCount = deps.handledCount || (() => {
    const perf = require('./perf-timing')
    if (!perf.ENABLED) return null
    return perf.perfSnapshot().handler?.total || 0
  })
  const notify = deps.notify || ((text) => {
    const config = require('../config.json')
    return require('./telegram').sendMessage(config.logChatId, text, { parse_mode: 'HTML' })
  })

  let downSince = null
  let lastFailure = null
  let lastHandled = null
  let stalledChecks = 0
  let stallSince = null
  let stallAlerted = false

  const send = (text) => Promise.resolve()
    .then(() => notify(text))
    .catch((err) => log.error('sendMessage to log channel failed:', describeError(err)))

  return async function updateMonitor () {
    let webhookInfo
    try {
      webhookInfo = await getWebhookInfo()
    } catch (err) {
      const t = now()
      if (downSince === null) downSince = t
      lastFailure = describeError(err)
      log.error(`getWebhookInfo failed, Bot API down for ${Math.round((t - downSince) / 1000)}s: ${lastFailure}`)
      return
    }
    if (!webhookInfo) return

    if (downSince !== null) {
      const t = now()
      const seconds = Math.round((t - downSince) / 1000)
      log.warn(`Bot API reachable again after ${seconds}s down, last error: ${lastFailure}`)
      if (t - downSince >= OUTAGE_REPORT_MS) {
        await send(
          `⚠️ Bot API was unreachable for <b>~${seconds}s</b> (${hhmm(downSince)}–${hhmm(t)} UTC), ` +
          `last error: <code>${escapeHTML(lastFailure)}</code>. Users got no replies meanwhile.`
        )
      }
      downSince = null
      lastFailure = null
    }

    const { pending_update_count } = webhookInfo

    const handled = handledCount()
    if (handled !== null) {
      if (pending_update_count > 0 && handled === lastHandled) {
        if (stalledChecks === 0) stallSince = now()
        stalledChecks++
      } else {
        if (stallAlerted) {
          const seconds = Math.round((now() - stallSince) / 1000)
          log.warn(`updates are handled again after ~${seconds}s`)
          await send(`✅ Updates are handled again after ~${seconds}s`)
        }
        stalledChecks = 0
        stallSince = null
        stallAlerted = false
      }
      lastHandled = handled
      if (stalledChecks >= STALL_CHECKS && !stallAlerted) {
        stallAlerted = true
        log.error(`no updates handled for ${stalledChecks} checks, pending=${pending_update_count}`)
        await send(
          `❌ No updates handled for ${stalledChecks} checks in a row while <b>${pending_update_count}</b> wait. ` +
          'Telegram answers, so the bot itself is stuck.'
        )
      }
    }

    if (pending_update_count > ALERT_THRESHOLD) {
      log.error(`pending=${pending_update_count} (high)`)
      await send(`❌ pending updates: <b>${pending_update_count}</b> — backlog is not clearing`)
      return
    }

    if (pending_update_count > WARN_THRESHOLD && pending_update_count % 10 === 0) {
      log.warn(`pending=${pending_update_count}`)
      await send(`⚠️ pending updates: <b>${pending_update_count}</b>`)
    }
  }
}

module.exports = createUpdateMonitor()
module.exports.createUpdateMonitor = createUpdateMonitor
module.exports.describeError = describeError
