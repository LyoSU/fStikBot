const fs = require('fs')
const path = require('path')
const Scene = require('telegraf/scenes/base')
const Markup = require('telegraf/markup')

const {
  escapeHTML,
  addSticker,
  countUncodeChars,
  substrUnicode
} = require('../utils')
const packLink = require('../utils/pack-link')
const autoPackTitle = require('../utils/auto-pack-title')
const { normalizeName, fitName, autoNameCandidates, NAME_REJECTED } = require('../pack-ops/names')
const { humanizeTelegramError } = require('../utils/telegram-error')
const { runInCopyScope } = require('../utils/retry-api')
const { buildSeedPlan, isFileRejectionError, stickerFormatOf, emojiListOf } = require('../utils/file-id-reuse')
const { removePlaceholderIfPending } = require('../utils/placeholder')
const { takenDown } = require('../utils/takedowns')
const { flushPendingStickers, hasPending, holdForNewPack } = require('../handlers/sticker')
const log = require('../utils/logger').scope('pack-new')
const metrics = require('../utils/metrics')
const { countStep, startSteps } = require('../utils/wizard-steps')
const { syncBalance } = require('../utils/session-balance')
const stripBotSuffix = require('../utils/strip-bot-suffix')
const { cancelButton, settleQuestion, askInPlace, takeQuestion, staleToast } = require('../utils/wizard-question')

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// A copy is done strictly one sticker at a time, in original order: that's
// the only way the copy mirrors the source ordering (a parallel/bulk pass
// reorders any sticker that has to be re-added) and it keeps us under
// Telegram's per-user sticker limit. COPY_PACE_MS is the gap between
// stickers; on a 429 the copy-scope policy simply waits out Telegram's
// retry_after and continues, so the copy completes instead of erroring out.
const COPY_PACE_MS = parseInt(process.env.COPY_PACE_MS, 10) || 1000

// createNewStickerSet takes at most 50 stickers.
const SEED_BATCH = 50

// Absolute: Telegraf resolves a string source with fs.existsSync, so a bare
// filename only worked while the process happened to start in the repo root.
// Buffers, not paths: telegraf turns a path into a read stream inside the
// payload, and retry-api can only resend an upload whose bytes are still there.
const placeholder = {
  regular: fs.readFileSync(path.join(__dirname, '..', 'sticker_placeholder.webm')),
  custom_emoji: fs.readFileSync(path.join(__dirname, '..', 'emoji_placeholder.webm'))
}

// Resolve the placeholder's *canonical* file_unique_id — the one Telegram
// reports via getStickerSet, NOT the one uploadStickerFile returns.
//
// These two are DIFFERENT strings for the same sticker (an uploaded file and
// the sticker it becomes inside a set are distinct objects). removePlaceholder-
// IfPending matches the marker against getStickerSet's stickers, so the marker
// must hold the getStickerSet value or it never matches. Right after
// createNewStickerSet the set holds exactly the placeholder at index 0.
//
// A freshly created set isn't always visible to getStickerSet on the very first
// read (Telegram-side propagation lag), so retry a few times with a short
// backoff. Returns null only if the set never materialises in time — the
// placeholder then just isn't auto-removed.
const resolvePlaceholderUniqueId = async (ctx, name) => {
  for (let attempt = 0; attempt < 5; attempt++) {
    const set = await ctx.telegram.getStickerSet(name).catch(() => null)
    const uniqueId = set?.stickers?.[0]?.file_unique_id
    if (uniqueId) return uniqueId
    await delay(500)
  }
  log.error(`placeholder unique id unresolved for ${name}; placeholder will not be auto-removed`)
  return null
}

// getFileLink fails now and then for a file that is fine a moment later
// ("wrong file_id or the file is temporarily unavailable"): one more try.
const FILE_LINK_RETRY_MS = 2000

const getFileLinkWithRetry = async (ctx, fileId) => {
  try {
    return await ctx.telegram.getFileLink(fileId)
  } catch (err) {
    log.warn('copy: getFileLink failed, retrying:', err.message)
  }
  await delay(FILE_LINK_RETRY_MS)
  try {
    return await ctx.telegram.getFileLink(fileId)
  } catch (err) {
    log.error('copy: getFileLink failed:', err.message)
    return null
  }
}

