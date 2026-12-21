const Markup = require('telegraf/markup')
const {
  escapeHTML,
  showGramAds,
  countUncodeChars,
  substrUnicode,
  addSticker,
  addStickerText
} = require('../utils')
const userQueue = require('../utils/user-queue')
const inflight = require('../utils/inflight-adds')
const { withRateWait } = require('../utils/rate-wait')
const albumUndo = require('../utils/album-undo')
const albumTally = require('../utils/album-tally')
const { matchTelegramErrorReason } = require('../utils/telegram-error')
const mediaGroup = require('../utils/media-group')
const { waitForJob } = require('../utils/queue-job')
const packLink = require('../utils/pack-link')
const { parseCaption, extractMedia } = require('../utils/sticker-media')
const { isHeicDecodeError } = require('../utils/sniff-media')
const { isForeignPack } = require('../utils/foreign-pack')
const { logError, contextOf } = require('../utils/error-line')
const log = require('../utils/logger').scope('sticker')
const metrics = require('../utils/metrics')
const { failureReason } = require('../utils/failure-reason')
const coedit = require('../utils/coedit')
const publicPackLimit = require('../utils/public-pack-limit')
const autoPackTitle = require('../utils/auto-pack-title')
const { freeTitle, stripBotSuffix } = autoPackTitle
const { MIN_ACCOUNT_AGE_MS } = require('./news-channel')
const handleError = require('./catch')

// Adds for a boosted pack may run side by side ("multiple stickers at once");
// everyone else's files go one at a time, in the order they were sent.
const BOOST_CONCURRENCY = 3
// A free user's next file waits until the converter is done with their video.
const VIDEO_WAIT_MS = 3 * 60 * 1000
// Files sent before any pack existed are added once the user creates or picks
// one — if that happens within this window.
const PENDING_TTL_MS = 10 * 60 * 1000
// As many as a user may have waiting in the queue.
const MAX_PENDING_ITEMS = userQueue.MAX_PENDING
// Stickers-in-pack counts at which an unpublished pack is offered the catalog.
const CATALOG_OFFER_AT = [50, 90]
// Forwarded files arriving this close together are one series: one progress
// message and one summary, as for an album. Forty forwarded stickers used to
// get forty replies, and every one past the queue cap its own "too many files".
const SERIES_QUIET_MS = parseInt(process.env.FORWARD_SERIES_QUIET_MS, 10) || 1500
// "Too many files" is said once per burst; the files refused after it in the
// same burst get a 🤷 reaction instead of a reply of their own, so none is
// dropped without a sign.
const QUEUE_FULL_QUIET_MS = 60 * 1000
// A pack being made in one tap (or for the very first file) holds further
// files for this long instead of making a second pack.
const QUICK_PACK_MS = 60 * 1000
// "Where to add?" lists this many packs, "Other packs" this many more.
const WHERE_PACKS = 3
const MORE_PACKS = 10

// A custom emoji arrives as a text message; the file behind it is a sticker.
const resolveCustomEmoji = async (ctx, message) => {
  const entity = message?.entities?.find((e) => e.type === 'custom_emoji')
  if (!entity) return null

  const stickers = await ctx.telegram.callApi('getCustomEmojiStickers', {
    custom_emoji_ids: [entity.custom_emoji_id]
  }).catch(() => null)

  const sticker = stickers?.[0]
  return sticker?.file_unique_id ? { ...sticker, stickerType: 'sticker' } : null
}

// Everything the caption and the target pack change about a file, applied to
// a copy so a pending item can be prepared again for another pack.
const prepareFile = (file, caption, stickerSet) => {
  const prepared = { ...file }

  if (stickerSet.inline) {
    // Inline packs keep the media as-is and search by the caption.
    if (caption) prepared.caption = caption
    prepared.file_unique_id = `${stickerSet.id}_${file.file_unique_id}`
    return prepared
  }

  const { flags, text } = parseCaption(caption)
  if (flags.video_note) prepared.video_note = true
  if (flags.forceCrop) prepared.forceCrop = true
  if (flags.removeBg && prepared.stickerType === 'photo') prepared.removeBg = true
  // A sticker keeps its own emoji; a Tenor caption is the URL, not emoji.
  if (text && prepared.stickerType !== 'sticker' && !prepared.fileUrl) prepared.emoji = text

  return prepared
}

const reply = (ctx, text, replyTo, extra = {}) => ctx.replyWithHTML(text, {
  reply_to_message_id: replyTo,
  allow_sending_without_reply: true,
  disable_web_page_preview: true,
  ...extra
})

// Reactions are a hint only — any failure (old client, reactions disabled) is fine.
const setReaction = (ctx, messageId, emoji) => ctx.telegram.callApi('setMessageReaction', {
  chat_id: ctx.chat.id,
  message_id: messageId,
  reaction: emoji ? [{ type: 'emoji', emoji }] : []
}).catch(() => {})

// Non-boosted packs carry " :: @bot" in the title. Returns the pack as
// Telegram sees it (reused by addSticker as the "before" snapshot), or
// { error } when Telegram refused to show it.
const syncPackTitle = async (ctx, stickerSet) => {
  const stickerSetInfo = await ctx.telegram.getStickerSet(stickerSet.name).catch((error) => ({ error }))
  if (!stickerSetInfo || stickerSetInfo.error) return stickerSetInfo || null

  if (!stickerSet.boost && !stickerSetInfo.title.includes(ctx.options.username)) {
    const titleSuffix = ` :: @${ctx.options.username}`
    let newTitle = stickerSetInfo.title
    if (countUncodeChars(newTitle) > ctx.config.charTitleMax) {
      newTitle = substrUnicode(newTitle, 0, ctx.config.charTitleMax)
    }
    newTitle += titleSuffix

    const renamed = await ctx.telegram.callApi('setStickerSetTitle', {
      name: stickerSet.name,
      title: newTitle
    }).then(() => true).catch((err) => {
      log.warn('setStickerSetTitle failed:', err.description || err.message)
      return false
    })

    // Quietly: the person sees titles without the suffix anyway, and a
    // "renamed… boost removes it" line before "Added" was an ad, not news.
    if (renamed) stickerSetInfo.title = newTitle
  }

  if (stickerSet.title !== stickerSetInfo.title) {
    stickerSet.title = stickerSetInfo.title
    // Renamed here or elsewhere (a Telegram app): the page's title changed.
    await ctx.db.StickerSet.updateOne({ _id: stickerSet._id }, { title: stickerSetInfo.title, contentUpdatedAt: new Date() })
  }

  return stickerSetInfo
}

