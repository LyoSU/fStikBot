const fs = require('fs')
const path = require('path')
const util = require('util')
const execFile = util.promisify(require('child_process').execFile)
const errorStackParser = require('error-stack-parser')
const escapeHTML = require('../utils/html-escape')
const { isRateLimitError, getRetryAfter } = require('../utils/retry-api')
const { redactErrorToken } = require('../utils/telegram-error')
const log = require('../utils/logger').scope('error-handler')
const { isExpectedNoise } = require('../utils/expected-noise')
const { logError, contextOf, isUnansweredRequest } = require('../utils/error-line')
const metrics = require('../utils/metrics')

// Probe once at module load: is .git available at project root?
// Skip git blame entirely in environments without .git (e.g. Docker deploys)
// to avoid spawning a failing git process on every error.
const PROJECT_ROOT = path.resolve(__dirname, '..')
const HAS_GIT_DIR = (() => {
  try {
    return fs.existsSync(path.join(PROJECT_ROOT, '.git'))
  } catch (e) {
    return false
  }
})()

/**
 * Pick the first stack frame that's inside the project AND not in
 * node_modules — git blame against node_modules always fails with
 * "no such path in HEAD" and spams the logs.
 */
function pickBlameFrame (errorInfo) {
  for (const frame of errorInfo) {
    const file = frame.fileName
    if (!file || typeof file !== 'string') continue
    if (!file.startsWith(PROJECT_ROOT)) continue
    if (file.includes(`${path.sep}node_modules${path.sep}`)) continue
    if (!frame.lineNumber) continue
    return frame
  }
  return null
}

const errorRef = (ctx) => (ctx.update?.update_id || Date.now()).toString(36)

async function errorLog (error, ctx) {
  const errorInfo = errorStackParser.parse(error)

  let gitBlame
  const frame = HAS_GIT_DIR ? pickBlameFrame(errorInfo) : null

  if (frame) {
    // Silent on failure — any noise here would fire on every caught
    // error in prod and drown out real signals.
    gitBlame = await execFile(
      'git',
      ['blame', '-L', `${frame.lineNumber},${frame.lineNumber}`, '--', frame.fileName],
      { timeout: 2000, cwd: PROJECT_ROOT }
    ).catch(() => null)
  }

  // A short reference shown to the user and tagged in the log post, so a
  // "something went wrong" report can be matched to its stack trace.
  const ref = errorRef(ctx)

  let errorText = `<b>error for ${ctx.updateType}:</b> #err_${ref}`
  if (ctx.match) errorText += `\n<code>${escapeHTML(ctx.match[0])}</code>`
  if (ctx.from && ctx.from.id) errorText += `\n\nuser: <a href="tg://user?id=${ctx.from.id}">${escapeHTML(ctx.from.first_name)}</a> #user_${ctx.from.id}`
  if (ctx?.session?.chainActions && ctx?.session.chainActions.length > 0) errorText += '\n\n🔗 ' + ctx?.session.chainActions.map(v => `<code>${escapeHTML(v)}</code>`).join(' ➜ ')

  if (gitBlame && !gitBlame.stderr) {
    const parsedBlame = gitBlame.stdout.match(/^(?<SHA>[0-9a-f]+)\s+\((?<USER>.+)(?<DATE>\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{4}\s+)(?<line>\d+)\) ?(?<code>.*)$/m)

    if (parsedBlame?.groups) {
      errorText += `\n\n<u>${escapeHTML(parsedBlame.groups.USER.trim())}</u>`
      errorText += `\n<i>commit:</i> ${parsedBlame.groups.SHA}`
      errorText += `\n\n<code>${escapeHTML(parsedBlame.groups.code)}</code>`
    }
  }

  errorText += `\n\n\n<code>${escapeHTML(error.stack)}</code>`

  if (error.description && error.description.includes('timeout')) return

  if (!ctx.config) return log.error(errorText)

  metrics.track('error_unknown')

  await ctx.telegram.sendMessage(ctx.config.logChatId, errorText, {
    parse_mode: 'HTML'
  }).catch((error) => {
    log.error('send log error:', error)
  })

  if (ctx?.chat?.type === 'private') {
    await ctx.replyWithHTML(`${ctx.i18n.t('error.unknown')}\n<code>#err_${ref}</code>`).catch(() => {})
  }
}

module.exports = async (error, ctx) => {
  // Network-level errors carry the request URL — and with it the bot token —
  // in their message. Never let that reach stdout or the log channel.
  redactErrorToken(error)

  // A warning for what users and Telegram cause, an error otherwise.
  logError(error, { where: 'bot', context: contextOf(ctx) })

  if (isExpectedNoise(error)) return

  // Handle 429 rate limit errors gracefully.
  // Note: withRetry already logs `[Retry] 429 on <method>` — no dup here.
  if (isRateLimitError(error)) {
    const retryAfter = getRetryAfter(error)

    if (ctx?.chat?.type === 'private') {
      const waitText = retryAfter
        ? ctx.i18n.t('error.rate_limit_seconds', { seconds: retryAfter })
        : ctx.i18n.t('error.rate_limit')
      await ctx.replyWithHTML(waitText).catch(() => {})
    }
    return
  }

  // Telegram never answered (a dropped or timed out connection): the person
  // is told to try again, and the log channel is spared a stack that names no
  // line of ours. The line above keeps the count.
  if (isUnansweredRequest(error)) {
    metrics.track('error_network')
    if (ctx?.chat?.type === 'private') {
      await ctx.replyWithHTML(ctx.i18n.t('error.unknown')).catch(() => {})
    }
    return
  }

  errorLog(error, ctx).catch(e => {
    log.error('errorLog itself failed:', e?.stack || e)
  })
}