// Download a source sticker and re-upload it via uploadStickerFile,
// returning the InputSticker entry ({ sticker: file_id, format, emoji_list })
// or null if it couldn't be fetched/uploaded. Runs in copy scope, so a 429
// is waited out rather than failed fast.
const uploadSourceSticker = async (ctx, sticker, onWait) => {
  const stickerFormat = stickerFormatOf(sticker)

  const fileLink = await getFileLinkWithRetry(ctx, sticker.file_id)
  if (!fileLink) return null

  // Native fetch: got 11 can crash the process with a late socket error
  // (see utils/send-sticker-as-document.js).
  const buffer = await fetch(fileLink, { signal: AbortSignal.timeout(30000) })
    .then(async (response) => response.ok ? Buffer.from(await response.arrayBuffer()) : null)
    .catch(() => null)
  if (!buffer) return null

  const uploaded = await runInCopyScope(() => ctx.telegram.callApi('uploadStickerFile', {
    user_id: ctx.from.id,
    sticker_format: stickerFormat,
    sticker: { source: buffer }
  }), { onWait }).catch((error) => ({ error }))

  if (!uploaded || uploaded.error) return null

  return { sticker: uploaded.file_id, format: stickerFormat, emoji_list: emojiListOf(sticker) }
}

// A "⏳" message that turns into "wait N s — I'll go on myself" while
// Telegram makes a call wait (the bot waits, the person does nothing), and
// goes away when the step is done.
const startWaitMessage = async (ctx) => {
  const message = await ctx.replyWithHTML('⏳')
  const edit = (text) => ctx.telegram.editMessageText(message.chat.id, message.message_id, null, text).catch(() => {})
  return {
    onWait: (seconds) => edit(ctx.i18n.t('sticker.add.rate_limit_wait', { seconds })),
    progress: (text) => edit(text),
    done: () => ctx.telegram.deleteMessage(ctx.chat.id, message.message_id).catch(() => {})
  }
}

const buyCreditsButton = (ctx) => ({ ...Markup.callbackButton(ctx.i18n.t('scenes.boost.btn.buy'), 'donate:topup'), style: 'primary' })

// A copy's "Change pack type": back to the type question, the copy kept.
const retypeButton = (ctx) => Markup.callbackButton(ctx.i18n.t('scenes.copy.btn.change_type'), 'wiz:retype')

const retype = async (ctx) => {
  if (!takeQuestion(ctx)) return staleToast(ctx)
  await ctx.answerCbQuery().catch(() => {})
  const { newPack, copyPack } = ctx.session.scene || {}
  if (!copyPack) return ctx.scene.leave()
  return ctx.scene.enter('newPack', { copyPack, newPack: { fillColor: newPack?.fillColor, steps: newPack?.steps }, chooseType: true })
}

// Open the pack, or send it to a chat (inline), and its menu (pack_menu:<id>,
// edited in place): under every message that ends the wizard with a pack.
const packButtons = (ctx, stickerSet) => Markup.inlineKeyboard([[
  stickerSet.inline
    ? Markup.switchToChatButton(ctx.i18n.t('callback.pack.btn.send_to_chat'), '')
    : Markup.urlButton(ctx.i18n.t('callback.pack.btn.use_pack'), `https://${packLink(stickerSet)}`),
  Markup.callbackButton(ctx.i18n.t('callback.pack.btn.manage'), `pack_menu:${stickerSet.id}`)
]])

const replyTo = (ctx) => ({
  reply_to_message_id: ctx.message?.message_id,
  allow_sending_without_reply: true
})

// Everything after the first slow call may run when the user has already moved
// on (/cancel, another command or a new wizard replace session.scene), so the
// wizard only cleans up after itself while it is still the current one.
const wizardOf = (ctx) => ctx.session.scene?.newPack

// A file sent mid-wizard is kept for the new pack. Not in a copy: a copy ends
// by copying the source, not by adding files held for it.
const holdFile = (ctx) => !ctx.session.scene?.copyPack && holdForNewPack(ctx)
const holdOrNext = (ctx, next) => (holdFile(ctx) ? undefined : next())

// While the pack was being made the person may have entered another mode
// (/delete): it doesn't touch session.scene, and it must stay on.
const WIZARD_SCENES = ['newPack', 'newPackCopyPay', 'newPackTitle', 'newPackName', 'newPackConfirm']
const inAnotherMode = (ctx) => !!ctx.scene.current && !WIZARD_SCENES.includes(ctx.scene.current.id)

const abandon = async (ctx, newPack) => {
  if (wizardOf(ctx) !== newPack) return
  if (inAnotherMode(ctx)) {
    delete ctx.session.scene.newPack
    delete ctx.session.scene.copyPack
    return
  }
  ctx.session.scene = {}
  return ctx.scene.leave()
}

const newPack = new Scene('newPack')