const trackFailed = (result, count = 1) => {
  metrics.track('sticker_failed', count)
  metrics.track(`sticker_failed_${failureReason(result)}`, count)
}

const findExisting = (ctx, stickerSet, file) => ctx.db.Sticker.findLiveBySource(stickerSet, file.file_unique_id)

// One file into the pack. A free user's video holds the queue until the
// converter has finished it, so their files still go one at a time.
//
// The (pack, file) claim is taken before the duplicate check and held until
// the sticker is in the pack — for a video, until the convert handler in
// utils/add-sticker.js releases it. Without it the same video sent twice while
// the first was converting passed the check and landed twice.
// A HEIC photo that came as image/jpeg or under another name gets past the
// file-type check (the mime and the name are all it has) and fails in sharp,
// whose libvips has no HEVC decoder. It used to surface as a generic error
// and a bot_error line; the user is told what to do instead.
const heicRefusal = (error) => {
  if (!isHeicDecodeError(error)) throw error
  return { error: { i18nKey: 'sticker.add.error.file_type.heic' } }
}

const addOne = async (ctx, stickerSet, file, { stickerSetInfo, replyTo, onWait, albumId }) => {
  const claimKey = inflight.claim(stickerSet._id || stickerSet.id, file.file_unique_id)
  if (claimKey === false) {
    metrics.track('sticker_in_progress')
    return { error: { type: 'in_progress' } }
  }

  let handedOver = false
  try {
    const existing = await findExisting(ctx, stickerSet, file)
    if (existing) {
      metrics.track('sticker_duplicate')
      return { error: { type: 'duplicate', sticker: existing } }
    }

    // `track` makes the convert worker count the video's outcome, so
    // video_queued has a matching video_added / video_failed.
    const add = () => addSticker(ctx, file, stickerSet, true, {
      stickerSetInfo,
      replyToMessageId: replyTo,
      track: true,
      claimKey,
      albumId
    })

    const result = await withRateWait(() => add().catch(heicRefusal), { onWait })

    if (result.ok) metrics.track('sticker_added')
    else if (result.wait) metrics.track('video_queued')
    else trackFailed(result)

    // The convert handler owns the claim from here on.
    if (result.wait && result.job) handedOver = true

    if (result.wait && result.job && !stickerSet.boost) {
      await waitForJob(result.job, VIDEO_WAIT_MS)
    }

    return result
  } finally {
    if (!handedOver) inflight.release(claimKey)
  }
}

const isPackFull = (result) => /TOO_MUCH/.test(result?.error?.telegram?.description || '')

const maybeOfferCatalog = async (ctx, stickerSet, added) => {
  if (added < 1 || stickerSet.inline || stickerSet.public || stickerSet.packType !== 'regular') return
  // Only the owner can publish: a co-editor would tap into "not your pack".
  if (String(stickerSet.owner) !== String(ctx.session.userInfo.id)) return

  const count = await ctx.db.Sticker.countDocuments({ stickerSet, deleted: false })
  if (!CATALOG_OFFER_AT.some((mark) => count >= mark && count - added < mark)) return

  await ctx.replyWithHTML(ctx.i18n.t('sticker.add.catalog_offer', {
    title: escapeHTML(stripBotSuffix(stickerSet.title)),
    link: packLink(stickerSet)
  }), {
    reply_markup: Markup.inlineKeyboard([
      Markup.callbackButton(ctx.i18n.t('callback.pack.btn.catalog_add'), `catalog:publish:${stickerSet.id}`)
    ])
  }).catch(() => {})
}

// The sticker a following emoji message applies to. `own` marks a sticker this
// user just added, as opposed to one recognised as already in the pack: a
// contributor may only re-emoji their own (handlers/sticker-update.js).
const rememberSticker = (ctx, sticker, own) => {
  if (sticker?._id) ctx.session.previousSticker = { id: String(sticker._id), own, at: Date.now() }
}

// [Open pack] [Manage] — what the "pack is ready" card carried, for the one
// reply that replaces it when files were already waiting for the pack.
const packButtons = (ctx, stickerSet) => [
  stickerSet.inline
    ? Markup.switchToChatButton(ctx.i18n.t('callback.pack.btn.send_to_chat'), '')
    : Markup.urlButton(ctx.i18n.t('callback.pack.btn.use_pack'), `https://${packLink(stickerSet)}`),
  Markup.callbackButton(ctx.i18n.t('callback.pack.btn.manage'), `pack_menu:${stickerSet.id}`)
]

const createdText = (ctx, stickerSet) => ctx.i18n.t('scenes.new_pack.ok_held', {
  title: escapeHTML(stripBotSuffix(stickerSet.title)),
  link: packLink(stickerSet)
})

const isOwnPack = (ctx, stickerSet) => coedit.idOf(stickerSet.owner) === coedit.idOf(ctx.session.userInfo)

// Whether "Delete" under the result would go through (handlers/sticker-delete.js
// asks the same): a contributor may add but not delete. Private chats only.
const mayDelete = async (ctx, stickerSet) => {
  if (ctx.chat.type !== 'private') return false
  if (isOwnPack(ctx, stickerSet)) return true
  return coedit.allowed(ctx, stickerSet, 'delete').catch(() => false)
}

// [My packs] [New pack]: where to go when the selected pack is out.
const packsAndNewRow = (ctx) => [
  Markup.callbackButton(ctx.i18n.t('cmd.start.commands.packs'), 'packs:null'),
  Markup.callbackButton(ctx.i18n.t('cmd.start.btn.new'), 'new_pack:null')
]

