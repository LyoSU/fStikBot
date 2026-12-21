// Entrypoint — thin orchestrator. The old 681-line monolith was split into
// focused modules under bot/:
//   - bot/session-store.js  in-memory telegraf/session with bounded Map
//   - bot/middleware.js     all bot.use(...) middleware
//   - bot/commands.js       all commands / actions / hears registrations
//   - bot/locale-sync.js    hash-cached locale push to Telegram
//   - bot/launch.js         webhook vs polling, allowedUpdates
const Telegraf = require('telegraf')

const { db } = require('./database')
const handlers = require('./handlers')
const scenes = require('./scenes')
const {
  updateUser,
  updateGroup,
  stats,
  updateMonitor,
  retryMiddleware
} = require('./utils')

const { sessionMiddleware } = require('./bot/session-store')
const registerMiddleware = require('./bot/middleware')
const registerCommands = require('./bot/commands')
const launch = require('./bot/launch')
const syncLocales = require('./bot/locale-sync')
const { runPreflight } = require('./bot/preflight')
const log = require('./utils/logger').scope('bot')
const { logError } = require('./utils/error-line')
const inFlight = require('./utils/in-flight')
const userQueue = require('./utils/user-queue')

const MONITOR_INTERVAL_MS = 25 * 1000

// handlerTimeout: telegraf 3 races each polling batch against this timer and
// issues the next getUpdates as soon as it fires, while the handlers keep
// running to completion in the background (telegraf.js handleUpdates). A tiny
// value therefore detaches handler latency from polling throughput — one slow
// handler no longer holds back the whole batch. Errors still reach bot.catch:
// handleUpdate wraps every chain in its own .catch.
//
// Trade-offs (unchanged from the previous hand-rolled detach middleware):
//   - the offset advances before handlers finish, so a crash mid-batch loses
//     those updates;
//   - two rapid updates from the same user run concurrently; the session
//     store is in-memory and last writer wins.
const bot = new Telegraf(process.env.BOT_TOKEN, {
  handlerTimeout: 1,
  telegram: { webhookReply: false }
})

bot.catch(handlers.handleError)
inFlight.trackUpdates(bot)

bot.context.config = require('./config.json')
bot.context.db = db

const i18n = require('./utils/i18n')

const { privateMessage } = registerMiddleware(bot, {
  i18n,
  sessionMiddleware: sessionMiddleware(),
  updateUser,
  updateGroup,
  stats,
  retryMiddleware
})

registerCommands(bot, privateMessage, {
  handlers,
  db,
  scenes
})

// Preflight runs the gauntlet before we accept any updates: validates
// env vars, waits for Mongo with a hard timeout, and pings Telegram
// getMe to verify the token. Any failure aborts with exit(1) so PM2
// surfaces the problem immediately instead of restarting a silent bot.
;(async () => {
  await runPreflight({ bot, dbConnection: db.connection })

  await launch(bot, { isShuttingDown })

  // Don't block startup on the locale sync — it's eventually consistent.
  syncLocales(bot, i18n, db.connection).catch((err) => log.error('[locale-sync] failed:', err.message))

  // Boot the broadcast worker — polls Broadcast collection for queued/stalled
  // campaigns and runs them in-process. Releases lock + drains on SIGTERM.
  require('./broadcast').startWorker()

  // Publishes Studio drafts queued by the API (pack-ops/worker.js).
  require('./pack-ops/worker').start()

  // Makes invoice links for credits bought in Studio (utils/studio-invoices.js).
  require('./utils/studio-invoices').start()

  // Removes bootstrap placeholders the add path never reached
  // (utils/placeholder-sweeper.js).
  require('./utils/placeholder-sweeper').start()
    .catch((err) => log.error('[placeholder-sweeper] failed to start:', err.message))

  const monitorInterval = setInterval(() => updateMonitor(), MONITOR_INTERVAL_MS)
  if (monitorInterval.unref) monitorInterval.unref()

  // Memory, every 5 minutes: heap against the sizes of what can hold it. In MB.
  const mb = (bytes) => Math.round(bytes / 1048576)
  const waitsNow = () => {
    const { convertQueue, removebgQueue, videoNoteQueue } = require('./utils/queues')
    return require('./utils/queue-job').pendingWaits(convertQueue, removebgQueue, videoNoteQueue)
  }
  setInterval(() => {
    // A diagnostic must not be what takes the process down.
    try {
      const m = process.memoryUsage()
      const mt = require('./utils/telegram-api')._entityCounts()
      const updates = require('./utils/perf-timing').perfSnapshot().handler?.total || 0
      log.info(`[mem] heap=${mb(m.heapUsed)}/${mb(m.heapTotal)} rss=${mb(m.rss)} ext=${mb(m.external)} ` +
        `sessions=${require('./bot/session-store')._sessionCount()} mtRows=${mt.rows} mtCached=${mt.cached} mtDrops=${mt.drops} ` +
        `waits=${waitsNow()} updates=${updates} uptime=${Math.round(process.uptime())}`)
    } catch (err) {
      log.warn('[mem] failed:', err.message)
    }
  }, 5 * 60 * 1000).unref()
})().catch((err) => {
  log.error('Startup failed:', err?.stack || err)
  process.exit(1)
})