// The type question; a typed answer gets it again (the guard asks
// `scene.prompt`), a file is held for the pack.
const typeQuestion = (ctx) => ({
  text: ctx.i18n.t('scenes.new_pack.pack_type'),
  extra: {
    reply_markup: Markup.inlineKeyboard([
      // One primary choice: most people make stickers.
      [{ ...Markup.callbackButton(ctx.i18n.t('scenes.new_pack.regular'), 'wiz:type:regular'), style: 'primary' }],
      [Markup.callbackButton(ctx.i18n.t('scenes.new_pack.custom_emoji'), 'wiz:type:custom_emoji')],
      [cancelButton(ctx)]
    ])
  }
})

newPack.prompt = typeQuestion

newPack.enter(async (ctx) => {
  if (!ctx.session.scene) ctx.session.scene = {}

  // Start from a clean slate every time: leftovers from an abandoned wizard
  // used to bleed into the next run. Everything this run needs comes via
  // ctx.scene.state.
  const enterState = ctx.scene.state || {}
  ctx.session.scene.newPack = { ...(enterState.newPack || {}) }
  if (enterState.copyPack) ctx.session.scene.copyPack = enterState.copyPack
  else delete ctx.session.scene.copyPack
  if (!enterState.chooseType) {
    metrics.track(enterState.copyPack ? 'copy_started' : 'new_pack_started')
    startSteps(ctx.session.scene)
  }

  const args = ctx.message?.text?.split(' ') || []
  // Adaptive emoji (repainted in the text colour) are rare and the word means
  // nothing to most people, so the type step doesn't offer them: `/new adaptive`
  // makes one, and a copy of an adaptive pack stays adaptive.
  if (['fill', 'adaptive'].includes(args[1])) {
    Object.assign(ctx.session.scene.newPack, { packType: 'custom_emoji', fillColor: true })
  }

  if (ctx.session.scene.newPack.inline) return ctx.scene.enter('newPackTitle')

  // A copy keeps the source's type unless the user asks to change it.
  if (ctx.session.scene.copyPack && !enterState.chooseType) return ctx.scene.enter('newPackTitle')

  // Started from a /packs tab: the type is already chosen.
  if (ctx.session.scene.newPack.packType && !ctx.session.scene.copyPack) return ctx.scene.enter('newPackTitle')

  // Back here by "Change pack type": the tapped question turns into this one.
  countStep(ctx.session.scene, 'type_asked')
  const { text, extra } = typeQuestion(ctx)
  await askInPlace(ctx, text, extra)
})

newPack.action(/^wiz:type:(regular|custom_emoji)$/, async (ctx) => {
  // Each wiz: step runs once per question: two quick taps on a title made
  // two packs (utils/wizard-question.js takeQuestion).
  if (!takeQuestion(ctx)) return staleToast(ctx)
  await ctx.answerCbQuery().catch(() => {})
  const { newPack, copyPack } = ctx.session.scene || {}
  if (!newPack) return ctx.scene.leave()
  countStep(ctx.session.scene, 'type_chosen')

  if (ctx.match[1] === 'custom_emoji') {
    newPack.packType = 'custom_emoji'
    // A copy of an adaptive emoji pack stays adaptive.
    newPack.fillColor = !!(copyPack && newPack.fillColor)
  } else {
    newPack.packType = 'regular'
    newPack.fillColor = false
  }

  if (copyPack && copyPack.sticker_type !== newPack.packType) return ctx.scene.enter('newPackCopyPay')

  return ctx.scene.enter('newPackTitle')
})

newPack.on('message', holdOrNext)

const newPackCopyPay = new Scene('newPackCopyPay')

// Without credits the first button buys them; either way the person can pick
// another type or cancel, never stuck on the price.
const payQuestion = (ctx) => {
  const balance = ctx.session.userInfo?.balance || 0
  const first = balance < 1
    ? buyCreditsButton(ctx)
    : { ...Markup.callbackButton(ctx.i18n.t('scenes.copy.pay_btn'), 'wiz:pay'), style: 'primary' }
  return {
    text: ctx.i18n.t('scenes.copy.pay', { balance }),
    extra: { reply_markup: Markup.inlineKeyboard([[first], [retypeButton(ctx)], [cancelButton(ctx)]]) }
  }
}

newPackCopyPay.prompt = payQuestion

newPackCopyPay.enter(async (ctx) => {
  countStep(ctx.session.scene, 'pay_asked')
  const { text, extra } = payQuestion(ctx)
  await askInPlace(ctx, text, extra)
})

newPackCopyPay.action('wiz:pay', async (ctx) => {
  if (!takeQuestion(ctx)) return staleToast(ctx)
  await ctx.answerCbQuery().catch(() => {})
  countStep(ctx.session.scene, 'paid')
  return ctx.scene.enter('newPackTitle')
})

newPackCopyPay.action('wiz:retype', retype)

const newPackTitle = new Scene('newPackTitle')