// `created` ({ note }) marks the first add into a pack made a moment ago for
// these files: its reply is the only one, so it carries the pack's buttons
// and the card's note. Returns true when the file is in the pack.
const addSingle = async (ctx, stickerSet, item, stickerSetInfo, created) => {
  let notice = null
  const result = await addOne(ctx, stickerSet, item.file, {
    stickerSetInfo,
    replyTo: item.replyTo,
    onWait: async (seconds) => {
      if (notice) return
      notice = await reply(ctx, ctx.i18n.t('sticker.add.rate_limit_wait', { seconds }), item.replyTo).catch(() => null)
    }
  })
  if (notice) ctx.telegram.deleteMessage(ctx.chat.id, notice.message_id).catch(() => {})

  const note = created?.note ? '\n' + created.note : ''

  // Queued for conversion: the worker replies when the video is ready. A pack
  // made for it says it's there meanwhile.
  if (result.wait) {
    if (created) {
      await reply(ctx, createdText(ctx, stickerSet) + note, item.replyTo, {
        reply_markup: Markup.inlineKeyboard([packButtons(ctx, stickerSet)])
      }).catch(() => {})
    }
    return false
  }

  if (await rescue(ctx, stickerSet, result, [item.source || item], item.replyTo)) return false

  if (result.ok) rememberSticker(ctx, result.ok.sticker, true)
  else rememberSticker(ctx, result.error?.sticker, false)

  let { messageText, replyMarkup } = addStickerText(result, ctx.i18n.locale(), {
    userId: ctx.from?.id,
    where: 'sticker',
    private: ctx.chat.type === 'private',
    // Only an owner's emoji change always goes through (handlers/sticker-update.js).
    emojiHint: ctx.chat.type === 'private' && !stickerSet.inline && isOwnPack(ctx, stickerSet),
    canDelete: !!result.ok && !created && await mayDelete(ctx, stickerSet)
  })
  if (created) {
    if (result.ok) {
      replyMarkup = Markup.inlineKeyboard([packButtons(ctx, stickerSet)])
    } else {
      // The pack is there even though the file didn't make it in.
      messageText = createdText(ctx, stickerSet) + '\n\n' + messageText
      if (!replyMarkup?.inline_keyboard) replyMarkup = Markup.inlineKeyboard([packButtons(ctx, stickerSet)])
    }
    messageText += note
  }
  if (messageText) await reply(ctx, messageText, item.replyTo, { reply_markup: replyMarkup })

  if (result.ok) {
    coedit.track(ctx.db, stickerSet, ctx.from, 'add', { count: 1 })
    await maybeOfferCatalog(ctx, stickerSet, 1)
  }
  return !!result.ok
}

// The last videos of an album are waited for this long, so that most albums
// are answered once; slower ones get a second summary in place of the first.
const ALBUM_VIDEO_WAIT_MS = parseInt(process.env.ALBUM_VIDEO_WAIT_MS, 10) || 10 * 1000

// An album gets one progress message and one summary instead of a reply per
// file — ten "Added to pack" messages in a row buried the chat.
const addAlbum = async (ctx, stickerSet, items, stickerSetInfo, created) => {
  const total = items.length
  metrics.track('album')
  const counts = { added: 0, converting: 0, duplicates: 0, inProgress: 0, failed: 0 }
  let failReason = null
  const failedMessages = new Set()
  const addedIds = []
  let lastSticker = null
  let lastMessage = 0
  let stopped = null
  // Undo is for the wrong pack; one made a moment ago for these files isn't.
  const canUndo = !created && await mayDelete(ctx, stickerSet)
  const albumId = albumUndo.newId()
  const videos = albumTally.open(albumId)

  const progress = await reply(ctx, ctx.i18n.t('sticker.add.album_progress', { current: 0, total }), items[0].replyTo)
    .catch(() => null)

  for (const [index, item] of items.entries()) {
    const result = await addOne(ctx, stickerSet, item.file, {
      // The snapshot is only "before" for the first file.
      stickerSetInfo: index === 0 ? stickerSetInfo : null,
      replyTo: item.replyTo,
      albumId,
      onWait: async (seconds) => {
        if (!progress) return
        await ctx.telegram.editMessageText(ctx.chat.id, progress.message_id, null,
          ctx.i18n.t('sticker.add.album_progress', { current: index, total }) + '\n\n' +
          ctx.i18n.t('sticker.add.rate_limit_wait', { seconds }),
          { parse_mode: 'HTML' }
        )
      }
    }).catch((error) => {
      // One file that throws is one failed file: thrown on, it left the
      // progress message up and dropped every file after it without a word.
      logError(error, { where: 'sticker', context: contextOf(ctx) })
      return { error: { i18nKey: 'error.unknown' } }
    })

    // The pack can't take this file nor any after it: they go elsewhere.
    if (rescuable(ctx, stickerSet, result)) {
      stopped = { result, items: items.slice(index).map((it) => it.source || it) }
      break
    }

    if (result.ok) {
      counts.added++
      lastSticker = result.ok.sticker
      lastMessage = item.replyTo
      if (lastSticker?._id) addedIds.push(lastSticker._id)
    } else if (result.wait) {
      counts.converting++
    } else if (result.error?.type === 'duplicate') {
      counts.duplicates++
    } else if (result.error?.type === 'in_progress') {
      // Sent again while the first copy still converts: it is not in the pack
      // yet, so "already in the pack" was untrue (support case 2026-12-13). It
      // can also be a file repeated in this album while its first copy converts.
      counts.inProgress++
    } else {
      counts.failed++
      failedMessages.add(item.messageId)
      if (!failReason) failReason = addStickerText(result, ctx.i18n.locale(), { userId: ctx.from?.id, where: 'sticker:album' }).messageText
      // Nothing after this fits either.
      if (isPackFull(result)) {
        // Never attempted, but counted in sticker_received — count them here
        // too, or they vanish from the funnel.
        const skipped = total - index - 1
        if (skipped) trackFailed(result, skipped)
        counts.failed += skipped
        for (const it of items.slice(index + 1)) failedMessages.add(it.messageId)
        break
      }
    }

    if (progress) {
      await ctx.telegram.editMessageText(ctx.chat.id, progress.message_id, null,
        ctx.i18n.t('sticker.add.album_progress', { current: index + 1, total }),
        { parse_mode: 'HTML' }
      ).catch(() => {})
    }
  }

  await videos.wait(counts.converting, ALBUM_VIDEO_WAIT_MS)
  if (progress) await ctx.telegram.deleteMessage(ctx.chat.id, progress.message_id).catch(() => {})

  // The emoji sent next is for the last file; a video notes itself when added
  // (utils/convert-results.js).
  const lastVideo = Math.max(0, ...videos.outcomes.filter((video) => video.ok).map((video) => video.replyTo))
  if (lastMessage > lastVideo) rememberSticker(ctx, lastSticker, true)

  const attempted = counts.added + counts.converting + counts.duplicates + counts.inProgress + counts.failed
  if (attempted === 0) videos.close()
  if (stopped && attempted === 0) return rescue(ctx, stickerSet, stopped.result, stopped.items, items[0].replyTo)

  const marked = new Set()
  const summarize = async () => {
    const ended = [...videos.outcomes]
    const lost = ended.filter((video) => !video.ok)
    const added = counts.added + ended.length - lost.length
    const converting = counts.converting - ended.length
    const failures = counts.failed + lost.length
    const cut = ended.find((video) => video.trimmed)?.trimmed

    const lines = [ctx.i18n.t('sticker.add.album_done', {
      added,
      total,
      title: escapeHTML(stripBotSuffix(stickerSet.title)),
      link: packLink(stickerSet)
    })]
    if (cut) lines[0] += '\n' + ctx.i18n.t('sticker.add.album_trimmed', { kept: cut.kept })
    if (created?.note) lines[0] += '\n' + created.note
    if (converting) lines.push(ctx.i18n.t('sticker.add.album_converting', { count: converting }))
    if (counts.duplicates) lines.push(ctx.i18n.t('sticker.add.album_duplicates', { count: counts.duplicates }))
    if (counts.inProgress) lines.push(ctx.i18n.t('sticker.add.album_in_progress', { count: counts.inProgress }))
    if (failures) {
      const reason = failReason || lost.find((video) => video.text)?.text || ''
      lines.push(ctx.i18n.t('sticker.add.album_failed', { count: failures }) + '\n' + reason.trim())
    }

    const buttons = packButtons(ctx, stickerSet)
    const rows = [created ? buttons : buttons.slice(0, 1)]
    if (canUndo && added + converting > 0 && await albumUndo.remember(albumId, addedIds)) {
      rows.push([Markup.callbackButton(ctx.i18n.t('sticker.add.album_undo.btn'), `album_undo:${albumId}`)])
    }
    const message = await reply(ctx, lines.join('\n\n'), items[0].replyTo, {
      // A pack made for these files: the summary replaces its card.
      reply_markup: Markup.inlineKeyboard(rows)
    })

    // The summary's 🤷 line gives the count; the same 🤷 on a file says which.
    // One at a time: a burst of reactions runs into the chat's limit.
    for (const messageId of [...failedMessages, ...lost.map((video) => video.replyTo)]) {
      if (marked.has(messageId)) continue
      marked.add(messageId)
      await setReaction(ctx, messageId, '🤷')
    }
    return { message, added, reported: ended.length }
  }

  const { message: summary, added, reported } = await summarize()

  // Not all videos are in: the final summary comes as a new message, which
  // notifies, and the first one goes, so the chat keeps one.
  videos.whenAll(async () => {
    if (videos.outcomes.length === reported) return
    try {
      await summarize()
      await ctx.telegram.deleteMessage(ctx.chat.id, summary.message_id)
    } catch (err) {
      log.warn('final album summary failed:', err.message)
    }
  })

  if (counts.added) coedit.track(ctx.db, stickerSet, ctx.from, 'add', { count: counts.added })
  await maybeOfferCatalog(ctx, stickerSet, added)
  if (stopped) await rescue(ctx, stickerSet, stopped.result, stopped.items, items[0].replyTo)
  return added > 0
}

