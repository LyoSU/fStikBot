const fs = require('fs')
const packLink = require('../utils/pack-link')
const { catalogRemovedScreen, CATALOG_MIN_STICKERS } = require('../handlers/pack-menu')
const path = require('path')
const Scene = require('telegraf/scenes/base')
const Markup = require('telegraf/markup')
const I18n = require('telegraf-i18n')
const mongoose = require('mongoose')
const { db } = require('../database')
const { escapeHTML, escapeRegex, telegramApi, deriveStickerFlags } = require('../utils')
const telegram = require('../utils/telegram')
const decodeStickerSetId = require('../utils/decode-sticker-set-id')
const { normalizeTags } = require('../utils/tag-normalize')
const stripBotSuffix = require('../utils/strip-bot-suffix')
const { ask, settleQuestion, staleToast } = require('../utils/wizard-question')

const i18n = new I18n({
  directory: path.resolve(__dirname, '../locales'),
  defaultLanguage: 'ru',
  defaultLanguageOnMissing: true
})

// __dirname-relative: a bare './locales/' threw at require time whenever the
// process was started from another working directory.
const localesFile = fs.readdirSync(path.resolve(__dirname, '../locales'))

// Locales with a translated language name, in file order: the languages a
// pack can be marked with.
const catalogLanguages = () => localesFile
  .map((fileName) => fileName.split('.')[0])
  .filter((name) => name === 'ru' || i18n.t('ru', 'language_name') !== i18n.t(name, 'language_name'))

// Every prompt of the flow carries an inline Cancel (handled by the stage in
// scenes/index.js): with no reply keyboard there is nothing left to take
// away when the flow ends on an inline screen.
const cancelRow = (ctx) => [Markup.callbackButton(ctx.i18n.t('scenes.btn.cancel'), 'scene:cancel')]

// Every prompt is asked with ask() (utils/wizard-question.js): the question
// asked last is remembered, so an older prompt's Cancel or "Keep as is" is
// stale (scenes/index.js staleCancel) instead of cancelling the current step.
// A tap on a message that isn't the current question gets a toast and that
// message loses its buttons. true: the tap was stale and is answered.
const staleTap = async (ctx) => {
  const asked = ctx.session.scene?.askId
  const tapped = ctx.callbackQuery?.message?.message_id
  if (!asked || !tapped || asked === tapped) return false
  await staleToast(ctx)
  await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {})
  return true
}

const catalogLink = (ctx, stickerSet) => `https://t.me/${ctx.options.username}/catalog?startapp=set=${stickerSet.name}`

// What the flow edits. Editing a published pack starts from what it already
// has; a new one starts with the person's own language picked.
const initPublish = (ctx, stickerSet) => {
  const languages = [...(stickerSet.about?.languages || [])]
  if (!stickerSet.public && languages.length === 0) {
    const own = ctx.i18n.locale()
    if (catalogLanguages().includes(own)) languages.push(own)
  }
  // Another update from the same user may have cleared it during the awaits before.
  if (!ctx.session.scene) ctx.session.scene = {}
  ctx.session.scene.publish = {
    stickerSet,
    editing: !!stickerSet.public,
    description: stickerSet.about?.description || '',
    tags: stickerSet.about?.tags || [],
    languages
  }
}

const createStickerSet = async (packName, userInfo) => {
  let stickerSet = await db.StickerSet.findOne({
    name: packName
  })

  if (!stickerSet) {
    const stickerSetInfo = await telegram.getStickerSet(packName).catch(() => null)

    if (!stickerSetInfo) {
      return null
    }

    // Bot API 7.2 removed top-level is_animated / is_video; read per-sticker.
    const flags = deriveStickerFlags(stickerSetInfo.stickers)

    stickerSet = new db.StickerSet({
      _id: new mongoose.Types.ObjectId(),
      owner: userInfo,
      name: stickerSetInfo.name,
      title: stickerSetInfo.title,
      animated: flags.animated,
      video: flags.video,
      create: false,
      thirdParty: true
    })
  }

  if (userInfo.moderator === true) {
    stickerSet.about.verified = true
  }

  await stickerSet.save()

  return stickerSet
}

const catalogPublishNew = new Scene('catalogPublishNew')

const publishNewPrompt = (ctx) => ({
  text: ctx.i18n.t('scenes.catalog.publish.publish_new'),
  extra: { reply_markup: Markup.inlineKeyboard([cancelRow(ctx)]) }
})
catalogPublishNew.prompt = publishNewPrompt