const titleQuestion = async (ctx) => {
  const { newPack, copyPack } = ctx.session.scene

  // One suggestion in the user's language ("Lina — stickers"); random English
  // names read as noise to most people.
  const suggestions = [await autoPackTitle(ctx, newPack.packType)]
  let text = ctx.i18n.t('scenes.new_pack.pack_title')

  if (copyPack) {
    // The source's own title is the most likely choice for a copy.
    suggestions.unshift(await autoPackTitle.freeTitle(ctx, copyPack.title))
    text = ctx.i18n.t('scenes.copy.title', {
      originalTitle: escapeHTML(stripBotSuffix(copyPack.title)),
      originalLink: packLink(copyPack),
      count: copyPack.stickers.length
    })
  }

  // A title can be longer than callback_data allows: the button carries its
  // index, the titles stay with the wizard.
  newPack.suggestions = suggestions
  const keyboard = suggestions.map((name, index) => [Markup.callbackButton(name, `wiz:title:${index}`)])
  if (!newPack.inline && !newPack.name) keyboard.push([Markup.callbackButton(ctx.i18n.t('scenes.new_pack.btn.custom_link'), 'wiz:link')])
  if (copyPack) keyboard.push([retypeButton(ctx)])
  keyboard.push([cancelButton(ctx)])

  return { text, extra: { disable_web_page_preview: true, reply_markup: Markup.inlineKeyboard(keyboard) } }
}

// Something other than a title (a sticker during a copy, a voice) gets the
// title question again, not "unexpected".
newPackTitle.prompt = (ctx) => ctx.session.scene?.newPack ? titleQuestion(ctx) : null

newPackTitle.enter(async (ctx) => {
  if (!ctx.session.scene?.newPack) return ctx.scene.leave()
  countStep(ctx.session.scene, 'title_asked')
  const { text, extra } = await titleQuestion(ctx)
  await askInPlace(ctx, text, extra)
})

// A suggestion tapped or a title typed: cut to the limit, and said so on the
// "ready" card (cutNote).
const takeTitle = (ctx, title) => {
  const { newPack } = ctx.session.scene
  countStep(ctx.session.scene, 'title_chosen')
  newPack.cut = countUncodeChars(title) > ctx.config.charTitleMax
  newPack.title = newPack.cut ? substrUnicode(title, 0, ctx.config.charTitleMax) : title
  return ctx.scene.enter('newPackConfirm')
}

newPackTitle.action(/^wiz:title:(\d+)$/, async (ctx) => {
  if (!takeQuestion(ctx)) return staleToast(ctx)
  await ctx.answerCbQuery().catch(() => {})
  const title = ctx.session.scene?.newPack?.suggestions?.[Number(ctx.match[1])]
  if (!title) return
  return takeTitle(ctx, title)
})

// The address is asked right away and the title after it: a "send the title
// first, then I'll ask for the address" message used to sit in between.
newPackTitle.action('wiz:link', async (ctx) => {
  if (!takeQuestion(ctx)) return staleToast(ctx)
  await ctx.answerCbQuery().catch(() => {})
  if (!ctx.session.scene?.newPack) return ctx.scene.leave()
  return ctx.scene.enter('newPackName')
})

newPackTitle.action('wiz:retype', retype)

newPackTitle.on('text', (ctx) => {
  if (!ctx.session.scene?.newPack) return ctx.scene.leave()
  return takeTitle(ctx, ctx.message.text)
})

newPackTitle.on('message', holdOrNext)

const newPackName = new Scene('newPackName')

// Entered with { error } when Telegram refused an address: a refused address
// the user typed gets just the reason — one message, the rules are known by
// then. Refused generated addresses also get the rules.
const nameQuestion = (ctx, error) => {
  const ownName = !!ctx.session.scene?.newPack?.name
  // Asked from the title step, before any title: it can go back there.
  const fromTitle = !error && !ctx.session.scene?.newPack?.title
  let text = ctx.i18n.t('scenes.new_pack.pack_name')
  if (error) text = ownName ? ctx.i18n.t(error) : `${ctx.i18n.t(error)}\n\n${text}`
  // Say why the address comes first, or the order reads as backwards.
  else if (fromTitle) text += `\n\n${ctx.i18n.t('scenes.new_pack.pack_name_first')}`

  const keyboard = [[cancelButton(ctx)]]
  if (fromTitle) keyboard.unshift([Markup.callbackButton(ctx.i18n.t('scenes.btn.back'), 'wiz:back')])
  return { text, extra: { disable_web_page_preview: true, reply_markup: Markup.inlineKeyboard(keyboard) } }
}

newPackName.prompt = (ctx) => nameQuestion(ctx)