// Graceful shutdown — PM2 sends SIGTERM before killing.
//
// bot.stop() and the broadcast worker's drain are both async; the old version
// called process.exit(0) on the very next line, so in-flight updates were cut
// and the broadcast worker never got to release its lock or checkpoint. With
// cron_restart every 6h that happened four times a day.
//
// The worker registers its own SIGTERM/SIGINT listeners too; its stop() returns
// the same shared promise on every call, so awaiting it here really does wait
// for the drain no matter which listener ran first. This is the only path that
// calls process.exit.
//
// Two telegraf-3 specifics:
//   - bot.stop(cb) takes a CALLBACK, not a signal name — passing the string
//     made `cb()` throw inside telegraf and short-circuited the drain.
//   - In polling mode stop() only resolves once the in-flight getUpdates
//     long-poll returns (up to its 30s timeout), so it runs in PARALLEL with
//     the broadcast drain rather than in front of it — otherwise the worker
//     never got its turn inside the shutdown window.
// What was taken from Telegram before the stop is finished too: the handlers
// still running and every user's queued files (drainWork). Telegram won't send
// those updates again.
//
// PM2 must give us that window: ecosystem.config.js sets kill_timeout above
// SHUTDOWN_TIMEOUT_MS (PM2's default is 1.6s, which would SIGKILL us first).
// The polling getUpdates long-poll lasts up to 30s, so anything shorter than
// that logged "shutdown timed out" on nearly every restart.
const SHUTDOWN_TIMEOUT_MS = 35_000
let shuttingDown = false
const isShuttingDown = () => shuttingDown

// A handler can queue files, and a queued add can outlive its handler.
const drainWork = async () => {
  while (inFlight.size() > 0 || userQueue._size() > 0) {
    await Promise.all([inFlight.idle(), userQueue.idle()])
  }
}

const gracefulShutdown = async (signal) => {
  if (shuttingDown) return
  shuttingDown = true

  log.info(`${signal} received, shutting down gracefully…`)

  const drain = Promise.allSettled([
    bot.stop().then(drainWork),
    require('./broadcast').stopWorker(),
    require('./pack-ops/worker').stop(),
    require('./utils/studio-invoices').stop(),
    require('./utils/placeholder-sweeper').stop(),
    require('./utils/convert-results').stop()
  ]).then((results) => {
    for (const r of results) {
      if (r.status === 'rejected') log.error('shutdown error:', r.reason?.stack || r.reason)
    }
    // Last: the work above counts too.
    return require('./utils/metrics').flush()
  })

  const timeout = new Promise((resolve) => {
    const t = setTimeout(() => {
      log.warn(`shutdown timed out after ${SHUTDOWN_TIMEOUT_MS}ms, exiting anyway: ` +
        `${inFlight.size()} updates and ${userQueue._size()} users' queues cut off`)
      resolve()
    }, SHUTDOWN_TIMEOUT_MS)
    if (t.unref) t.unref()
  })

  await Promise.race([drain.catch((err) => log.error('shutdown error:', err?.stack || err)), timeout])

  process.exit(0)
}

process.on('SIGTERM', (signal) => { gracefulShutdown(signal || 'SIGTERM') })
process.on('SIGINT', (signal) => { gracefulShutdown(signal || 'SIGINT') })

// Postmortem logging for crashes. We don't suppress the default Node
// behavior (it exits the process), we just make sure the cause is in
// the log channel before PM2 restarts us. Without these, all we'd see
// in PM2 logs is "process exited" with no stack trace.
// Log only, never exit. Almost every unhandled rejection here is a stray
// Telegram reply (a stale answerCbQuery, a blocked user) that some handler
// forgot to .catch — restarting the bot for those cost far more than it saved.
// Genuinely corrupted state surfaces as an uncaughtException below.
process.on('unhandledRejection', (reason) => {
  logError(reason, { where: 'process:unhandledRejection' })
})

process.on('uncaughtException', (err, origin) => {
  logError(err, { where: 'process:uncaughtException', fields: { origin } })
  // Don't try to clean up — state is unknown. PM2 will restart us.
  process.exit(1)
})