// GramAds (ru, packs without boost): only after the result is on screen, and
// not for people new to the bot — the same age the channel invite waits for.
const maybeShowAds = (ctx, stickerSet) => {
  const user = ctx.session.userInfo
  if (user?.locale !== 'ru' || stickerSet.boost) return
  // "Add to pack" under a /clear or /round result: still inside a tool.
  if (ctx.callbackQuery) return
  if (!user.createdAt || new Date(user.createdAt).getTime() > Date.now() - MIN_ACCOUNT_AGE_MS) return
  showGramAds(ctx.chat.id)
}

const addItems = async (ctx, stickerSet, items, { created } = {}) => {
  const sorted = [...items].sort((a, b) => a.messageId - b.messageId)

  // A record of somebody else's pack (utils/foreign-pack.js) must not be the
  // target, however it got selected: here every entry point passes.
  if (isForeignPack(stickerSet, ctx.options?.username)) return refuseForeignPack(ctx, stickerSet, sorted)

  // An album has one caption, on one of its messages; it applies to all. A
  // forwarded series is separate messages, each with its own caption.
  const sharedCaption = sorted[0]?.series ? null : sorted.find((item) => item.caption)?.caption
  const prepared = sorted.map((item) => ({
    ...item,
    source: item,
    file: prepareFile(item.file, item.caption || sharedCaption, stickerSet)
  }))

  ctx.telegram.sendChatAction(ctx.chat.id, 'choose_sticker').catch(() => {})

  const isGroup = ctx.chat.type !== 'private'
  const fetched = !isGroup && !stickerSet.inline ? await syncPackTitle(ctx, stickerSet) : null

  // The pack is gone from Telegram (deleted in @Stickers) while our rows still
  // say it's there. The duplicate check reads only those rows, so a file the
  // pack once had came back "already in the pack", and the emoji change that
  // reply offers failed with STICKERSET_INVALID. Hand the files to the rescue
  // before any per-file check. Not for a pack made a moment ago for these
  // files: Telegram may not show it yet, and the add itself still checks.
  if (fetched?.error && !created) {
    if (await rescue(ctx, stickerSet, { error: { telegram: fetched.error } }, prepared.map((item) => item.source), prepared[0].replyTo)) return
  }
  const stickerSetInfo = fetched?.error ? null : fetched

  const added = prepared.length === 1
    ? await addSingle(ctx, stickerSet, prepared[0], stickerSetInfo, created)
    : await addAlbum(ctx, stickerSet, prepared, stickerSetInfo, created)
  if (added) maybeShowAds(ctx, stickerSet)
}

// Reserve the user's place in the queue now and add once it's their turn.
// `getItems` may resolve later (an album still arriving).
// Access was checked when the file arrived, but a queued file can wait
// minutes, and the owner may remove or limit the member meanwhile. Group
// packs go by group rights, not co-editing.
const mayStillAdd = async (ctx, stickerSet) => {
  if (ctx.chat.type !== 'private') return true
  if (coedit.idOf(stickerSet.owner) === coedit.idOf(ctx.session.userInfo)) return true
  return coedit.allowed(ctx, coedit.idOf(stickerSet), 'add')
}