// "Set my own link" turns the title question into this one; a refused
// address (entered with { error }) is a new message under the waits.
newPackName.enter((ctx) => {
  countStep(ctx.session.scene, ctx.scene.state?.error ? 'name_refused' : 'link_asked')
  const { text, extra } = nameQuestion(ctx, ctx.scene.state?.error)
  return askInPlace(ctx, text, { ...replyTo(ctx), ...extra })
})

// Changed their mind about an own address: the title question again, in place.
newPackName.action('wiz:back', async (ctx) => {
  if (!takeQuestion(ctx)) return staleToast(ctx)
  await ctx.answerCbQuery().catch(() => {})
  if (!ctx.session.scene?.newPack) return ctx.scene.leave()
  return ctx.scene.enter('newPackTitle')
})

newPackName.on('text', (ctx) => {
  if (!ctx.session.scene?.newPack) return ctx.scene.enter('newPack')
  const { newPack } = ctx.session.scene
  countStep(ctx.session.scene, 'link_sent')
  newPack.name = ctx.message.text
  return ctx.scene.enter(newPack.title ? 'newPackConfirm' : 'newPackTitle')
})

newPackName.on('message', holdOrNext)

// createNewStickerSet under the first name Telegram accepts. For a pack the
// user named that's their name or nothing.
// A seed made of file_ids that Telegram refuses for a file reason is retried
// once with `reupload()` (which returns the whole seed, re-uploaded) — a file
// that can't be reused still copies. Returns { name, stickers } on success.
const createSet = async (ctx, { names, title, packType, fillColor, stickers, copy, reupload }) => {
  let lastError = null
  let canReupload = !!reupload

  for (const name of names) {
    if (await ctx.db.StickerSet.exists({ name })) {
      lastError = { description: 'Bad Request: sticker set name is already occupied' }
      continue
    }

    const call = () => ctx.telegram.callApi('createNewStickerSet', {
      user_id: ctx.from.id,
      name,
      title,
      stickers,
      sticker_type: packType,
      needs_repainting: !!fillColor
    })
    let created = await (copy ? runInCopyScope(call) : call()).then(() => true).catch((error) => {
      lastError = error
      return false
    })

    if (!created && canReupload && !NAME_REJECTED.test(lastError?.description || '') && isFileRejectionError(lastError)) {
      canReupload = false
      log.info(`seed by file_id refused (${lastError.description}) — falling back to re-upload`)
      stickers = await reupload()
      if (stickers.length === 0) break
      created = await runInCopyScope(call).then(() => true).catch((error) => {
        lastError = error
        return false
      })
    }

    if (created) return { name, stickers }
    if (!NAME_REJECTED.test(lastError?.description || '')) break
  }

  return { error: lastError || {} }
}

// Tell the user why creating failed, and where to go from here.
const handleCreateError = async (ctx, error, { customName, newPack }) => {
  const description = error?.description || ''

  if (NAME_REJECTED.test(description)) {
    const key = /invalid/i.test(description)
      ? 'scenes.new_pack.error.telegram.name_invalid'
      : 'scenes.new_pack.error.telegram.name_occupied'
    // A refused own address, or even the generated ones — let the user pick one.
    return ctx.scene.enter('newPackName', { error: key })
  }

  await ctx.replyWithHTML(humanizeTelegramError(ctx, error), replyTo(ctx))
  if (customName) return ctx.scene.enter('newPackName')
  return abandon(ctx, newPack)
}

// Placeholder uploads hit the bot-wide upload flood (bursts of 429 with a
// retry_after of tens of seconds), so they wait it out instead of failing the
// whole pack. A copy waits like the rest of the copy; a plain /new has a user
// staring at the chat, so it gets a bounded wait (3 tries, up to 60 s each —
// about 3 minutes worst case) before giving up with the usual upload error.
const PLACEHOLDER_WAIT = {
  copy: { maxRetries: 5 },
  plain: { maxWait: 60, maxRetries: 3 }
}

const uploadPlaceholder = async (ctx, packType, copy) => {
  const wait = await startWaitMessage(ctx)
  const options = { ...(copy ? PLACEHOLDER_WAIT.copy : PLACEHOLDER_WAIT.plain), onWait: wait.onWait }
  try {
    return await runInCopyScope(() => ctx.telegram.callApi('uploadStickerFile', {
      user_id: ctx.from.id,
      sticker_format: 'video',
      sticker: { source: placeholder[packType] || placeholder.regular, filename: 'placeholder.webm' }
    }), options)
  } catch (error) {
    log.error('placeholder upload failed:', error.description || error.message)
    return null
  } finally {
    await wait.done()
  }
}

