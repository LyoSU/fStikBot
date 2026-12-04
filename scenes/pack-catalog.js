const fs = require('fs')
const packLink = require('../utils/pack-link')
const { editPackMenu } = require('../handlers/pack-menu')
const path = require('path')
const Scene = require('telegraf/scenes/base')
const Markup = require('telegraf/markup')
const I18n = require('telegraf-i18n')
const mongoose = require('mongoose')
const { db } = require('../database')
const { escapeHTML, escapeRegex, telegramApi, deriveStickerFlags } = require('../utils')
const telegram = require('../utils/telegram')
const decodeStickerSetId = require('../utils/decode-sticker-set-id')
const { normalizeTags, SUGGESTED_TAGS } = require('../utils/tag-normalize')
const stripBotSuffix = require('../utils/strip-bot-suffix')

const { match } = I18n
const i18n = new I18n({
  directory: path.resolve(__dirname, '../locales'),
  defaultLanguage: 'ru',
  defaultLanguageOnMissing: true
})

// __dirname-relative: a bare './locales/' threw at require time whenever the
// process was started from another working directory.
const localesFile = fs.readdirSync(path.resolve(__dirname, '../locales'))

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

catalogPublishNew.enter(async (ctx) => {
  await ctx.replyWithHTML(ctx.i18n.t('scenes.catalog.publish.publish_new'), {
    reply_markup: Markup.keyboard([
      [
        { text: ctx.i18n.t('scenes.btn.cancel') }
      ]
    ]).resize()
  })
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
      await ctx.replyWithHTML(ctx.i18n.t('callback.pack.error.copy'))
      return ctx.scene.reenter()
    }

    packName = messageTextMatch[2]
  }

  if (!packName) {
    await ctx.replyWithHTML(ctx.i18n.t('callback.pack.error.copy'))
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
    await ctx.replyWithHTML(ctx.i18n.t('callback.pack.error.copy'))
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
    await ctx.replyWithHTML(ctx.i18n.t('callback.pack.error.copy'))
    return ctx.scene.reenter()
  }

  if (ctx.session.userInfo.moderator === true) {
    return ctx.scene.enter('catalogEnterDescription')
  } else {
    return ctx.scene.enter('catalogPublish')
  }
})

const catalogPublishOwnerProof = new Scene('catalogPublishOwnerProof')

catalogPublishOwnerProof.enter(async (ctx) => {
  await ctx.replyWithHTML(ctx.i18n.t('scenes.catalog.publish.owner_proof'), {
    reply_markup: Markup.keyboard([
      [
        { text: ctx.i18n.t('scenes.btn.cancel') }
      ]
    ]).resize()
  })
})

// The owner gets the proof from @Stickers' /packstats right now. A forward of
// a forward keeps the original date, so an old proof someone once forwarded
// publicly is refused instead of proving ownership for anyone.
const OWNER_PROOF_MAX_AGE_S = 15 * 60

catalogPublishOwnerProof.on('text', async (ctx) => {
  if (!ctx.session.scene?.publish) return ctx.scene.leave()
  const proofAge = Date.now() / 1000 - (ctx.message.forward_date || 0)
  if (ctx.message.forward_from?.id === 429000 && proofAge < OWNER_PROOF_MAX_AGE_S) {
    if (!ctx.message.entities) {
      return ctx.scene.reenter()
    }

    // Anchored on the end of the URL: an unanchored substring match let a
    // forward for "MyCats" prove ownership of "Cats".
    const proofUrl = ctx.message.entities[0] && ctx.message.entities[0].url

    if (
      !proofUrl ||
      !new RegExp('(addstickers|addemoji)/' + escapeRegex(ctx.session.scene.publish.packName) + '$').test(proofUrl)
    ) {
      return ctx.scene.reenter()
    }

    ctx.session.scene.publish.stickerSet = await createStickerSet(ctx.session.scene.publish.packName, ctx.session.userInfo)

    if (!ctx.session.scene.publish.stickerSet) {
      return ctx.scene.reenter()
    }

    return ctx.scene.enter('catalogPublish')
  } else {
    return ctx.scene.reenter()
  }
})

const catalogPublish = new Scene('catalogPublish')

catalogPublish.enter(async (ctx) => {
  if (ctx.session.userInfo.publicBan === true) {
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
    return ctx.scene.leave()
  }

  // A forged catalog:publish:<foreign id> used to publish somebody else's pack:
  // there was no existence check and no owner check at all. findById throws
  // CastError on a malformed id — treat that as "not found".
  const stickerSet = await ctx.db.StickerSet.findById(stickerSetId).catch(() => null)

  if (!stickerSet) {
    await ctx.replyWithHTML(ctx.i18n.t('callback.pack.answerCbQuer.not_found'))
    return ctx.scene.leave()
  }

  if (
    fromCallbackData &&
    stickerSet.owner.toString() !== ctx.session.userInfo.id.toString()
  ) {
    await ctx.replyWithHTML(ctx.i18n.t('scenes.catalog.publish.publish_new_access_denied'))
    return ctx.scene.leave()
  }

  // Straight to the description (the rules come with it). Editing a published
  // pack starts from what it already has instead of a blank form.
  ctx.session.scene.publish = {
    stickerSet,
    description: stickerSet.about?.description || '',
    tags: stickerSet.about?.tags || [],
    languages: [...(stickerSet.about?.languages || [])],
    showRules: true
  }

  return ctx.scene.enter('catalogEnterDescription')
})

const catalogEnterDescription = new Scene('catalogEnterDescription')