// A pack made for waiting files is announced by their "Added" reply. When
// that reply never comes (queue full, an error), the pack is still named.
const announceCreated = (ctx, stickerSet, created, replyTo) => created
  ? reply(ctx, createdText(ctx, stickerSet) + (created.note || ''), replyTo, {
    reply_markup: Markup.inlineKeyboard([packButtons(ctx, stickerSet)])
  }).catch(() => {})
  : null

// `after` runs once the files are in (or refused), in the user's queue.
const schedule = (ctx, stickerSet, getItems, replyTo, { after, created } = {}) => {
  let reacted = null

  const queued = userQueue.enqueue(ctx.from.id, async () => {
    if (reacted) await reacted.then(() => setReaction(ctx, replyTo, null))
    try {
      if (!await mayStillAdd(ctx, stickerSet)) {
        return reply(ctx, ctx.i18n.t('coedit.no_access'), replyTo, {
          reply_markup: Markup.inlineKeyboard([packsAndNewRow(ctx)])
        })
      }
      await addItems(ctx, stickerSet, await getItems(), { created })
      if (after) await after()
    } catch (err) {
      await handleError(err, ctx).catch((e) => log.error('handleError failed:', e))
      await announceCreated(ctx, stickerSet, created, replyTo)
    }
  }, { concurrency: stickerSet.boost ? BOOST_CONCURRENCY : 1 })

  if (!queued) {
    metrics.track('queue_full')
    announceCreated(ctx, stickerSet, created, replyTo)
    if (Date.now() - (ctx.session.queueFullAt || 0) < QUEUE_FULL_QUIET_MS) return setReaction(ctx, replyTo, '🤷')
    ctx.session.queueFullAt = Date.now()
    return reply(ctx, ctx.i18n.t('sticker.add.error.queue_full'), replyTo)
  }

  // Waiting behind the user's earlier files — show it was received.
  if (!queued.started) reacted = setReaction(ctx, replyTo, '👀')
}

// Several stickers in a row from one pack that isn't the user's: they are
// probably collecting it, so copying the whole pack is offered — once.
const COPY_OFFER_AFTER = 3
const COPY_STREAK_MS = 10 * 60 * 1000

const noteForeignSticker = async (ctx, file, stickerSet) => {
  const name = file.stickerType === 'sticker' && file.set_name
  if (!name || name === stickerSet.name) return

  const streak = ctx.session.foreignStreak
  const same = streak && streak.name === name && Date.now() - streak.at < COPY_STREAK_MS
  const next = { name, count: same ? streak.count + 1 : 1, at: Date.now(), offered: same && streak.offered }
  ctx.session.foreignStreak = next
  if (next.count < COPY_OFFER_AFTER || next.offered) return
  next.offered = true

  if (await ctx.db.StickerSet.exists({ name, owner: ctx.session.userInfo.id })) return
  const source = await ctx.telegram.getStickerSet(name).catch(() => null)
  if (!source || source.stickers.length <= COPY_OFFER_AFTER) return

  metrics.track('copy_offer')
  ctx.session.copyOfferName = name
  await ctx.replyWithHTML(ctx.i18n.t('sticker.add.copy_offer.text', {
    title: escapeHTML(stripBotSuffix(source.title)),
    count: source.stickers.length
  }), {
    reply_markup: Markup.inlineKeyboard([
      [Markup.callbackButton(ctx.i18n.t('sticker.add.copy_offer.btn'), 'copy_offer')]
    ])
  }).catch(() => {})
}

const rememberPending = (ctx, item) => {
  const pending = ctx.session.pendingStickers
  const fresh = pending && Date.now() - pending.at < PENDING_TTL_MS
  // Past the cap the new file is the one left out, and it shows.
  if (fresh && pending.items.length >= MAX_PENDING_ITEMS) return setReaction(ctx, item.messageId, '🤷')
  ctx.session.pendingStickers = {
    at: fresh ? pending.at : Date.now(),
    items: [...(fresh ? pending.items : []), item]
  }
}

// Files are held for this chat and still fresh: flushPendingStickers will add them.
const hasPending = (ctx) => {
  const pending = ctx.session.pendingStickers
  return !!pending && Date.now() - pending.at <= PENDING_TTL_MS &&
    pending.items.length > 0 && pending.items[0].chatId === ctx.chat?.id
}

/**
 * Add the files a user sent before they had a pack, now that they do.
 * No-op when there is nothing pending (or it went stale); true when it added.
 * @param {Object} [options]
 * @param {Object} [options.created] the pack was just made for these files
 *   and said nothing yet: `{ note }`, a line for the add reply (see addSingle)
 */
const flushPendingStickers = (ctx, stickerSet, { created } = {}) => {
  const pending = ctx.session.pendingStickers
  ctx.session.pendingStickers = null
  if (!pending || Date.now() - pending.at > PENDING_TTL_MS || !pending.items.length) return
  if (pending.items[0].chatId !== ctx.chat?.id) return

  // The shared demo pack takes one write a minute: only the first file.
  let { items } = pending
  if (publicPackLimit.isPublic(stickerSet)) {
    if (!publicPackLimit.take(ctx.from.id)) return
    items = items.slice(0, 1)
  }

  metrics.track('pending_flushed')
  // The 👀 put on files held during the new-pack wizard has done its job.
  for (const item of pending.items) {
    if (item.held) setReaction(ctx, item.messageId, null)
  }
  schedule(ctx, stickerSet, () => items, items[0].replyTo, { created })
  return true
}

/**
 * A file sent while the new-pack wizard is open: kept and added once the pack
 * exists, instead of the wizard asking its question again. False when the
 * message carries no file.
 */
const holdForNewPack = (ctx) => {
  const file = extractMedia(ctx.message)
  if (!file) return false
  const messageId = ctx.message.message_id
  rememberPending(ctx, {
    file,
    caption: ctx.message.caption,
    replyTo: messageId,
    messageId,
    chatId: ctx.chat.id,
    held: true
  })
  setReaction(ctx, messageId, '👀')
  return true
}

// ── Where a file goes when there is no pack to take it ──────────────────────
// One rule for every such case: when there is one obvious pack, use it and say
// so; when there are several, ask once — the answer becomes the selected pack,
// so the question doesn't come back; when there is none, offer to make one.
// The file is held meanwhile (pendingStickers) and added as soon as it's known.