// Charging for a copy into another pack type: atomic, and only when the
// balance covers it (the session balance can be stale — two copies started
// together used to take it below zero). Refundable until the copy produced
// something.
const chargeCopy = async (ctx) => {
  const userId = ctx.session.userInfo._id
  const charged = await ctx.db.User.findOneAndUpdate(
    { _id: userId, balance: { $gte: 1 } },
    { $inc: { balance: -1 } },
    { returnDocument: 'after', projection: { balance: 1 } }
  )
  if (!charged) return null

  syncBalance(ctx.session.userInfo, charged.balance)
  let refunded = false
  return {
    refund: async () => {
      if (refunded) return
      refunded = true
      const refundedUser = await ctx.db.User.findOneAndUpdate(
        { _id: userId },
        { $inc: { balance: 1 } },
        { returnDocument: 'after', projection: { balance: 1 } }
      ).catch((error) => log.error('failed to refund copy credit:', error))
      syncBalance(ctx.session.userInfo, refundedUser?.balance)
    }
  }
}

const NO_CHARGE = { refund: async () => {} }

// Copy the rest of the source one sticker at a time, then report.
const copyRemaining = async (ctx, { copyPack, userStickerSet, seeded, seedAttempted, hasPlaceholder, charged }) => {
  const remaining = copyPack.stickers.slice(seedAttempted)
  const links = {
    originalTitle: escapeHTML(stripBotSuffix(copyPack.title)),
    originalLink: packLink(copyPack),
    title: escapeHTML(stripBotSuffix(userStickerSet.title)),
    link: packLink(userStickerSet)
  }

  let success = seeded
  let failed = seedAttempted - seeded
  let pending = 0

  if (remaining.length > 0) {
    const progressText = () => ctx.i18n.t('scenes.copy.progress', {
      ...links,
      current: success + pending,
      total: copyPack.stickers.length
    })
    const message = await ctx.replyWithHTML(progressText())

    // While Telegram makes us wait out a rate limit, say so on the progress
    // message so the copy doesn't look frozen — and that it goes on by itself.
    const onWait = (seconds) => ctx.telegram.editMessageText(
      message.chat.id, message.message_id, null,
      ctx.i18n.t('sticker.add.rate_limit_wait', { seconds })
    ).catch(() => {})

    for (const [index, sticker] of remaining.entries()) {
      const result = await runInCopyScope(() => addSticker(ctx, sticker, userStickerSet, false), { onWait })

      if (result?.error) failed++
      else if (result?.wait) pending++
      else success++

      if ((index + 1) % 10 === 0) {
        await ctx.telegram.editMessageText(message.chat.id, message.message_id, null, progressText(), { parse_mode: 'HTML' })
          .catch(() => {})
      }

      await delay(COPY_PACE_MS)
    }

    await ctx.telegram.deleteMessage(message.chat.id, message.message_id).catch(() => {})
  }

  if (hasPlaceholder) {
    if (success === 0 && pending === 0) {
      // Nothing was copied — the set holds only the placeholder. Delete it and
      // give the conversion credit back.
      await ctx.telegram.callApi('deleteStickerSet', { name: userStickerSet.name })
        .catch((error) => log.error('failed to delete empty sticker set:', error))
      await ctx.db.StickerSet.deleteOne({ _id: userStickerSet._id }).catch(() => {})
      await charged.refund()
      return ctx.replyWithHTML(ctx.i18n.t('scenes.copy.error.all_failed', links), { disable_web_page_preview: true })
    }

    // The placeholder is normally removed by the first copied sticker; retry
    // in case that removal didn't stick.
    if (userStickerSet.placeholderFileUniqueId) {
      const set = await ctx.telegram.getStickerSet(userStickerSet.name).catch(() => null)
      await removePlaceholderIfPending(ctx.telegram, userStickerSet, set)
    }
  }

  // A copy that fit entirely in the seed batch was already announced.
  if (remaining.length === 0 && failed === 0) return

  let key = 'scenes.copy.done'
  if (failed > 0 && pending > 0) key = 'scenes.copy.done_partial_pending'
  else if (failed > 0) key = 'scenes.copy.done_partial'
  else if (pending > 0) key = 'scenes.copy.done_pending'

  // A minute or two after the start: the pack's buttons, not a bare line.
  return ctx.replyWithHTML(ctx.i18n.t(key, { ...links, success, failed, pending }), {
    disable_web_page_preview: true,
    reply_markup: packButtons(ctx, userStickerSet)
  })
}

