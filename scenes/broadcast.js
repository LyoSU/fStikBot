// Broadcast creation: send the post, then everything else is set on one card.
//
//   broadcastNewMessage  asks for the post (also when it is being replaced)
//   broadcastDraft       the card: buttons, audience, time, name, preview,
//                        publish. Panels open in place of the card; what the
//                        next message means is in draft.asking.
//
// The draft lives on ctx.session.scene.draft, so a restart drops it.

const Scene = require('telegraf/scenes/base')
const Markup = require('telegraf/markup')

const broadcast = require('../broadcast')
const capture = require('../broadcast/capture')
const buttons = require('../broadcast/buttons')
const schedule = require('../broadcast/schedule')
const escapeHTML = require('../utils/html-escape')
const { tolerantEditMessage, isBenignEditError } = require('../utils/safe-edit')
const log = require('../utils/logger').scope('broadcast:wizard')

const NAME_MAX_LEN = 200
const AUTO_NAME_LEN = 40

const TYPE_LABEL = {
  text: '💬 Text',
  photo: '🖼 Photo',
  video: '🎬 Video',
  animation: '🎞 GIF',
  audio: '🎵 Audio',
  voice: '🎤 Voice message',
  document: '📄 File',
  sticker: '🌟 Sticker',
  video_note: '⏺ Video message',
  contact: '👤 Contact',
  location: '📍 Location',
  venue: '📍 Place',
  poll: '📊 Poll',
  dice: '🎲 Dice'
}

// Telegram message envelope keys that are NEVER the "content" type. Listing
// them lets us log the actually-interesting top-level keys when we can't
// detect a supported payload type.
const MESSAGE_META_KEYS = new Set([
  'message_id', 'from', 'sender_chat', 'date', 'chat', 'forward_from',
  'forward_from_chat', 'forward_from_message_id', 'forward_signature',
  'forward_sender_name', 'forward_date', 'is_automatic_forward', 'forward_origin',
  'reply_to_message', 'external_reply', 'quote', 'via_bot', 'edit_date',
  'has_protected_content', 'media_group_id', 'author_signature', 'entities',
  'caption_entities', 'caption', 'reply_markup', 'has_media_spoiler',
  'is_topic_message', 'message_thread_id', 'link_preview_options',
  'effect_id', 'show_caption_above_media', 'business_connection_id'
])

// Thin wrapper around broadcast/capture.captureMessage that logs unrecognised
// content keys (paid_media, story, gift, …) so we know when Bot API ships
// something we should support.
const captureMessage = (message) => {
  const captured = capture.captureMessage(message)
  if (!captured) {
    const novelKeys = Object.keys(message || {}).filter((k) => !MESSAGE_META_KEYS.has(k))
    log.warn('unsupported message type — unknown content keys:', novelKeys.join(', ') || '(none)')
  }
  return captured
}

