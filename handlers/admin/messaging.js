// Admin UI for broadcasts. Filename is kept as `messaging.js` because
// `handlers/admin/index.js` resolves it dynamically from the `messaging`
// admin right name; renaming the file would also force migrating that
// right key for every existing admin. Everything inside is new.

const Composer = require('telegraf/composer')
const Markup = require('telegraf/markup')

const escapeHTML = require('../../utils/html-escape')
const { tolerantEditMessage } = require('../../utils/safe-edit')
const broadcast = require('../../broadcast')
const { formatWhen, formatDuration } = require('../../broadcast/schedule')
const { countButtons } = require('../../broadcast/buttons')
const { STATUS } = broadcast

const composer = new Composer()

const STATUS_BADGES = {
  [STATUS.QUEUED]: '⏳ Queued',
  [STATUS.SENDING]: '🚀 Sending',
  [STATUS.PAUSED]: '⏸ Paused',
  [STATUS.COMPLETED]: '✅ Completed',
  [STATUS.CANCELLED]: '❌ Cancelled',
  [STATUS.FAILED]: '💥 Failed'
}
const FINISHED = [STATUS.COMPLETED, STATUS.CANCELLED, STATUS.FAILED]

// broadcast/errors.js codes in words.
const ERROR_LABELS = {
  blocked: 'blocked the bot',
  deactivated: 'account deleted',
  chat_not_found: 'chat not found',
  forbidden: 'Telegram does not allow writing to them',
  transient: 'Telegram failed several times',
  timeout: 'no answer, may have been delivered',
  media_invalid: 'bad media file',
  rate_limit: 'rate limit',
  other: 'other'
}

const number = (n) => (n || 0).toLocaleString('en-US')

// Everyone already dealt with, delivered or not: with only the delivered a
// finished campaign stopped at 70%.
const percentOf = ({ total, sent = 0, failed = 0 }) => (
  total ? Math.min(100, Math.floor(((sent + failed) / total) * 100)) : 0
)

const renderProgressBar = (percent, width = 12) => {
  const filled = Math.round((percent / 100) * width)
  return '▓'.repeat(filled) + '░'.repeat(width - filled)
}

const progressLines = (b) => {
  const { total = 0, sent = 0, failed = 0, materialized } = b.progress
  if (b.status === STATUS.QUEUED && !materialized) return []
  if (!materialized) {
    if (b.status !== STATUS.SENDING) return []
    const about = total || b.audience.snapshotCount
    const collected = b.progress.collected
      ? ` ${number(b.progress.collected)}${about ? ` of about ${number(about)}` : ''}`
      : ''
    return ['', `<i>Collecting the audience…${collected}</i>`]
  }

  const percent = percentOf(b.progress)
  const left = Math.max(0, total - sent - failed)
  const lines = [
    '',
    `${renderProgressBar(percent)} <b>${percent}%</b>`,
    `<b>Delivered:</b> ${number(sent)}`,
    `<b>Not delivered:</b> ${number(failed)}`
  ]
  if (!broadcast.isTerminal(b.status) && left) {
    lines.push(`<b>Left:</b> ${number(left)}, ${formatDuration(left / broadcast.RATE_PER_SEC)}`)
  }
  return lines
}