const sameId = (a, b) => String(a?._id || a || '') === String(b?._id || b || '')

// The user's own packs a file may go to, most recently used first, at most
// `max`. A custom emoji goes to emoji packs first, anything else to sticker
// packs first.
const recentPacks = async (ctx, { exclude, file, max = WHERE_PACKS * 2 } = {}) => {
  const query = {
    owner: ctx.session.userInfo.id,
    create: true,
    deleted: { $ne: true },
    hide: { $ne: true },
    inline: { $ne: true }
  }
  if (exclude) query._id = { $ne: exclude._id || exclude }
  const packs = await ctx.db.StickerSet.find(query).sort({ updatedAt: -1 }).limit(max)
  const wantEmoji = file?.type === 'custom_emoji'
  const rank = (pack) => ((pack.packType === 'custom_emoji') === wantEmoji ? 0 : 1)
  return packs.sort((x, y) => rank(x) - rank(y))
}

// Any pack of the user's own, hidden and inline ones included.
const ownsAnyPack = (ctx) => ctx.db.StickerSet.exists({
  owner: ctx.session.userInfo.id,
  create: true,
  deleted: { $ne: true }
})

// The pack files go to, set in the session and in the database at once. The
// add runs in the user's queue, after the update's own save of the user
// (bot/middleware.js persistUserIfDirty), and the next update reads the user
// from the database again (utils/user-update.js): a selection left to the
// session alone was gone by the next file, which then met the same gone or
// foreign pack and got the same message.
const setSelectedPack = async (ctx, pack) => {
  ctx.session.userInfo.stickerSet = pack
  await ctx.db.User.updateOne(
    { _id: ctx.session.userInfo._id },
    { $set: { stickerSet: pack ? pack._id : null } }
  ).catch((error) => logError(error, { where: 'sticker', level: 'warn' }))
}

// Make `pack` the one files go to, as picking it in /packs does.
const selectPack = async (ctx, pack) => {
  pack.updatedAt = new Date()
  await ctx.db.StickerSet.updateOne({ _id: pack._id }, { updatedAt: pack.updatedAt })
  await setSelectedPack(ctx, pack)
}

// Button labels for `packs`. Two packs with one title (made before titles were
// numbered, or named so by hand) get their address after it, which is unique.
const packButtonTexts = (packs) => {
  const label = (pack) => (pack.packType === 'custom_emoji' ? '✨ ' : '') + stripBotSuffix(pack.title)
  const labels = packs.map(label)
  return labels.map((text, index) => labels.indexOf(text) === labels.lastIndexOf(text)
    ? text
    : `${text} · ${String(packs[index].name || '').replace(/_by_\w+$/, '')}`)
}

// The type of pack a held file asks for when one is made in one tap.
const quickPackType = (file) => (file?.type === 'custom_emoji' ? 'custom_emoji' : 'regular')

// Mark the held files of this message as waiting (👀), so the flush clears it.
const markHeld = (ctx, messageId) => {
  for (const item of ctx.session.pendingStickers?.items || []) {
    if (item.messageId === messageId) item.held = true
  }
  setReaction(ctx, messageId, '👀')
}

// The first file of someone with no pack at all: no question — a sticker pack
// named after them ("Lina — stickers") is made and the file added, with one
// reply "Added to …" (scenes/pack-new.js, newPackConfirm with `quick`).
// Emoji packs are made from /new or the Emoji tab.
// Per process, not in the session: two updates that start together each get
// a fresh session object, so a session flag let both make a pack.
const makingFirstPack = new Map()

const autoFirstPack = async (ctx, replyTo) => {
  // Another file of the same burst is making the pack: this one goes in with it.
  const busySince = makingFirstPack.get(ctx.from.id) || 0
  if (Date.now() - busySince < QUICK_PACK_MS) return markHeld(ctx, replyTo)
  makingFirstPack.set(ctx.from.id, Date.now())
  metrics.track('first_pack_auto')
  try {
    const title = await autoPackTitle(ctx, 'regular')
    ctx.session.scene = { newPack: { packType: 'regular', title, quick: true } }
    await ctx.scene.enter('newPackConfirm')
  } finally {
    makingFirstPack.delete(ctx.from.id)
  }
}

// No pack to offer: one tap makes one and adds the held files (quick_pack in
// bot/commands.js). `lead` says why, when there was a pack a moment ago.
const offerNewPack = (ctx, replyTo, lead = '') => {
  metrics.track('no_pack_prompt')
  return reply(ctx, lead + ctx.i18n.t('sticker.add.no_pack.text'), replyTo, {
    reply_markup: Markup.inlineKeyboard([
      [{ ...Markup.callbackButton(ctx.i18n.t('sticker.add.no_pack.btn_sticker'), 'quick_pack:regular'), style: 'primary' }],
      [Markup.callbackButton(ctx.i18n.t('sticker.add.no_pack.btn_emoji'), 'quick_pack:custom_emoji')]
    ])
  })
}

/**
 * Send the held files (pendingStickers) where they most likely belong.
 * @param {Object} [options]
 * @param {string} [options.lead] HTML line saying why the usual pack is out
 * @param {Object} [options.exclude] a pack not to offer (the one that failed)
 * @param {Object} [options.file] the first held file, to prefer packs of its kind
 */
const routeHeld = async (ctx, replyTo, { lead, exclude, file } = {}) => {
  const prefix = lead ? lead + '\n\n' : ''
  const ranked = await recentPacks(ctx, { exclude, file })
  const packs = ranked.slice(0, WHERE_PACKS)

  if (packs.length === 0) {
    // Without a reason (a pack that just went away) and for a file that makes
    // a sticker, the very first one needs no question.
    if (!lead && quickPackType(file) === 'regular' && !await ownsAnyPack(ctx)) return autoFirstPack(ctx, replyTo)
    return offerNewPack(ctx, replyTo, prefix)
  }

  if (packs.length === 1) {
    const [pack] = packs
    await selectPack(ctx, pack)
    metrics.track('where_auto')
    // Without a reason there's nothing to explain: "Added to <pack>" follows.
    if (lead) {
      await reply(ctx, prefix + ctx.i18n.t('sticker.add.where.moved', {
        title: escapeHTML(stripBotSuffix(pack.title)),
        link: packLink(pack)
      }), replyTo).catch(() => {})
    }
    return flushPendingStickers(ctx, pack)
  }

  metrics.track('where_prompt')
  return reply(ctx, prefix + ctx.i18n.t('sticker.add.where.text'), replyTo, {
    reply_markup: whereKeyboard(ctx, packs, { more: ranked.length > WHERE_PACKS, file })
  })
}

