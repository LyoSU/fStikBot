const Composer = require('telegraf/composer')
const Markup = require('telegraf/markup')

const composer = new Composer()

const RIGHTS = ['add', 'delete']
const isGroup = (ctx) => ctx.chat?.type === 'group' || ctx.chat?.type === 'supergroup'

const isGroupAdmin = (ctx) => ctx.telegram.getChatAdministrators(ctx.chat.id)
  .then((admins) => admins.some((admin) => admin.user.id === ctx.from?.id))
  .catch(() => false)

/**
 * Who may add to / delete from the group's pack: two buttons that flip
 * between "everyone" and "admins" in place. They used to be two sentences
 * that typed "/group_settings add all" into the chat.
 *
 * @param {Object} ctx
 * @param {Object} [group] Group document; defaults apply without one
 */
const rightsKeyboard = (ctx, group) => Markup.inlineKeyboard(RIGHTS.map((type) => {
  const who = group?.settings?.rights?.[type] === 'admins' ? 'admins' : 'all'
  return [Markup.callbackButton(
    ctx.i18n.t(`callback.pack.select_group.access_rights.${type}`, {
      who: ctx.i18n.t(`callback.pack.select_group.access_rights.rights.${who}`)
    }),
    `group_rights:${type}`
  )]
}))

composer.action(/^group_rights:(add|delete)$/, async (ctx) => {
  if (!isGroup(ctx)) return ctx.answerCbQuery()
  if (!await isGroupAdmin(ctx)) {
    // Said about this button: the shared "only admins can pick a pack" text
    // answered a tap on a rights toggle.
    return ctx.answerCbQuery(ctx.i18n.t('callback.group_settings.admin_only'))
  }

  const group = await ctx.db.Group.findOne({ telegram_id: ctx.chat.id })
  if (!group) return ctx.answerCbQuery()

  const type = ctx.match[1]
  group.settings.rights[type] = group.settings.rights[type] === 'admins' ? 'all' : 'admins'
  group.updatedAt = new Date()
  await group.save()

  await ctx.answerCbQuery()
  return ctx.editMessageReplyMarkup(rightsKeyboard(ctx, group)).catch(() => {})
})

// "/group_settings" shows the buttons. The old "/group_settings add all" form
// still works for messages typed before.
composer.command('group_settings', async (ctx) => {
  if (!isGroup(ctx) || !await isGroupAdmin(ctx)) return

  const group = await ctx.db.Group.findOne({ telegram_id: ctx.chat.id })
  if (!group) return

  const [, type, rights] = ctx.message.text.split(' ')
  if (RIGHTS.includes(type) && ['all', 'admins'].includes(rights)) {
    group.settings.rights[type] = rights
    group.updatedAt = new Date()
    await group.save()
  }

  return ctx.replyWithHTML(ctx.i18n.t('callback.group_settings.title'), {
    reply_markup: rightsKeyboard(ctx, group)
  })
})

module.exports = composer
module.exports.rightsKeyboard = rightsKeyboard