const renderStatusText = (b) => {
  const audience = broadcast.audiences.get(b.audience.type)
  const buttonCount = countButtons(b.message)
  const lines = [
    `${STATUS_BADGES[b.status] || b.status} · <b>${escapeHTML(b.name)}</b>`,
    '',
    `<b>Audience:</b> ${escapeHTML(audience ? audience.label : b.audience.type)}` +
      (b.progress.total || b.audience.snapshotCount ? ` · ${number(b.progress.total || b.audience.snapshotCount)}` : ''),
    ...(buttonCount ? [`<b>Buttons:</b> ${buttonCount}`] : []),
    `<b>${b.startedAt ? 'Started' : 'Starts'}:</b> ${formatWhen(b.startedAt || b.scheduledAt)}`,
    ...(b.completedAt ? [`<b>Ended:</b> ${formatWhen(b.completedAt)}`] : []),
    ...progressLines(b)
  ]

  if (b.pausedReason && (b.status === STATUS.PAUSED || b.status === STATUS.FAILED)) {
    lines.push('', `⚠️ <b>Why it stopped:</b> ${escapeHTML(b.pausedReason)}`)
  }

  const errors = Object.entries(b.errorCounts || {}).sort(([, x], [, y]) => y - x)
  if (errors.length) {
    lines.push('', '<b>Why not delivered:</b>')
    for (const [code, count] of errors) lines.push(`• ${ERROR_LABELS[code] || code}: ${number(count)}`)
  }

  // The expected reasons are in the list above; only the odd ones need a look.
  const samples = (b.errorSamples || []).filter((s) => s.code === 'other' || s.code === 'media_invalid').slice(-3)
  if (samples.length) {
    lines.push('', '<b>Last unusual errors:</b>')
    for (const s of samples) lines.push(`• <code>${s.telegram_id}</code>: ${escapeHTML(s.message || '')}`)
  }

  return lines.join('\n')
}

const statusKeyboard = (b) => {
  const rows = []
  if (b.status === STATUS.SENDING || b.status === STATUS.QUEUED) {
    rows.push([
      Markup.callbackButton('⏸ Pause', `admin:messaging:pause:${b._id}`),
      Markup.callbackButton('❌ Cancel', `admin:messaging:stop:${b._id}`)
    ])
  }
  if (b.status === STATUS.PAUSED) {
    rows.push([
      Markup.callbackButton('▶️ Continue', `admin:messaging:resume:${b._id}`),
      Markup.callbackButton('❌ Cancel', `admin:messaging:stop:${b._id}`)
    ])
  }
  // A crash (usually a transient Mongo error between batches) keeps the
  // materialized recipients, so the campaign can simply be re-queued.
  if (b.status === STATUS.FAILED) {
    rows.push([Markup.callbackButton('▶️ Continue', `admin:messaging:resume:${b._id}`)])
  }
  rows.push([
    Markup.callbackButton('👁 View post', `admin:messaging:view:${b._id}`),
    Markup.callbackButton('📄 Copy to new', `admin:messaging:copy:${b._id}`)
  ])
  if (!broadcast.isTerminal(b.status)) {
    rows.push([Markup.callbackButton('🔄 Refresh', `admin:messaging:status:${b._id}`)])
  }
  rows.push([Markup.callbackButton('« Broadcasts', 'admin:messaging')])
  return Markup.inlineKeyboard(rows)
}

const showStatus = (ctx, b) => tolerantEditMessage(ctx, renderStatusText(b), {
  parse_mode: 'HTML',
  disable_web_page_preview: true,
  reply_markup: statusKeyboard(b)
})

const LIST_FIELDS = 'name status progress createdAt'
const listRow = (b) => {
  const badge = STATUS_BADGES[b.status] || b.status
  const progress = broadcast.isTerminal(b.status) || !b.progress?.materialized ? '' : ` ${percentOf(b.progress)}%`
  return [Markup.callbackButton(`${badge}${progress} · ${b.name}`.slice(0, 60), `admin:messaging:status:${b._id}`)]
}

// ───────────────────────────────────────────────────────────────────────
// Main menu: what is going on now, and a way to start
// ───────────────────────────────────────────────────────────────────────
const HOME_ACTIVE = 5

composer.action(/^admin:messaging$/, async (ctx) => {
  await ctx.answerCbQuery().catch(() => {})
  const active = await ctx.db.Broadcast
    .find({ status: { $nin: FINISHED } })
    .sort({ createdAt: -1 })
    .limit(HOME_ACTIVE + 1)
    .select(LIST_FIELDS)
    .lean()

  await tolerantEditMessage(ctx, `📣 <b>Broadcasts</b>\n\n${active.length ? 'Running and waiting now:' : 'Nothing is being sent now.'}`, {
    parse_mode: 'HTML',
    reply_markup: Markup.inlineKeyboard([
      [Markup.callbackButton('➕ New broadcast', 'admin:messaging:create')],
      ...active.slice(0, HOME_ACTIVE).map(listRow),
      ...(active.length > HOME_ACTIVE ? [[Markup.callbackButton('📋 All active', 'admin:messaging:list:active:1')]] : []),
      [Markup.callbackButton('📁 Archive', 'admin:messaging:list:archive:1')],
      [Markup.callbackButton('« Admin', 'admin:back')]
    ])
  })
})

