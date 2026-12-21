const Composer = require('telegraf/composer')
const Markup = require('telegraf/markup')
const escapeHTML = require('../utils/html-escape')
const packLink = require('../utils/pack-link')
const stripBotSuffix = require('../utils/strip-bot-suffix')

const composer = new Composer()

const RIGHTS = ['add', 'delete']
const isGroup = (ctx) => ctx.chat?.type === 'group' || ctx.chat?.type === 'supergroup'

// An admin posting as the group itself ("Remain anonymous") has no user to look up.
const isAnonymousAdmin = (ctx) => !!ctx.message?.sender_chat && ctx.message.sender_chat.id === ctx.chat.id

const isGroupAdmin = async (ctx) => isAnonymousAdmin(ctx) || ctx.telegram.getChatAdministrators(ctx.chat.id)
  .then((admins) => admins.some((admin) => admin.user.id === ctx.from?.id))
  .catch(() => false)

// The group's pack (populated), when it still exists.
const groupPack = (group) => {
  const pack = group?.stickerSet
  return pack?.name && !pack.deleted ? pack : null
}

/**
 * The group's pack with "Open pack" and "Select pack" (the inline picker,
 * handlers/inline-query.js), then who may add to / delete from it: two
 * buttons that flip between "everyone" and "admins" in place. They used to
 * be two sentences that typed "/group_settings add all" into the chat, and
 * the pack was named nowhere.
 *
 * @param {Object} ctx
 * @param {Object} [group] Group document; defaults apply without one
 * @param {Object} [pack] The group's pack; without it only "Select pack"
 */
const rightsKeyboard = (ctx, group, pack) => {
  const select = Markup.switchToCurrentChatButton(ctx.i18n.t('cmd.packs.select_group_pack'), 'select_group_pack')
  const packRow = pack
    ? [Markup.urlButton(ctx.i18n.t('callback.pack.btn.use_pack'), `https://${packLink(pack)}`), select]
    : [select]

  return Markup.inlineKeyboard([packRow, ...RIGHTS.map((type) => {
    const who = group?.settings?.rights?.[type] === 'admins' ? 'admins' : 'all'
    return [Markup.callbackButton(
      ctx.i18n.t(`callback.pack.select_group.access_rights.${type}`, {
        who: ctx.i18n.t(`callback.pack.select_group.access_rights.rights.${who}`)
      }),
      `group_rights:${type}`
    )]
  })])
}

// Which pack the group has, then the rights question.
const settingsText = (ctx, pack) => (pack
  ? ctx.i18n.t('callback.group_settings.pack', { link: packLink(pack), title: escapeHTML(stripBotSuffix(pack.title)) })
  : ctx.i18n.t('callback.group_settings.no_pack')) + '\n\n' + ctx.i18n.t('callback.group_settings.title')

const findGroup = (ctx) => ctx.db.Group.findOne({ telegram_id: ctx.chat.id }).populate('stickerSet')

composer.action(/^group_rights:(add|delete)$/, async (ctx) => {
  if (!isGroup(ctx)) return ctx.answerCbQuery()
  if (!await isGroupAdmin(ctx)) {
    // Said about this button: the shared "only admins can pick a pack" text
    // answered a tap on a rights toggle.
    return ctx.answerCbQuery(ctx.i18n.t('callback.group_settings.admin_only'))
  }

  const group = await findGroup(ctx)
  if (!group) return ctx.answerCbQuery()

  const type = ctx.match[1]
  group.settings.rights[type] = group.settings.rights[type] === 'admins' ? 'all' : 'admins'
  group.updatedAt = new Date()
  await group.save()

  await ctx.answerCbQuery()
  // The whole keyboard, pack row included: a toggle must not drop it.
  return ctx.editMessageReplyMarkup(rightsKeyboard(ctx, group, groupPack(group))).catch(() => {})
})

// "/group_settings" shows the buttons. The old "/group_settings add all" form
// still works for messages typed before.
composer.command('group_settings', async (ctx) => {
  if (!isGroup(ctx)) return
  if (!await isGroupAdmin(ctx)) {
    return ctx.replyWithHTML(ctx.i18n.t('callback.group_settings.admin_only'), {
      reply_to_message_id: ctx.message.message_id,
      allow_sending_without_reply: true
    })
  }

  const group = await findGroup(ctx)
  if (!group) return

  const [, type, rights] = ctx.message.text.split(' ')
  if (RIGHTS.includes(type) && ['all', 'admins'].includes(rights)) {
    group.settings.rights[type] = rights
    group.updatedAt = new Date()
    await group.save()
  }

  const pack = groupPack(group)
  return ctx.replyWithHTML(settingsText(ctx, pack), {
    reply_markup: rightsKeyboard(ctx, group, pack),
    disable_web_page_preview: true
  })
})

module.exports = composer
module.exports.rightsKeyboard = rightsKeyboard
module.exports.settingsText = settingsText