catalogPublishNew.enter(async (ctx) => {
  const { text, extra } = publishNewPrompt(ctx)
  await ask(ctx, text, extra)
})

catalogPublishNew.on(['sticker', 'text'], async (ctx) => {
  if (!ctx.session.scene) ctx.session.scene = {}
  ctx.session.scene.publish = {}

  let packName

  if (ctx.message.sticker) {
    packName = ctx.message.sticker.set_name
  } else if (ctx.message.entities && ctx.message.entities.find(e => e.type === 'custom_emoji')) {
    const customEmoji = ctx.message.entities.find(e => e.type === 'custom_emoji')

    const emojiStickers = await ctx.telegram.callApi('getCustomEmojiStickers', {
      custom_emoji_ids: [customEmoji.custom_emoji_id]
    })

    if (emojiStickers?.[0]?.set_name) {
      packName = emojiStickers[0].set_name
    } else {
      return ctx.scene.reenter()
    }
  } else {
    // addemoji/ links point at a custom-emoji set and are just as publishable —
    // silently rejecting them looked like the bot ignored the message.
    const messageTextMatch = ctx.message.text.match(/(addstickers|addemoji)\/([^\s/?#]+)/)

    if (!messageTextMatch || !messageTextMatch[2]) {
      await ctx.replyWithHTML(ctx.i18n.t('callback.pack.answerCbQuer.not_found'))
      return ctx.scene.reenter()
    }

    packName = messageTextMatch[2]
  }

  if (!packName) {
    await ctx.replyWithHTML(ctx.i18n.t('callback.pack.answerCbQuer.not_found'))
    return ctx.scene.reenter()
  }

  // MTProto is optional (pack-about guards it the same way). Without a client
  // there's no way to read the set owner, so say so instead of re-prompting.
  const mtproto = await telegramApi.getClient()
  if (!mtproto) {
    await ctx.replyWithHTML(ctx.i18n.t('error.unknown'))
    return ctx.scene.leave()
  }

  const getStickerSetInfo = await mtproto.invoke(new telegramApi.Api.messages.GetStickerSet({
    stickerset: new telegramApi.Api.InputStickerSetShortName({
      shortName: packName
    }),
    hash: 0
  })).catch(() => null)

  if (!getStickerSetInfo) {
    await ctx.replyWithHTML(ctx.i18n.t('callback.pack.answerCbQuer.not_found'))
    return ctx.scene.reenter()
  }

  const packOwner = decodeStickerSetId(getStickerSetInfo.set.id.value).ownerId

  if (
    ctx.session.userInfo.moderator !== true &&
    packOwner !== ctx.from.id
  ) {
    ctx.session.scene.publish.packName = packName
    return ctx.scene.enter('catalogPublishOwnerProof')
  }

  ctx.session.scene.publish.stickerSet = await createStickerSet(packName, ctx.session.userInfo)

  if (!ctx.session.scene.publish.stickerSet) {
    await ctx.replyWithHTML(ctx.i18n.t('callback.pack.answerCbQuer.not_found'))
    return ctx.scene.reenter()
  }

  if (ctx.session.userInfo.moderator === true) {
    initPublish(ctx, ctx.session.scene.publish.stickerSet)
    return ctx.scene.enter('catalogEnterDescription')
  } else {
    return ctx.scene.enter('catalogPublish')
  }
})

const catalogPublishOwnerProof = new Scene('catalogPublishOwnerProof')

// The proof comes from @Stickers: a button opens it, so the person doesn't
// have to find the bot. A refused proof says why, with the same buttons.
const ownerProofKeyboard = (ctx) => Markup.inlineKeyboard([
  [Markup.urlButton(ctx.i18n.t('scenes.catalog.publish.btn_stickers_bot'), 'https://t.me/Stickers')],
  cancelRow(ctx)
])
const askOwnerProof = (ctx, key = 'owner_proof', vars) =>
  ask(ctx, ctx.i18n.t(`scenes.catalog.publish.${key}`, vars), { reply_markup: ownerProofKeyboard(ctx) })

catalogPublishOwnerProof.prompt = (ctx) => ({
  text: ctx.i18n.t('scenes.catalog.publish.owner_proof'),
  extra: { reply_markup: ownerProofKeyboard(ctx) }
})

catalogPublishOwnerProof.enter((ctx) => askOwnerProof(ctx))

// The owner gets the proof from @Stickers' /packstats right now. A forward of
// a forward keeps the original date, so an old proof someone once forwarded
// publicly is refused instead of proving ownership for anyone.
const OWNER_PROOF_MAX_AGE_S = 15 * 60

catalogPublishOwnerProof.on('text', async (ctx) => {
  if (!ctx.session.scene?.publish) return ctx.scene.leave()
  const proofAge = Date.now() / 1000 - (ctx.message.forward_date || 0)
  const { packName } = ctx.session.scene.publish
  if (ctx.message.forward_from?.id === 429000 && proofAge < OWNER_PROOF_MAX_AGE_S) {
    const otherPack = () => askOwnerProof(ctx, 'owner_proof_other_pack', { name: escapeHTML(packName) })
    if (!ctx.message.entities) return otherPack()

    // Anchored on the end of the URL: an unanchored substring match let a
    // forward for "MyCats" prove ownership of "Cats".
    const proofUrl = ctx.message.entities[0] && ctx.message.entities[0].url

    if (
      !proofUrl ||
      !new RegExp('(addstickers|addemoji)/' + escapeRegex(packName) + '$').test(proofUrl)
    ) {
      return otherPack()
    }

    const stickerSet = await createStickerSet(packName, ctx.session.userInfo)
    if (!ctx.session.scene?.publish) return
    ctx.session.scene.publish.stickerSet = stickerSet

    if (!stickerSet) {
      return ask(ctx, ctx.i18n.t('callback.pack.answerCbQuer.not_found'), { reply_markup: Markup.inlineKeyboard([cancelRow(ctx)]) })
    }

    // The proof was the last question: its buttons go.
    await settleQuestion(ctx)
    return ctx.scene.enter('catalogPublish')
  }
  // Not from @Stickers, or forwarded too long ago (see above).
  return askOwnerProof(ctx, 'owner_proof_not_forward')
})

const catalogPublish = new Scene('catalogPublish')

catalogPublish.enter(async (ctx) => {
  // Every return below that doesn't toast leaves the callback to this.
  const answer = (text) => ctx.callbackQuery ? ctx.answerCbQuery(text).catch(() => {}) : null

  if (ctx.session.userInfo.publicBan === true) {
    await answer()
    await ctx.replyWithHTML(ctx.i18n.t('scenes.catalog.publish.banned'))
    return ctx.scene.leave()
  }

  if (!ctx.session.scene) ctx.session.scene = {}

  let stickerSetId
  // Only the callback path carries a user-controlled id. The in-session path
  // got here through catalogPublishNew / catalogPublishOwnerProof, which
  // already proved ownership against Telegram itself.
  let fromCallbackData = false

  if (ctx.match && ctx.match[1]) {
    stickerSetId = ctx.match[1]
    fromCallbackData = true
  } else if (ctx.session.scene?.publish?.stickerSet) {
    stickerSetId = ctx.session.scene.publish.stickerSet._id
  } else {
    await answer()
    return ctx.scene.leave()
  }

  // A forged catalog:publish:<foreign id> used to publish somebody else's pack:
  // there was no existence check and no owner check at all. findById throws
  // CastError on a malformed id — treat that as "not found".
  const stickerSet = await ctx.db.StickerSet.findById(stickerSetId).catch(() => null)

  // A deleted pack's old menu still carries the button.
  if (!stickerSet || stickerSet.deleted) {
    await answer()
    await ctx.replyWithHTML(ctx.i18n.t('callback.pack.answerCbQuer.not_found'))
    return ctx.scene.leave()
  }

  if (
    fromCallbackData &&
    stickerSet.owner.toString() !== ctx.session.userInfo.id.toString()
  ) {
    await answer()
    await ctx.replyWithHTML(ctx.i18n.t('callback.pack.answerCbQuer.not_owner'))
    return ctx.scene.leave()
  }

  // The pack menu's catalog button is always there: a pack too small for the
  // catalog says how many stickers it needs instead of hiding the button.
  if (fromCallbackData && !stickerSet.public) {
    const count = await ctx.db.Sticker.countDocuments({ stickerSet: stickerSet._id, deleted: false })
    if (count < CATALOG_MIN_STICKERS) {
      await answer(ctx.i18n.t('callback.pack.answerCbQuer.catalog_min', { min: CATALOG_MIN_STICKERS, count }))
      return ctx.scene.leave()
    }
  }

  await answer()
  initPublish(ctx, stickerSet)

  // A published pack opens on the review, where description and languages are
  // a tap away; a new one goes straight to the description (rules included).
  if (ctx.session.scene.publish.editing) return ctx.scene.enter('catalogPublishConfirm')
  return ctx.scene.enter('catalogEnterDescription')
})

const catalogEnterDescription = new Scene('catalogEnterDescription')

// A new pack gets three lines on what to write; a pack that already has a
// description ("Description" on the review) gets it back with "Keep as is",
// which returns to the review. Editing a published pack starts on the review.
const descriptionPrompt = (ctx) => {
  const publish = ctx.session.scene?.publish
  if (!publish?.stickerSet) return null
  const params = {
    link: packLink(publish.stickerSet),
    title: escapeHTML(stripBotSuffix(publish.stickerSet.title))
  }
  const text = publish.description
    ? ctx.i18n.t('scenes.catalog.publish.edit_description', { ...params, description: escapeHTML(publish.description) })
    : ctx.i18n.t('scenes.catalog.publish.intro', params)

  return {
    text,
    extra: {
      disable_web_page_preview: true,
      reply_markup: Markup.inlineKeyboard([
        ...(publish.description ? [[Markup.callbackButton(ctx.i18n.t('scenes.catalog.publish.keep_description'), 'catalog:keep_description')]] : []),
        cancelRow(ctx)
      ])
    }
  }
}
catalogEnterDescription.prompt = descriptionPrompt

catalogEnterDescription.enter(async (ctx) => {
  const prompt = descriptionPrompt(ctx)
  if (!prompt) return ctx.scene.leave()

  // Coming from the review's "Description": the review loses its buttons as
  // the question asked before this one (ask).
  if (ctx.callbackQuery) await ctx.answerCbQuery().catch(() => {})

  await ask(ctx, prompt.text, prompt.extra)
})

catalogEnterDescription.action('catalog:keep_description', async (ctx) => {
  if (await staleTap(ctx)) return
  if (!ctx.session.scene?.publish?.description) return ctx.scene.reenter()
  return ctx.scene.enter('catalogPublishConfirm')
})

catalogEnterDescription.on('text', async (ctx) => {
  if (!ctx.session.scene?.publish) return ctx.scene.leave()
  const { entities, text } = ctx.message

  ctx.session.scene.publish.description = text.slice(0, 512)
  ctx.session.scene.publish.tags = []

  if (entities?.length > 0) {
    const hashtags = []
    let currentHashtag = ''
    let currentEntity = null

    // find hashtags in text via entities
    for (let offset = 0; offset < text.length; offset++) {
      const entity = entities.find(entity => entity.offset === offset)

      if (entity?.type === 'hashtag') {
        currentEntity = entity
      }

      if (currentEntity) {
        if (text[offset] !== '#') {
          currentHashtag += text[offset]
        }

        if (currentEntity.length === currentHashtag.length + 1) {
          hashtags.push(currentHashtag)
          currentHashtag = ''
          currentEntity = null
        }
      }
    }

    // One per spelling ("#Cat", "#cat"), at most 20, in the author's order.
    ctx.session.scene.publish.tags = normalizeTags(hashtags).tags
  }

  return ctx.scene.enter('catalogPublishConfirm')
})

const catalogSelectLanguage = new Scene('catalogSelectLanguage')

// Opened from the review's "Languages"; edits that message in place and goes
// back to it on "Done". "Any language" is a toggle like the languages: it
// clears the picks and stays, so the ✓ moves where the person can see it.
catalogSelectLanguage.enter(async (ctx) => {
  const publish = ctx.session.scene?.publish
  if (!publish) return ctx.scene.leave()
  if (!publish.languages) publish.languages = []
  if (ctx.callbackQuery) await ctx.answerCbQuery().catch(() => {})

  const mark = (on, name) => (on ? `✓ ${name}` : name)
  const languageButtons = catalogLanguages().map((key) =>
    Markup.callbackButton(mark(publish.languages.includes(key), i18n.t(key, 'language_name')), `catalog:set_language:${key}`))

  const keyboard = [[
    Markup.callbackButton(mark(publish.languages.length === 0, ctx.i18n.t('scenes.catalog.publish.button_all_languages')), 'catalog:set_language:all'),
    { ...Markup.callbackButton(ctx.i18n.t('scenes.catalog.publish.btn_done'), 'catalog:set_language:confirm'), style: 'primary' }
  ]]
  for (let i = 0; i < languageButtons.length; i += 2) keyboard.push(languageButtons.slice(i, i + 2))

  const text = ctx.i18n.t('scenes.catalog.publish.select_language')
  const extra = { parse_mode: 'HTML', reply_markup: Markup.inlineKeyboard(keyboard) }

  if (ctx.callbackQuery) {
    await ctx.editMessageText(text, extra).catch(() => {})
  } else {
    await ctx.replyWithHTML(text, extra)
  }
})

catalogSelectLanguage.action(/^catalog:set_language:(.*)$/, async (ctx) => {
  if (await staleTap(ctx)) return
  if (!ctx.session.scene?.publish) return ctx.scene.leave()
  if (ctx.match[1] === 'all') {
    if (ctx.session.scene.publish.languages.length === 0) return ctx.answerCbQuery().catch(() => {})
    ctx.session.scene.publish.languages = []
    return ctx.scene.reenter()
  }

  if (ctx.match[1] === 'confirm') {
    return ctx.scene.enter('catalogPublishConfirm')
  }

  const language = ctx.match[1]

  if (ctx.session.scene.publish.languages.indexOf(language) === -1) {
    ctx.session.scene.publish.languages.push(language)
  } else {
    ctx.session.scene.publish.languages.splice(ctx.session.scene.publish.languages.indexOf(language), 1)
  }

  return ctx.scene.reenter()
})

const catalogPublishConfirm = new Scene('catalogPublishConfirm')

// The one review screen: the pack as the catalog will show it, then publish.
catalogPublishConfirm.enter(async (ctx) => {
  if (!ctx.session.scene?.publish) return ctx.scene.leave()
  const publish = ctx.session.scene.publish
  if (ctx.callbackQuery) await ctx.answerCbQuery().catch(() => {})

  const languages = (publish.languages || []).map((language) => i18n.t(language, 'language_name'))
  if (languages.length === 0) {
    languages.push(ctx.i18n.t('scenes.catalog.publish.button_all_languages'))
  }

  // A published pack's old tags come back as they were stored: shown as
  // they will be saved.
  publish.tags = normalizeTags(publish.tags).tags
  // Hashtags typed in the description are shown there already.
  const inText = String(publish.description || '').toLowerCase()
  const tags = publish.tags
    .filter((tag) => !inText.includes(`#${String(tag).toLowerCase()}`))
    .map((tag) => `#${escapeHTML(tag)}`).join(' ')

  const card = [
    `<b><a href="${packLink(publish.stickerSet)}">${escapeHTML(stripBotSuffix(publish.stickerSet.title))}</a></b>`,
    escapeHTML(publish.description),
    tags,
    `🌐 ${languages.join(', ')}`
  ].filter(Boolean)
  const text = `${ctx.i18n.t('scenes.catalog.publish.review')}\n\n${card.join('\n')}`

  const extra = {
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: Markup.inlineKeyboard([
      [{
        ...Markup.callbackButton(ctx.i18n.t(publish.editing ? 'scenes.catalog.publish.btn_save' : 'scenes.catalog.publish.btn_publish'), 'catalog:confirm'),
        style: 'primary'
      }],
      [
        Markup.callbackButton(ctx.i18n.t('scenes.catalog.publish.btn_languages'), 'catalog:languages'),
        Markup.callbackButton(ctx.i18n.t('scenes.catalog.publish.btn_description'), 'catalog:description')
      ],
      cancelRow(ctx)
    ])
  }

  // Tapped from a question (the description's "Keep as is", the picker's
  // "Done", the pack menu): the review takes its place and becomes the
  // current question.
  if (ctx.callbackQuery) {
    const tapped = ctx.callbackQuery.message?.message_id
    if (tapped !== ctx.session.scene.askId) await settleQuestion(ctx)
    const edited = await ctx.editMessageText(text, extra).catch(() => null)
    if (edited) {
      ctx.session.scene.askId = tapped
      return
    }
  }
  await ask(ctx, text, extra)
})

// A "Keep as is" left on the description prompt: the review is already up.
catalogPublishConfirm.action('catalog:keep_description', async (ctx) => {
  if (await staleTap(ctx)) return
  return ctx.answerCbQuery().catch(() => {})
})
catalogPublishConfirm.action('catalog:languages', async (ctx) => {
  if (await staleTap(ctx)) return
  return ctx.scene.enter('catalogSelectLanguage')
})
catalogPublishConfirm.action('catalog:description', async (ctx) => {
  if (await staleTap(ctx)) return
  return ctx.scene.enter('catalogEnterDescription')
})

catalogPublishConfirm.action('catalog:confirm', async (ctx) => {
  if (await staleTap(ctx)) return
  const state = ctx.session.scene
  // A second tap while the first one is being saved.
  if (state?.publishing) return ctx.answerCbQuery().catch(() => {})
  if (!state?.publish) return ctx.scene.leave()
  const { publish } = state
  state.publishing = true
  await ctx.answerCbQuery().catch(() => {})

  const { tags, tagKeys } = normalizeTags(publish.tags)
  // What the page shows, before this publish: a change to it (or the page
  // first going up) dates the page (contentUpdatedAt, the sitemap's lastmod).
  const shown = (about = {}) => JSON.stringify([about.description || '', about.tags || [], about.languages || []])
  const shownBefore = shown(publish.stickerSet.about)
  const wasPublic = !!publish.stickerSet.public
  publish.stickerSet.about = Object.assign(publish.stickerSet.about, {
    description: publish.description,
    tags,
    tagKeys,
    languages: publish.languages
  })

  if (!publish.stickerSet.public) {
    publish.stickerSet.publishDate = new Date()
  }

  publish.stickerSet.public = true

  if (!wasPublic || shown(publish.stickerSet.about) !== shownBefore) {
    publish.stickerSet.contentUpdatedAt = new Date()
  }

  try {
    await publish.stickerSet.save()
  } finally {
    state.publishing = false
  }

  const text = publish.editing
    ? ctx.i18n.t('scenes.catalog.publish.saved')
    : ctx.i18n.t('scenes.catalog.publish.done', { title: escapeHTML(stripBotSuffix(publish.stickerSet.title)) })
  // Not a dead end: open or share the catalog page, or go back to the pack's
  // menu (only the owner's pack made here has one: not a pack made elsewhere,
  // nor a moderator's publish of someone else's pack).
  const stickerSet = publish.stickerSet
  const owner = String(stickerSet.owner) === String(ctx.session.userInfo.id)
  const keyboard = [[
    Markup.urlButton(ctx.i18n.t('callback.pack.btn.catalog_open'), catalogLink(ctx, stickerSet)),
    Markup.urlButton(ctx.i18n.t('callback.pack.btn.catalog_share'), `https://t.me/share/url?url=${encodeURIComponent(catalogLink(ctx, stickerSet))}`)
  ]]
  // With no menu, this is the one place to take the pack out of the catalog.
  if (owner) {
    keyboard.push([stickerSet.thirdParty
      ? Markup.callbackButton(ctx.i18n.t('callback.pack.btn.catalog_delete'), `catalog:unpublish:${stickerSet._id}`)
      : Markup.callbackButton(ctx.i18n.t('cmd.guide.btn.back'), `pack_menu:${stickerSet._id}`)])
  }
  const extra = { parse_mode: 'HTML', reply_markup: Markup.inlineKeyboard(keyboard) }

  // The review becomes the answer: nothing left for leaving to strip.
  state.askId = null
  state.publish = null
  await ctx.scene.leave()

  await ctx.editMessageText(text, extra).catch(() => ctx.replyWithHTML(text, extra))
})

const catalogUnpublish = new Scene('catalogUnpublish')

// The unpublish is done by the very callback that enters the scene, so it has
// to run from .enter — the .action below only ever fired on a *second* tap.
const unpublish = async (ctx) => {
  const stickerSetId = ctx.match && ctx.match[1]

  if (!stickerSetId) return ctx.scene.leave()

  const stickerSet = await ctx.db.StickerSet.findOne({
    _id: stickerSetId,
    owner: ctx.session.userInfo._id
  }).catch(() => null)

  if (!stickerSet) {
    await ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.not_found'))
    return ctx.scene.leave()
  }

  stickerSet.public = false

  await stickerSet.save()

  await ctx.answerCbQuery()
  await ctx.scene.leave()
  // In place of the submenu, saying it's done: "Back to catalog" undoes it in
  // one tap (handlers/pack-menu.js), since the description stays on the pack.
  const { text, extra } = catalogRemovedScreen(ctx, stickerSet)
  return ctx.editMessageText(text, extra).catch(() => ctx.replyWithHTML(text, extra))
}

catalogUnpublish.enter(unpublish)
catalogUnpublish.action(/^catalog:unpublish:(.*)$/, unpublish)

module.exports = [
  catalogPublishNew,
  catalogPublishOwnerProof,
  catalogPublish,
  catalogEnterDescription,
  catalogSelectLanguage,
  catalogPublishConfirm,
  catalogUnpublish
]