composer.action('admin:messaging:create', async (ctx) => {
  await ctx.answerCbQuery().catch(() => {})
  ctx.session.scene = {}
  return ctx.scene.enter('broadcastNewMessage')
})

// Same post and audience in a new draft: for another language, or to fix a
// campaign that is already queued.
composer.action(/^admin:messaging:copy:([a-f0-9]{24})$/, async (ctx) => {
  await ctx.answerCbQuery().catch(() => {})
  const b = await ctx.db.Broadcast.findById(ctx.match[1]).lean()
  if (!b) return ctx.replyWithHTML('⚠️ Broadcast not found.')
  // Required here: scenes/ and handlers/ load each other.
  return require('../../scenes/broadcast').enterCopy(ctx, b)
})

// A draft's button that no scene took: the draft lived in memory and the bot
// has restarted, or another mode was opened since.
composer.action(/^broadcast:(new|draft):/, async (ctx) => {
  await ctx.answerCbQuery('This draft is closed. Start a new broadcast in /admin.', true).catch(() => {})
  return ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {})
})

// ───────────────────────────────────────────────────────────────────────
// List (active vs archive)
// ───────────────────────────────────────────────────────────────────────
const PAGE_SIZE = 10

composer.action(/^admin:messaging:list:(active|archive):(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery().catch(() => {})
  const kind = ctx.match[1]
  const page = Math.max(1, parseInt(ctx.match[2], 10) || 1)

  const filter = kind === 'archive'
    ? { status: { $in: FINISHED } }
    : { status: { $nin: FINISHED } }

  const total = await ctx.db.Broadcast.countDocuments(filter)
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const safePage = Math.min(page, pages)

  const items = await ctx.db.Broadcast
    .find(filter)
    .sort({ createdAt: -1 })
    .skip((safePage - 1) * PAGE_SIZE)
    .limit(PAGE_SIZE)
    .select(LIST_FIELDS)
    .lean()

  const rows = items.map(listRow)

  const nav = []
  if (safePage > 1) nav.push(Markup.callbackButton(`‹ ${safePage - 1}`, `admin:messaging:list:${kind}:${safePage - 1}`))
  if (safePage < pages) nav.push(Markup.callbackButton(`${safePage + 1} ›`, `admin:messaging:list:${kind}:${safePage + 1}`))
  if (nav.length) rows.push(nav)

  rows.push([
    Markup.callbackButton('← Broadcasts', 'admin:messaging'),
    Markup.callbackButton('⚙️ Admin', 'admin:back')
  ])

  const headline = kind === 'archive' ? '📁 <b>Archive</b>' : '📋 <b>Active broadcasts</b>'
  const body = total === 0
    ? `${headline}\n\n<i>Nothing here.</i>`
    : `${headline}\n\nPage ${safePage}/${pages} · ${total} total`

  await tolerantEditMessage(ctx, body, {
    parse_mode: 'HTML',
    reply_markup: Markup.inlineKeyboard(rows)
  })
})

// ───────────────────────────────────────────────────────────────────────
// Status / Refresh
// ───────────────────────────────────────────────────────────────────────
composer.action(/^admin:messaging:status:([a-f0-9]{24})$/, async (ctx) => {
  await ctx.answerCbQuery().catch(() => {})
  const b = await ctx.db.Broadcast.findById(ctx.match[1]).lean()
  if (!b) {
    return tolerantEditMessage(ctx, '⚠️ Broadcast not found.', {
      parse_mode: 'HTML',
      reply_markup: Markup.inlineKeyboard([[
        Markup.callbackButton('← Broadcasts', 'admin:messaging')
      ]])
    })
  }

  await showStatus(ctx, b)
})