// One row per pack, then [Other packs] (when there are more) or [My packs],
// and [New pack]. The list here is the user's own recent packs only; the full
// list (shared, inline, older ones) is /packs, and picking a pack there adds
// the held files too (handlers/packs.js). The new pack is made in one tap,
// like the one offered when there is none.
const whereKeyboard = (ctx, packs, { more, file }) => {
  const last = [
    more
      ? Markup.callbackButton(ctx.i18n.t('sticker.add.where.btn_more'), 'add_to:more')
      : Markup.callbackButton(ctx.i18n.t('cmd.start.commands.packs'), 'packs:null'),
    Markup.callbackButton(ctx.i18n.t('cmd.start.btn.new'), `quick_pack:${quickPackType(file)}`)
  ]
  return Markup.inlineKeyboard([
    ...packButtonTexts(packs).map((text, index) => [Markup.callbackButton(text, `add_to:${packs[index].id}`)]),
    last
  ])
}

// "Other packs" under "Where to add?": the same question, in place, with more
// of the user's packs. A tap on one adds the held files (add_to:<id>).
const showMorePacks = async (ctx) => {
  await ctx.answerCbQuery().catch(() => {})
  if (!ctx.session.userInfo) ctx.session.userInfo = await ctx.db.User.getData(ctx.from)
  const file = ctx.session.pendingStickers?.items?.[0]?.file
  const packs = (await recentPacks(ctx, { file, max: MORE_PACKS }))
  if (!packs.length) return
  await ctx.editMessageReplyMarkup(whereKeyboard(ctx, packs, { more: false, file })).catch(() => {})
}

// A pack Telegram no longer has (deleted via @Stickers or a client): taken out
// of the list and the selection, like any deleted pack, so the next file
// doesn't hit it again. `deletedAt` is what the API stamps for a pack gone in
// Telegram; `ownerDeletedAt` (restorable) stays unset.
const dropGonePack = async (ctx, stickerSet) => {
  await ctx.db.StickerSet.updateOne({ _id: stickerSet._id }, { deleted: true, deletedAt: new Date() }).catch(() => {})
  if (sameId(ctx.session.userInfo.stickerSet, stickerSet)) await setSelectedPack(ctx, null)
  metrics.track('pack_gone')
}

// The continuation of a full pack is offered by name: "Cats" → "Cats 2", or
// the first number the user doesn't have yet.
const offerNextPack = async (ctx, stickerSet, replyTo) => {
  metrics.track('pack_full_prompt')
  const nextTitle = await freeTitle(ctx, stickerSet.title, { next: true })
  const type = stickerSet.packType === 'custom_emoji' ? 'custom_emoji' : 'regular'
  return reply(ctx, ctx.i18n.t('sticker.add.full.text', {
    title: escapeHTML(stripBotSuffix(stickerSet.title)),
    link: packLink(stickerSet)
  }), replyTo, {
    reply_markup: Markup.inlineKeyboard([
      [{
        ...Markup.callbackButton(ctx.i18n.t('sticker.add.full.btn_next', {
          title: substrUnicode(nextTitle, 0, 40)
        }), `quick_pack:${type}:${stickerSet.id}`),
        style: 'primary'
      }],
      [Markup.callbackButton(ctx.i18n.t('cmd.start.commands.packs'), 'packs:null')],
      // Or make room: the delete mode removes any sticker sent to it. Its
      // own row: the label is too long to share one.
      [Markup.callbackButton(ctx.i18n.t('cmd.start.commands.delete'), 'delete_sticker')]
    ])
  })
}

// Only in private chats, and not for inline packs (they live in our DB only).
const rescuable = (ctx, stickerSet, result) => {
  if (ctx.chat.type !== 'private' || stickerSet.inline || !result?.error?.telegram) return false
  const reason = matchTelegramErrorReason(result.error.telegram)
  return reason === 'pack_invalid' || reason === 'pack_full'
}

/**
 * The pack refused the files for good (gone or full): hold them and find them
 * a pack instead of an error the user has to work around. True when handled.
 */
const rescue = async (ctx, stickerSet, result, items, replyTo) => {
  if (!rescuable(ctx, stickerSet, result)) return false
  for (const item of items) rememberPending(ctx, item)

  if (matchTelegramErrorReason(result.error.telegram) === 'pack_full') {
    await offerNextPack(ctx, stickerSet, replyTo)
    return true
  }

  await dropGonePack(ctx, stickerSet)
  await routeHeld(ctx, replyTo, {
    lead: ctx.i18n.t('sticker.add.where.gone', { title: escapeHTML(stripBotSuffix(stickerSet.title)) }),
    exclude: stickerSet,
    file: items[0]?.file
  })
  return true
}

// The selection is dropped and the files are held and routed like files that
// had no pack. In a group there is nothing to route to: it asks for a pack.
const refuseForeignPack = async (ctx, stickerSet, items) => {
  logError('add into a pack the bot did not make', {
    kind: 'foreign_pack',
    where: 'sticker',
    level: 'warn',
    fields: { thirdParty: !!stickerSet.thirdParty, created: !!stickerSet.create, chat: ctx.chat.type }
  })
  const replyTo = items[0]?.replyTo

  if (ctx.chat.type !== 'private') {
    await ctx.db.Group.updateOne({ telegram_id: ctx.chat.id, stickerSet: stickerSet._id }, { $unset: { stickerSet: 1 } }).catch(() => {})
    return reply(ctx, ctx.i18n.t('sticker.add.error.no_selected_group_pack'), replyTo, {
      reply_markup: Markup.inlineKeyboard([
        Markup.switchToCurrentChatButton(ctx.i18n.t('cmd.packs.select_group_pack'), 'select_group_pack')
      ])
    })
  }

  if (sameId(ctx.session.userInfo.stickerSet, stickerSet)) await setSelectedPack(ctx, null)
  for (const item of items) rememberPending(ctx, item)
  return routeHeld(ctx, replyTo, { exclude: stickerSet, file: items[0]?.file })
}