catalogEnterDescription.enter(async (ctx) => {
  const publish = ctx.session.scene?.publish
  if (!publish?.stickerSet) return ctx.scene.leave()

  const parts = []
  if (publish.showRules) {
    parts.push(ctx.i18n.t('scenes.catalog.publish.enter', {
      link: packLink(publish.stickerSet),
      title: escapeHTML(stripBotSuffix(publish.stickerSet.title))
    }))
  }
  parts.push(ctx.i18n.t('scenes.catalog.publish.enter_description', { max: SUGGESTED_TAGS }))
  if (publish.description) {
    parts.push(ctx.i18n.t('scenes.catalog.publish.current_description', { description: escapeHTML(publish.description) }))
  }

  await ctx.replyWithHTML(parts.join('\n'), {
    disable_web_page_preview: true,
    reply_markup: Markup.keyboard([
      ...(publish.description ? [[{ text: ctx.i18n.t('scenes.catalog.publish.keep_description'), style: 'primary' }]] : []),
      [{ text: ctx.i18n.t('scenes.btn.cancel') }]
    ]).resize()
  })
})

catalogEnterDescription.hears(match('scenes.catalog.publish.keep_description'), (ctx) => {
  if (!ctx.session.scene?.publish?.description) return ctx.scene.reenter()
  return ctx.scene.enter('catalogSelectLanguage')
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

  return ctx.scene.enter('catalogSelectLanguage')
})

const catalogSelectLanguage = new Scene('catalogSelectLanguage')

catalogSelectLanguage.enter(async (ctx) => {
  if (!ctx.session.scene?.publish) return ctx.scene.leave()
  if (!ctx.session.scene.publish.languages) {
    ctx.session.scene.publish.languages = []
  }

  const locales = {}

  localesFile.forEach((fileName) => {
    const localName = fileName.split('.')[0]
    if (localName === 'ru' || i18n.t('ru', 'language_name') !== i18n.t(localName, 'language_name')) {
      locales[localName] = {
        flag: i18n.t(localName, 'language_name')
      }
    }
  })

  const button = []

  button.push(Markup.callbackButton(ctx.i18n.t('scenes.catalog.publish.button_all_languages'), 'catalog:set_language:all'))

  Object.keys(locales).forEach((key) => {
    let name = locales[key].flag

    if (ctx.session.scene.publish.languages.includes(key)) {
      name = `✅ ${name}`
    }

    button.push(Markup.callbackButton(name, `catalog:set_language:${key}`))
  })

  if (ctx.session.scene.publish.languages.length > 0) {
    button.push(Markup.callbackButton(ctx.i18n.t('scenes.catalog.publish.button_confirm_language'), 'catalog:set_language:confirm'))
  }

  const resultText = ctx.i18n.t('scenes.catalog.publish.select_language')

  if (ctx.callbackQuery) {
    await ctx.editMessageText(resultText, {
      parse_mode: 'HTML',
      reply_markup: Markup.inlineKeyboard(button, {
        columns: 1
      })
    })
  } else {
    await ctx.replyWithHTML(resultText, {
      reply_markup: Markup.inlineKeyboard(button, {
        columns: 1
      })
    })
  }
})

catalogSelectLanguage.action(/^catalog:set_language:(.*)$/, async (ctx) => {
  if (!ctx.session.scene?.publish) return ctx.scene.leave()
  if (ctx.match[1] === 'all') {
    ctx.session.scene.publish.languages = []
    return ctx.scene.enter('catalogPublishConfirm')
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

catalogPublishConfirm.enter(async (ctx) => {
  if (!ctx.session.scene?.publish) return ctx.scene.leave()
  const publish = ctx.session.scene.publish

  const languages = []

  publish.languages.forEach((language) => {
    languages.push(i18n.t(language, 'language_name'))
  })

  if (languages.length === 0) {
    languages.push(ctx.i18n.t('scenes.catalog.publish.button_all_languages'))
  }

  // A published pack's old tags come back as they were stored: shown as
  // they will be saved.
  publish.tags = normalizeTags(publish.tags).tags
  const tags = publish.tags.map((tag) => `#${escapeHTML(tag)}`)

  if (tags.length <= 0) {
    tags.push(ctx.i18n.t('scenes.catalog.publish.no_tags'))
  }

  const resultText = ctx.i18n.t('scenes.catalog.publish.confirm', {
    link: packLink(publish.stickerSet),
    title: escapeHTML(stripBotSuffix(publish.stickerSet.title)),
    description: escapeHTML(publish.description),
    tags: tags.join(' '),
    languages: languages.join(', ')
  })

  await ctx.replyWithHTML(resultText, {
    reply_markup: Markup.keyboard([
      [
        { text: ctx.i18n.t('scenes.catalog.publish.button_confirm'), style: 'success' }
      ],
      [
        { text: ctx.i18n.t('scenes.btn.cancel') }
      ]
    ]).resize()
  })
})

catalogPublishConfirm.hears(match('scenes.catalog.publish.button_confirm'), async (ctx) => {
  if (!ctx.session.scene?.publish) return ctx.scene.leave()
  const publish = ctx.session.scene.publish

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

  await publish.stickerSet.save()

  await ctx.replyWithHTML(ctx.i18n.t('scenes.catalog.publish.success'))

  ctx.session.scene.publish = null

  ctx.scene.leave()

  await ctx.replyWithHTML('👌', {
    reply_markup: {
      remove_keyboard: true
    }
  })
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
    await ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.not_found'), true)
    return ctx.scene.leave()
  }

  stickerSet.public = false

  await stickerSet.save()

  await ctx.answerCbQuery(ctx.i18n.t('scenes.catalog.unpublish.success'), true)
  await ctx.scene.leave()
  // The menu still offered "Edit / Remove from catalog" for an unpublished pack.
  return editPackMenu(ctx, stickerSet)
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