// ───────────────────────────────────────────────────────────────────────
// View captured post (re-send to operator for verification)
// ───────────────────────────────────────────────────────────────────────
composer.action(/^admin:messaging:view:([a-f0-9]{24})$/, async (ctx) => {
  await ctx.answerCbQuery().catch(() => {})
  const b = await ctx.db.Broadcast.findById(ctx.match[1]).lean()
  if (!b) return ctx.replyWithHTML('⚠️ Broadcast not found.')

  await broadcast.renderPreview(ctx.telegram, ctx.chat.id, b.message).catch((err) => (
    ctx.replyWithHTML(`❌ Preview failed: <code>${escapeHTML(err.message || err.description || 'unknown')}</code>`).catch(() => {})
  ))
})

// ───────────────────────────────────────────────────────────────────────
// Pause / cancel
// ───────────────────────────────────────────────────────────────────────
composer.action(/^admin:messaging:pause:([a-f0-9]{24})$/, async (ctx) => {
  await ctx.answerCbQuery().catch(() => {})
  // The runner notices at its next batch and stops with the checkpoint saved.
  const updated = await ctx.db.Broadcast.findOneAndUpdate(
    { _id: ctx.match[1], status: { $in: [STATUS.QUEUED, STATUS.SENDING] } },
    { $set: { status: STATUS.PAUSED, pausedReason: broadcast.PAUSED_BY_ADMIN } },
    { returnDocument: 'after' }
  ).lean()
  if (!updated) return ctx.replyWithHTML('⚠️ Cannot pause: the broadcast is not running.')
  await showStatus(ctx, updated)
})

// Cancelling can't be undone, so it asks first.
composer.action(/^admin:messaging:stop:([a-f0-9]{24})$/, async (ctx) => {
  await ctx.answerCbQuery().catch(() => {})
  const b = await ctx.db.Broadcast.findById(ctx.match[1]).lean()
  if (!b || broadcast.isTerminal(b.status)) return ctx.replyWithHTML('⚠️ The broadcast has already ended.')
  await tolerantEditMessage(ctx,
    `❌ <b>Cancel “${escapeHTML(b.name)}”?</b>\n\nDelivered so far: ${number(b.progress.sent)}. ` +
    'The rest will not get it, and it can\'t be continued later. To stop for a while, use Pause.',
    {
      parse_mode: 'HTML',
      reply_markup: Markup.inlineKeyboard([
        [Markup.callbackButton('❌ Yes, cancel it', `admin:messaging:cancel:${b._id}`)],
        [Markup.callbackButton('« Back', `admin:messaging:status:${b._id}`)]
      ])
    })
})

composer.action(/^admin:messaging:cancel:([a-f0-9]{24})$/, async (ctx) => {
  await ctx.answerCbQuery().catch(() => {})
  const id = ctx.match[1]

  // Only flip status if it's currently non-terminal. The runner's per-batch
  // status poll will notice on its next checkpoint and exit cleanly.
  const updated = await ctx.db.Broadcast.findOneAndUpdate(
    { _id: id, status: { $nin: FINISHED } },
    { $set: { status: STATUS.CANCELLED, completedAt: new Date() } },
    { returnDocument: 'after' }
  ).lean()

  if (!updated) {
    return ctx.replyWithHTML('⚠️ Cannot cancel — broadcast already finished.')
  }

  // Drop materialized recipients so we don't carry the queue around forever.
  broadcast.cleanupRecipients(id).catch(() => {})

  await showStatus(ctx, updated)
})

// ───────────────────────────────────────────────────────────────────────
// Resume / retry (paused or failed → queued, runner picks up on next tick)
// ───────────────────────────────────────────────────────────────────────
composer.action(/^admin:messaging:resume:([a-f0-9]{24})$/, async (ctx) => {
  await ctx.answerCbQuery().catch(() => {})
  const updated = await ctx.db.Broadcast.findOneAndUpdate(
    { _id: ctx.match[1], status: { $in: [STATUS.PAUSED, STATUS.FAILED] } },
    { $set: { status: STATUS.QUEUED, pausedReason: null } },
    { returnDocument: 'after' }
  ).lean()
  if (!updated) {
    return ctx.replyWithHTML('⚠️ Cannot resume — broadcast is neither paused nor failed.')
  }
  await showStatus(ctx, updated)
})

module.exports = composer