const errorText = (err) => escapeHTML(String(err?.description || err?.message || 'unknown').slice(0, 300))
const plural = (n, word) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`
const snippetOf = ({ data }) => String(data.text || data.caption || data.question || '').replace(/\s+/g, ' ').trim()
const cut = (text, max) => {
  const chars = Array.from(text)
  return chars.length > max ? `${chars.slice(0, max - 1).join('').trim()}…` : text
}

const newDraft = (message) => ({
  name: cut(snippetOf(message), AUTO_NAME_LEN) || (TYPE_LABEL[message.type] || message.type),
  message,
  audience: null, // key in broadcast/audiences.js
  count: undefined, // undefined: counting, null: could not count
  scheduledAt: null, // null: right after Publish
  asking: null, // what the next message is: 'buttons' | 'time' | 'name'
  cardId: null,
  buttonsRev: 0
})

// ───────────────────────────────────────────────────────────────────────
// Panels: each returns { text, keyboard } for the draft's one live message
// ───────────────────────────────────────────────────────────────────────
const tap = (text, action) => Markup.callbackButton(text, `broadcast:draft:${action}`)
const BACK = [tap('« Back to the draft', 'card')]

const peopleLine = (draft) => {
  if (draft.count === undefined) return ' · <i>counting…</i>'
  if (draft.count === null) return ' · <i>no quick count, the number will be known once collected</i>'
  if (draft.count === 0) return ' · ⚠️ <b>nobody matches</b>'
  return ` · <b>${plural(draft.count, 'user')}</b>, ${schedule.formatDuration(draft.count / broadcast.RATE_PER_SEC)} to send`
}

const cardPanel = (draft) => {
  const audience = draft.audience && broadcast.audiences.get(draft.audience)
  const snippet = cut(snippetOf(draft.message), 80)
  const count = buttons.countButtons(draft.message)
  const text = [
    '📣 <b>New broadcast</b>',
    '',
    `<b>Post:</b> ${TYPE_LABEL[draft.message.type] || draft.message.type}${snippet ? ` · ${escapeHTML(snippet)}` : ''}`,
    `<b>Buttons:</b> ${count || 'none'}`,
    `<b>Audience:</b> ${audience ? escapeHTML(audience.label) + peopleLine(draft) : 'not chosen yet'}`,
    `<b>When:</b> ${draft.scheduledAt ? schedule.formatWhen(draft.scheduledAt) : 'right after you publish'}`,
    `<b>Name:</b> ${escapeHTML(draft.name)} <i>(only admins see it)</i>`
  ].join('\n')

  return {
    text,
    keyboard: [
      [tap('👁 Preview', 'preview'), tap('✏️ New post', 'post')],
      [tap('🔘 Buttons', 'buttons'), tap('🎯 Audience', 'audience')],
      [tap('🕒 Time', 'time'), tap('🏷 Name', 'name')],
      [audience ? tap('🚀 Publish', 'publish') : tap('🎯 Choose the audience', 'audience')],
      [tap('🗑 Discard', 'discard')]
    ]
  }
}

const buttonsPanel = (draft, note) => {
  const rows = buttons.rowsOf(draft.message)
  return {
    text: [
      ...(note ? [note, ''] : []),
      '🔘 <b>Buttons under the post</b>',
      '',
      'Send them as text, one per line:',
      '<code>Open the catalog - https://example.com</code>',
      '',
      'Several in one row, split with <code> | </code>:',
      '<code>Channel - t.me/one | Chat - t.me/two</code>',
      ...(rows.length ? ['', 'New ones go below the current ones. Tap a button to remove it.'] : [])
    ].join('\n'),
    keyboard: [
      ...rows.map((row, r) => row.map((button, c) => tap(`✖️ ${button.text}`, `remove:${draft.buttonsRev}:${r}:${c}`))),
      ...(buttons.countButtons(draft.message) > 1 ? [[tap('🗑 Remove all', `clear:${draft.buttonsRev}`)]] : []),
      BACK
    ]
  }
}

const audiencePanel = (draft) => ({
  text: '🎯 <b>Who gets it?</b>\n\nPeople who blocked the bot and banned users are always left out.',
  keyboard: [
    ...broadcast.audiences.list().map(({ key, label }) => [
      tap(key === draft.audience ? `✅ ${label}` : label, `audience:${key}`)
    ]),
    BACK
  ]
})

const QUICK_TIMES = {
  now: { label: '🚀 Right away', at: () => null },
  hour: { label: 'In 1 hour', at: () => new Date(Date.now() + 60 * 60 * 1000) },
  morning: { label: 'Tomorrow 10:00', at: () => schedule.onDay(1, 10, 0) },
  evening: { label: 'Tomorrow 18:00', at: () => schedule.onDay(1, 18, 0) }
}

const timePanel = (draft, note) => ({
  text: [
    ...(note ? [note, ''] : []),
    '🕒 <b>When to send?</b>',
    '',
    `Pick one or type the time: <code>18:30</code> or <code>24.12 18:30</code>. It is ${escapeHTML(schedule.ZONE_LABEL)} time.`
  ].join('\n'),
  keyboard: [
    [tap(QUICK_TIMES.now.label, 'time:now'), tap(QUICK_TIMES.hour.label, 'time:hour')],
    [tap(QUICK_TIMES.morning.label, 'time:morning'), tap(QUICK_TIMES.evening.label, 'time:evening')],
    BACK
  ]
})

const namePanel = (draft) => ({
  text: `🏷 <b>Name of the broadcast</b>\n\nNow: ${escapeHTML(draft.name)}\n\nSend a new one. Only admins see it, in the list of broadcasts.`,
  keyboard: [BACK]
})

const publishPanel = (draft) => {
  const { label } = broadcast.audiences.get(draft.audience)
  const people = draft.count ? plural(draft.count, 'user') : 'everyone in this audience'
  return {
    text: [
      `🚀 <b>Send to ${people}?</b>`,
      '',
      `<b>Audience:</b> ${escapeHTML(label)}`,
      `<b>When:</b> ${draft.scheduledAt ? schedule.formatWhen(draft.scheduledAt) : 'right now'}`,
      '',
      'Messages that are already sent can\'t be taken back.'
    ].join('\n'),
    keyboard: [[tap(draft.scheduledAt ? '✅ Yes, schedule it' : '✅ Yes, send it', 'confirm')], BACK]
  }
}

const discardPanel = () => ({
  text: '🗑 <b>Discard this draft?</b>',
  keyboard: [[tap('🗑 Yes, discard', 'discard:yes')], BACK]
})

// ───────────────────────────────────────────────────────────────────────
// The live message
// ───────────────────────────────────────────────────────────────────────
const extraOf = ({ keyboard }) => ({
  parse_mode: 'HTML',
  disable_web_page_preview: true,
  reply_markup: { inline_keyboard: keyboard }
})

// Open a panel in place of the one tapped.
const editPanel = (ctx, panel) => tolerantEditMessage(ctx, panel.text, extraOf(panel))

// Send a panel as a new message at the bottom, and take the buttons off the
// previous one: a draft has one live message.
const sendPanel = async (ctx, draft, panel) => {
  const previous = draft.cardId
  const sent = await ctx.replyWithHTML(panel.text, extraOf(panel))
  draft.cardId = sent.message_id
  if (previous) {
    await ctx.telegram.callApi('editMessageReplyMarkup', { chat_id: ctx.chat.id, message_id: previous }).catch(() => {})
  }
}

// Count after the card is already shown: it can take many seconds. The answer
// is dropped when the operator has picked another audience meanwhile.
const countAudience = async (ctx, draft) => {
  const key = draft.audience
  draft.count = undefined
  let count = null
  try {
    count = await broadcast.audiences.get(key).count()
  } catch (err) {
    log.warn(`audience count failed (${key}): ${err.message}`)
  }
  if (draft.audience !== key) return
  draft.count = count
  if (draft.panel !== 'card' || !draft.cardId || ctx.session.scene?.draft !== draft) return
  const panel = cardPanel(draft)
  await ctx.telegram.callApi('editMessageText', {
    chat_id: ctx.chat.id, message_id: draft.cardId, text: panel.text, ...extraOf(panel)
  }).catch((err) => {
    if (!isBenignEditError(err)) log.warn('card update failed:', err.message)
  })
}

const PANELS = {
  card: cardPanel,
  buttons: buttonsPanel,
  audience: audiencePanel,
  time: timePanel,
  name: namePanel,
  publish: publishPanel,
  discard: discardPanel
}
const ASKING = { buttons: 'buttons', time: 'time', name: 'name' }

const open = (ctx, draft, name, { edit = true, note } = {}) => {
  draft.panel = name
  draft.asking = ASKING[name] || null
  const panel = PANELS[name](draft, note)
  return edit ? editPanel(ctx, panel) : sendPanel(ctx, draft, panel)
}

// Show the post as users will get it. Telegram checks it on the way, so this
// is also how a bad button link is found. → error text, or null.
const showPost = async (ctx, message) => {
  try {
    await broadcast.renderPreview(ctx.telegram, ctx.chat.id, message)
    return null
  } catch (err) {
    log.warn('preview failed:', err.message)
    return errorText(err)
  }
}

// ───────────────────────────────────────────────────────────────────────
// Scene: the post
// ───────────────────────────────────────────────────────────────────────
const broadcastNewMessage = new Scene('broadcastNewMessage')

const postKeyboard = (draft) => ({
  inline_keyboard: [[draft ? tap('« Back to the draft', 'keep') : tap('✖️ Cancel', 'cancel')]]
})

broadcastNewMessage.enter(async (ctx) => {
  // Set when the post of an existing draft is being replaced.
  const draft = ctx.session.scene?.draft
  ctx.session.scene = draft ? { draft } : {}
  await ctx.replyWithHTML(
    (draft ? '✏️ <b>Send the new post</b>\n\n' : '📣 <b>New broadcast</b>\n\nSend the post, or forward it from a channel.\n\n') +
    'Users get it exactly as it looks here: text, photo, video, GIF, file, poll. ' +
    (draft ? 'The buttons you added stay, unless the new post has its own.' : 'Buttons, audience and time come next.'),
    { reply_markup: postKeyboard(draft) }
  )
})

broadcastNewMessage.on('message', async (ctx) => {
  const scene = ctx.session.scene
  const draft = scene.draft
  const album = ctx.message.media_group_id
  if (album) {
    // One update per item: answer the first. An album can't be broadcast, and
    // it used to become its first picture without a word.
    if (scene.album === album) return
    scene.album = album
    return ctx.replyWithHTML('❌ An album can\'t be broadcast. Send one photo or video.', { reply_markup: postKeyboard(draft) })
  }

  const captured = captureMessage(ctx.message)
  if (!captured) {
    return ctx.replyWithHTML('❌ This kind of message can\'t be broadcast. Send text, a photo, a video or a file.', {
      reply_markup: postKeyboard(draft)
    })
  }

  if (draft) {
    const kept = buttons.rowsOf(draft.message)
    draft.message = captured.replyMarkup ? captured : buttons.withRows(captured, kept)
    draft.buttonsRev++
  } else {
    scene.draft = newDraft(captured)
  }
  return ctx.scene.enter('broadcastDraft')
})

const CANCELLED = '✖️ Cancelled, nothing was sent.'
const toBroadcasts = { inline_keyboard: [[Markup.callbackButton('« Broadcasts', 'admin:messaging')]] }

broadcastNewMessage.action('broadcast:draft:cancel', async (ctx) => {
  await ctx.answerCbQuery().catch(() => {})
  ctx.session.scene = {}
  await ctx.scene.leave()
  await tolerantEditMessage(ctx, CANCELLED, { reply_markup: toBroadcasts })
})

broadcastNewMessage.action('broadcast:draft:keep', async (ctx) => {
  await ctx.answerCbQuery().catch(() => {})
  await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {})
  return ctx.scene.enter(ctx.session.scene?.draft ? 'broadcastDraft' : 'broadcastNewMessage')
})

// ───────────────────────────────────────────────────────────────────────
// Scene: the draft
// ───────────────────────────────────────────────────────────────────────
const broadcastDraft = new Scene('broadcastDraft')

broadcastDraft.enter(async (ctx) => {
  const draft = ctx.session.scene?.draft
  if (!draft) return ctx.scene.leave()
  await open(ctx, draft, 'card', { edit: false })
  // A copied campaign arrives with its audience.
  if (draft.audience && draft.count === undefined) await countAudience(ctx, draft)
})

// Every tap goes through here: only the live message acts on the draft.
const onTap = (pattern, handler, { answers = false } = {}) => {
  broadcastDraft.action(pattern, async (ctx) => {
    const draft = ctx.session.scene?.draft
    if (!draft || ctx.callbackQuery.message?.message_id !== draft.cardId) {
      await ctx.answerCbQuery('This draft has moved on, use its latest message.').catch(() => {})
      return ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {})
    }
    if (!answers) await ctx.answerCbQuery().catch(() => {})
    return handler(ctx, draft)
  })
}

onTap(/^broadcast:draft:(card|buttons|audience|time|name|discard)$/, (ctx, draft) => open(ctx, draft, ctx.match[1]))

onTap('broadcast:draft:preview', async (ctx, draft) => {
  const error = await showPost(ctx, draft.message)
  if (error) await ctx.replyWithHTML(`❌ Telegram refuses this post: <code>${error}</code>`)
  return open(ctx, draft, 'card', { edit: false })
})

onTap('broadcast:draft:post', async (ctx, draft) => {
  await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {})
  draft.cardId = null
  return ctx.scene.enter('broadcastNewMessage')
})

onTap(/^broadcast:draft:remove:(\d+):(\d+):(\d+)$/, (ctx, draft) => {
  const [rev, row, column] = ctx.match.slice(1).map(Number)
  // The second of two quick taps would remove the button that moved up.
  if (rev !== draft.buttonsRev) return
  draft.message = buttons.removeButton(draft.message, row, column)
  draft.buttonsRev++
  return open(ctx, draft, 'buttons')
})

onTap(/^broadcast:draft:clear:(\d+)$/, (ctx, draft) => {
  if (Number(ctx.match[1]) !== draft.buttonsRev) return
  draft.message = buttons.withRows(draft.message, [])
  draft.buttonsRev++
  return open(ctx, draft, 'buttons')
})

onTap(/^broadcast:draft:audience:(\w+)$/, async (ctx, draft) => {
  if (!broadcast.audiences.get(ctx.match[1])) return
  draft.audience = ctx.match[1]
  draft.count = undefined
  await open(ctx, draft, 'card')
  return countAudience(ctx, draft)
})

onTap(/^broadcast:draft:time:(now|hour|morning|evening)$/, (ctx, draft) => {
  draft.scheduledAt = QUICK_TIMES[ctx.match[1]].at()
  return open(ctx, draft, 'card')
})

// What stops publishing, or null.
const problemOf = (draft) => {
  if (!draft.audience) return 'Choose the audience first.'
  if (draft.count === 0) return 'Nobody matches this audience.'
  if (draft.scheduledAt && draft.scheduledAt <= new Date()) return 'The chosen time has passed. Pick a new one.'
  return null
}

onTap('broadcast:draft:publish', async (ctx, draft) => {
  const problem = problemOf(draft)
  await ctx.answerCbQuery(problem || undefined, Boolean(problem)).catch(() => {})
  if (!problem) return open(ctx, draft, 'publish')
}, { answers: true })

onTap('broadcast:draft:confirm', async (ctx, draft) => {
  const problem = draft.panel === 'publish' ? problemOf(draft) : null
  if (draft.panel !== 'publish' || problem) {
    await ctx.answerCbQuery(problem || undefined, Boolean(problem)).catch(() => {})
    return open(ctx, draft, 'card')
  }
  // Take the draft synchronously, before the first await: two quick taps run
  // as concurrent updates sharing the same in-memory session object, and both
  // used to read the intact draft and create two campaigns.
  ctx.session.scene = {}
  await ctx.answerCbQuery().catch(() => {})

  let doc
  try {
    doc = await ctx.db.Broadcast.create({
      name: draft.name,
      message: draft.message,
      audience: { type: draft.audience, snapshotCount: draft.count ?? null },
      scheduledAt: draft.scheduledAt || new Date(),
      status: broadcast.STATUS.QUEUED,
      createdBy: ctx.session.userInfo && ctx.session.userInfo._id
    })
  } catch (err) {
    log.error('failed to persist broadcast:', err.stack || err.message)
    ctx.session.scene = { draft }
    await ctx.replyWithHTML('❌ Could not save the broadcast. The draft is still here, try again.').catch(() => {})
    return open(ctx, draft, 'card')
  }

  await ctx.scene.leave()
  await tolerantEditMessage(ctx,
    `✅ <b>${escapeHTML(draft.name)}</b>\n\n` +
    (draft.scheduledAt ? `Will be sent ${schedule.formatWhen(draft.scheduledAt)}.` : 'Sending starts in a few seconds.') +
    '\nI\'ll write to you when it is done or if it stops.',
    {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [Markup.callbackButton('📊 Progress', `admin:messaging:status:${doc._id}`)],
          ...toBroadcasts.inline_keyboard
        ]
      }
    })
}, { answers: true })

onTap('broadcast:draft:discard:yes', async (ctx) => {
  ctx.session.scene = {}
  await ctx.scene.leave()
  await tolerantEditMessage(ctx, CANCELLED, { reply_markup: toBroadcasts })
})

const TYPED = {
  async buttons (ctx, draft) {
    const { rows, error } = buttons.parseButtons(ctx.message.text)
    if (error) return open(ctx, draft, 'buttons', { edit: false, note: `❌ ${escapeHTML(error)}` })

    const message = buttons.addRows(draft.message, rows)
    if (buttons.countButtons(message) > buttons.MAX_TOTAL) {
      return open(ctx, draft, 'buttons', { edit: false, note: `❌ At most ${buttons.MAX_TOTAL} buttons.` })
    }
    const refused = await showPost(ctx, message)
    if (refused) {
      return open(ctx, draft, 'buttons', { edit: false, note: `❌ Not added, Telegram refuses them: <code>${refused}</code>` })
    }
    draft.message = message
    draft.buttonsRev++
    return open(ctx, draft, 'buttons', { edit: false, note: '✅ Added. This is how the post looks now.' })
  },

  time (ctx, draft) {
    const { date, error } = schedule.parseWhen(ctx.message.text)
    if (error) {
      const note = error === 'past' ? '❌ This time has already passed.' : '❌ Can\'t read this time.'
      return open(ctx, draft, 'time', { edit: false, note })
    }
    draft.scheduledAt = date
    return open(ctx, draft, 'card', { edit: false })
  },

  name (ctx, draft) {
    const name = ctx.message.text.trim()
    if (name) draft.name = name.slice(0, NAME_MAX_LEN)
    return open(ctx, draft, 'card', { edit: false })
  }
}

broadcastDraft.on('message', async (ctx) => {
  const draft = ctx.session.scene?.draft
  if (!draft) return ctx.scene.leave()
  if (draft.asking && ctx.message.text) return TYPED[draft.asking](ctx, draft)
  // Say it once for an album.
  const album = ctx.message.media_group_id
  if (album && draft.album === album) return
  draft.album = album
  await ctx.replyWithHTML(draft.asking
    ? 'Send it as text.'
    : 'The draft is open. To change the post, tap ✏️ New post.')
  return open(ctx, draft, draft.panel || 'card', { edit: false })
})

// Open a draft that starts as a copy of an existing campaign.
const enterCopy = (ctx, campaign) => {
  const audience = broadcast.audiences.get(campaign.audience.type) ? campaign.audience.type : null
  ctx.session.scene = { draft: { ...newDraft(campaign.message), name: campaign.name, audience } }
  return ctx.scene.enter('broadcastDraft')
}

module.exports = [broadcastNewMessage, broadcastDraft]
module.exports.enterCopy = enterCopy