// Same-type copy: the first ≤50 source stickers for one ordered
// createNewStickerSet. Stickers go in by file_id where possible; the rest are
// uploaded one by one with pacing, and one that fails is skipped (re-adding it
// later would break the order). `reupload` redoes the file_id entries as
// uploads when Telegram refuses them, keeping the order. A sticker that was
// taken down is left out and counts as one that failed.
const uploadSeed = async (ctx, copyPack, packType) => {
  const batch = copyPack.stickers.slice(0, SEED_BATCH)
  const refused = await takenDown(batch.map((sticker) => sticker.file_id))
  const plan = buildSeedPlan(batch.filter((sticker) => !refused.has(sticker.file_id)), packType)

  const upload = async (items) => {
    const wait = await startWaitMessage(ctx)
    const stickers = []
    for (const [index, { source, entry }] of items.entries()) {
      const result = entry || await uploadSourceSticker(ctx, source, wait.onWait)
      if (result) stickers.push(result)
      if ((index + 1) % 10 === 0) await wait.progress(`⏳ ${index + 1}/${copyPack.stickers.length}`)
      if (!entry) await delay(COPY_PACE_MS)
    }
    await wait.done()
    return stickers
  }

  const stickers = await upload(plan)
  const reupload = plan.some((item) => item.entry)
    ? () => upload(plan.map(({ source }) => ({ source, entry: null })))
    : null
  return { stickers, attempted: batch.length, reupload }
}

// "The title was cut to N characters", when it was.
const cutNote = (ctx, newPack) => newPack.cut
  ? ctx.i18n.t('scenes.rename.cut', { max: ctx.config.charTitleMax })
  : ''

// "✅ Pack «X» is ready" — not the whole pack menu: one button opens the pack,
// one opens its menu (pack_menu:<id>, edited in place). Not sent when files
// are already waiting: the reply to the first of them says "Added to «X»"
// with these buttons instead (handlers/sticker.js addSingle).
// copy: 'done' when every sticker is already in (up to 50 go in at once), or
// 'created' while the rest are copied and a second message is to come.
const createdCard = (ctx, stickerSet, { copy, note }) => {
  const key = copy ? `scenes.copy.${copy}` : 'scenes.new_pack.ok'
  let text = ctx.i18n.t(key, {
    title: escapeHTML(stripBotSuffix(stickerSet.title)),
    link: packLink(stickerSet)
  }).trimEnd()
  if (note) text += '\n' + note

  return [text, { disable_web_page_preview: true, reply_markup: packButtons(ctx, stickerSet) }]
}

const newPackConfirm = new Scene('newPackConfirm')