const resolveGroupPack = async (ctx, replyTo) => {
  const group = await ctx.db.Group.findOne({ telegram_id: ctx.chat.id }).populate('stickerSet')

  if (!group || !group.stickerSet) {
    await reply(ctx, ctx.i18n.t('sticker.add.error.no_selected_group_pack'), replyTo, {
      reply_markup: Markup.inlineKeyboard([
        Markup.switchToCurrentChatButton(ctx.i18n.t('cmd.packs.select_group_pack'), 'select_group_pack')
      ])
    })
    return null
  }

  if (group.settings?.rights?.add !== 'all') {
    const member = await ctx.telegram.getChatMember(ctx.chat.id, ctx.from.id).catch(() => null)
    if (!['creator', 'administrator'].includes(member?.status)) {
      await reply(ctx, ctx.i18n.t('sticker.add.error.no_rights'), replyTo)
      return null
    }
  }

  return group.stickerSet
}

module.exports = async (ctx, next) => {
  const isSsCommand = !!ctx.message?.text?.startsWith('/ss')

  if (isSsCommand && !ctx.message.reply_to_message) {
    return reply(ctx, ctx.i18n.t('sticker.add.error.reply'), ctx.message.message_id)
  }

  // Where the media is: the message itself, the message /ss replies to, or
  // the bot's own message under an "Add to pack" button.
  const source = ctx.callbackQuery
    ? ctx.callbackQuery.message
    : (isSsCommand ? ctx.message.reply_to_message : ctx.message)
  const replyTo = (ctx.message || ctx.callbackQuery.message).message_id

  if (!ctx.session.userInfo) ctx.session.userInfo = await ctx.db.User.getData(ctx.from)

  let file = extractMedia(source)
  if (!file) file = await resolveCustomEmoji(ctx, source)

  if (!file) {
    // Plain text isn't ours to handle.
    if (!ctx.callbackQuery && !isSsCommand && source?.text) return next()

    if (ctx.chat.type === 'private') {
      // "Send the image as a file" is no advice for someone who just did.
      const doc = source?.document
      const heic = /heic|heif/i.test(doc?.mime_type || '') || /\.hei[cf]$/i.test(doc?.file_name || '')
      return reply(ctx, ctx.i18n.t(`sticker.add.error.file_type.${heic ? 'heic' : 'unknown'}`), replyTo)
    }
    return reply(ctx, ctx.i18n.t('sticker.add.quote'), replyTo, {
      reply_markup: Markup.inlineKeyboard([
        Markup.urlButton(ctx.i18n.t('cmd.start.commands.add_to_group'), 'https://t.me/QuotLyBot?startgroup=bot')
      ])
    })
  }

  ctx.replyWithChatAction('upload_document').catch(() => {})
  metrics.track('sticker_received')

  const item = {
    file,
    caption: source.caption,
    replyTo,
    messageId: source.message_id,
    chatId: ctx.chat.id
  }
  // A real album, or a quick series of forwarded files: both are collected
  // and handled as one batch (one queue slot, one summary).
  const batchable = !ctx.callbackQuery && !isSsCommand && ctx.chat.type === 'private'
  const albumId = batchable && source.media_group_id
  const forwarded = batchable && !albumId && !!(source.forward_origin || source.forward_date)
  if (forwarded) item.series = true
  const album = albumId
    ? mediaGroup.collect(`${ctx.chat.id}:${albumId}`, item)
    : (forwarded ? mediaGroup.collect(`${ctx.chat.id}:forwarded`, item, SERIES_QUIET_MS) : null)

  if (ctx.chat.type === 'private') {
    const { stickerSet } = ctx.session.userInfo

    if (!stickerSet) {
      rememberPending(ctx, item)
      if (album && !album.first) return
      // The whole album is held before it's routed.
      if (album) await album.items
      return routeHeld(ctx, replyTo, { file: item.file })
    }

    // Someone else's pack: members can be removed or limited at any time.
    if (coedit.idOf(stickerSet.owner) !== coedit.idOf(ctx.session.userInfo)) {
      if (album && !album.first) return
      const access = await coedit.getAccess(ctx, stickerSet)
      if (!coedit.can(access, 'add')) {
        ctx.session.userInfo.stickerSet = null
        for (const held of album ? await album.items : [item]) rememberPending(ctx, held)
        return routeHeld(ctx, replyTo, {
          lead: ctx.i18n.t('sticker.add.where.no_access', { title: escapeHTML(stripBotSuffix(stickerSet.title)) }),
          exclude: stickerSet,
          file: item.file
        })
      }
    }

    // The shared demo pack takes one write a minute per user, whatever the
    // entry point (/ss, a custom emoji, the add button, an album) — of an
    // album only the first file.
    if (publicPackLimit.isPublic(stickerSet)) {
      if (album && !album.first) return
      if (!publicPackLimit.take(ctx.from.id)) return reply(ctx, ctx.i18n.t('ratelimit'), replyTo)
      schedule(ctx, stickerSet, () => [item], replyTo)
      // The rest of an album used to vanish without a word.
      const rest = album ? (await album.items).length - 1 : 0
      if (rest > 0) await reply(ctx, ctx.i18n.t('sticker.add.public_one', { count: rest }), replyTo).catch(() => {})
      return
    }

    if (album) {
      if (!album.first) return
      // A forwarded series still counts toward the "copy the whole pack" offer.
      const after = forwarded && !stickerSet.inline
        ? async () => { for (const it of await album.items) await noteForeignSticker(ctx, it.file, stickerSet) }
        : null
      return schedule(ctx, stickerSet, () => album.items, replyTo, { after })
    }
    return schedule(ctx, stickerSet, () => [item], replyTo, {
      after: stickerSet.inline ? null : () => noteForeignSticker(ctx, item.file, stickerSet)
    })
  }

  const stickerSet = await resolveGroupPack(ctx, replyTo)
  if (!stickerSet) return

  return schedule(ctx, stickerSet, () => [item], replyTo)
}

module.exports.flushPendingStickers = flushPendingStickers
module.exports.makingFirstPack = makingFirstPack
module.exports.hasPending = hasPending
module.exports.holdForNewPack = holdForNewPack
module.exports.selectPack = selectPack
module.exports.showMorePacks = showMorePacks
// For scripts/test-sticker-routing.js.
module.exports._test = { routeHeld, rescue, noteForeignSticker, mayDelete, addItems, heicRefusal }