newPackConfirm.enter(async (ctx) => {
  if (!ctx.session.scene?.newPack) return ctx.scene.leave()
  // Taken before any await: another update from the same user can clear
  // session.scene while this one waits.
  const { copyPack, newPack } = ctx.session.scene
  const count = (step) => countStep({ copyPack, newPack }, step)
  // The last question (title or address) is answered: its buttons go.
  await settleQuestion(ctx)
  if (!ctx.session.userInfo) ctx.session.userInfo = await ctx.db.User.getData(ctx.from)

  const inline = !!newPack.inline
  const packType = newPack.packType || 'regular'
  const { fillColor } = newPack

  const isCurrent = () => wizardOf(ctx) === newPack && !inAnotherMode(ctx)

  const nameSuffix = `_by_${ctx.options.username}`
  const title = inline ? newPack.title : `${newPack.title} :: @${ctx.options.username}`

  if (inline) {
    // The inline pack name is fixed (inline_<userId>) and StickerSet.newSet
    // replaces a set of the same name — a second inline pack would wipe the
    // first. Select the existing one instead and say why.
    const existingInline = await ctx.db.StickerSet.findOne({
      owner: ctx.session.userInfo.id,
      inline: true,
      deleted: { $ne: true }
    })

    if (existingInline) {
      ctx.session.userInfo.stickerSet = existingInline
      ctx.session.userInfo.inlineStickerSet = existingInline
      ctx.session.userInfo.inlineType = 'packs'

      await ctx.replyWithHTML(ctx.i18n.t('scenes.new_pack.error.inline_exists', {
        title: escapeHTML(stripBotSuffix(existingInline.title))
      }), { reply_markup: packButtons(ctx, existingInline) })

      ctx.session.scene = {}
      return ctx.scene.leave()
    }
  }

  const customName = !!newPack.name
  let names
  if (inline) {
    names = [`inline_${ctx.from.id}`]
  } else if (customName) {
    const name = fitName(normalizeName(newPack.name), nameSuffix)
    if (!name) return ctx.scene.enter('newPackName', { error: 'scenes.new_pack.error.telegram.name_invalid' })
    names = [name + nameSuffix]
  } else {
    names = autoNameCandidates(newPack.title, nameSuffix)
  }

  let charged = NO_CHARGE
  if (copyPack && copyPack.sticker_type !== packType) {
    charged = await chargeCopy(ctx)
    if (!charged) {
      count('failed')
      // A rare race (credits spent meanwhile): the way to buy them, as a button.
      await ctx.replyWithHTML(ctx.i18n.t('scenes.boost.error.not_enough_credits'), {
        reply_markup: Markup.inlineKeyboard([buyCreditsButton(ctx)])
      })
      return abandon(ctx, newPack)
    }
  }

  let created = { name: names[0] }
  let seeded = 0
  let seedAttempted = 0
  let hasPlaceholder = false
  let placeholderFileUniqueId = null

  if (!inline) {
    // Uploading can take a minute (a copy's seed batch). The scene is left
    // now so the bot keeps working meanwhile; session.scene stays for the
    // isCurrent() checks and for going back to the name step.
    await ctx.scene.leave()

    let stickers
    let reupload = null

    if (copyPack && copyPack.sticker_type === packType) {
      const seed = await uploadSeed(ctx, copyPack, packType)
      reupload = seed.reupload
      stickers = seed.stickers
      seeded = seed.stickers.length
      seedAttempted = seed.attempted

      if (stickers.length === 0) {
        count('failed')
        await ctx.replyWithHTML(ctx.i18n.t('scenes.new_pack.error.telegram.upload_failed'), replyTo(ctx))
        return abandon(ctx, newPack)
      }
    } else {
      // A new empty pack, or a copy into another type (each sticker is
      // converted one by one later): Telegram won't create an empty set, so it
      // starts with a placeholder that the first real sticker replaces.
      const uploaded = await uploadPlaceholder(ctx, packType, !!copyPack)
      if (!uploaded) {
        count('failed')
        await charged.refund()
        await ctx.replyWithHTML(ctx.i18n.t('scenes.new_pack.error.telegram.upload_failed'), replyTo(ctx))
        return abandon(ctx, newPack)
      }
      stickers = [{ sticker: uploaded.file_id, format: 'video', emoji_list: ['🌟'] }]
      hasPlaceholder = true
    }

    created = await createSet(ctx, { names, title, packType, fillColor, stickers, copy: !!copyPack, reupload })

    if (created.error) {
      // A refused address is counted where it is asked again (newPackName).
      if (!NAME_REJECTED.test(created.error.description || '')) count('failed')
      await charged.refund()
      if (!isCurrent()) return abandon(ctx, newPack)
      return handleCreateError(ctx, created.error, { customName, newPack })
    }

    // A re-uploaded seed can be shorter than the one first built.
    if (reupload) seeded = created.stickers.length

    if (hasPlaceholder) placeholderFileUniqueId = await resolvePlaceholderUniqueId(ctx, created.name)
  }

  metrics.track(copyPack ? 'copy_created' : 'pack_created')
  count('created')

  const userStickerSet = await ctx.db.StickerSet.newSet({
    owner: ctx.session.userInfo.id,
    ownerTelegramId: ctx.from.id,
    name: created.name,
    title,
    inline,
    packType,
    boost: !!copyPack,
    emojiSuffix: '🌟',
    create: true,
    placeholderFileUniqueId
  })

  // The cached pack count is reset so /packs recounts it (see handlers/pack-hide.js).
  const countType = inline ? 'inline' : packType
  await ctx.db.User.updateOne(
    { _id: ctx.session.userInfo._id },
    { $set: { stickerSet: userStickerSet._id, [`packsCount.${countType}`]: 0 } }
  )
  if (ctx.session.userInfo.packsCount) ctx.session.userInfo.packsCount[countType] = 0
  ctx.session.userInfo.stickerSet = userStickerSet
  if (inline) {
    ctx.session.userInfo.inlineStickerSet = userStickerSet
    ctx.session.userInfo.inlineType = 'packs'
  }

  // Files already waiting for this pack: their "Added to «X»" is the one
  // reply — "pack is ready" right before it was a second success in a row.
  // An inline pack always gets the card.
  const note = cutNote(ctx, newPack)
  const held = !copyPack && !inline && hasPending(ctx)
  if (!held) {
    const copied = seeded === seedAttempted && seedAttempted === copyPack?.stickers.length
    const copy = copyPack && (copied ? 'done' : 'created')
    await ctx.replyWithHTML(...createdCard(ctx, userStickerSet, { copy, note }))
  }

  // The wizard is done — unless the user already moved on to something else.
  await abandon(ctx, newPack)

  if (!copyPack) return flushPendingStickers(ctx, userStickerSet, held ? { created: { note } } : {})

  return copyRemaining(ctx, { copyPack, userStickerSet, seeded, seedAttempted, hasPlaceholder, charged })
})

module.exports = [
  newPack,
  newPackTitle,
  newPackName,
  newPackConfirm,
  newPackCopyPay
]
