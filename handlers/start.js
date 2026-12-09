const Markup = require('telegraf/markup')
const { escapeHTML, userName } = require('../utils')
const packLink = require('../utils/pack-link')
const metrics = require('../utils/metrics')
const stripBotSuffix = require('../utils/strip-bot-suffix')

// The first line says what to do next. With a pack selected that is "send a
// photo — it goes to <pack>"; without one, "send a photo — I'll make a sticker".
const welcomeText = (ctx) => {
  const name = userName(ctx.from)
  const pack = ctx.session.userInfo?.stickerSet
  if (!pack?.name || pack.inline) return ctx.i18n.t('cmd.start.enter', { name })
  return ctx.i18n.t('cmd.start.hello', { name }) + '\n' + ctx.i18n.t('cmd.start.hint', {
    title: escapeHTML(stripBotSuffix(pack.title)),
    link: packLink(pack)
  })
}

module.exports = async (ctx) => {
  if (ctx.chat.type === 'private' && ctx.from.is_bot) {
    return ctx.deleteMessage()
  }

  if (ctx.chat.type === 'group' || ctx.chat.type === 'supergroup') {
    return ctx.replyWithHTML(ctx.i18n.t('cmd.start.group', {
      // A group called "Tom & Jerry" broke entity parsing and the bot stayed
      // silent after being added.
      groupTitle: escapeHTML(ctx.chat.title)
    }), {
      reply_markup: Markup.inlineKeyboard([
        [
          Markup.switchToCurrentChatButton(ctx.i18n.t('cmd.packs.select_group_pack'), 'select_group_pack')
        ]
      ])
    })
  }

  // Only "has at least one pack" matters here; exists() stops at the first match.
  const hasStickerSets = await ctx.db.StickerSet.exists({ owner: ctx.session.userInfo.id })
  metrics.track(hasStickerSets ? 'start_returning' : 'start_new')

  // A newcomer starts a pack or browses the catalog; someone with packs can
  // go back to them. Neither is coloured for a returning user: their next step
  // is sending a file, not opening the list. Help, groups and sticker lookup
  // live in the "/" command menu.
  const keyboard = hasStickerSets
    ? [[
        Markup.callbackButton(ctx.i18n.t('cmd.start.commands.packs'), 'packs:null'),
        Markup.callbackButton(ctx.i18n.t('cmd.start.commands.new'), 'new_pack:null')
      ]]
    : [[
        Markup.callbackButton(ctx.i18n.t('cmd.start.commands.new'), 'new_pack:null'),
        ctx.config.catalogUrl && Markup.urlButton(ctx.i18n.t('cmd.start.commands.catalog'), ctx.config.catalogUrl)
      ].filter(Boolean)]

  await ctx.replyWithHTML(welcomeText(ctx), {
    disable_web_page_preview: true,
    reply_markup: Markup.inlineKeyboard(keyboard)
  })

  clearChatCommands(ctx)
}

// Old versions set a command menu per chat; it hides the bot-wide one until
// deleted. Once per chat per process is enough, and a refusal (a 429 in a
// burst of /start) is not worth a log line: the next /start after a restart
// tries again.
const clearedChats = new Set()
const MAX_CLEARED_CHATS = 50000

function clearChatCommands (ctx) {
  const chatId = ctx.chat.id
  if (clearedChats.has(chatId)) return
  if (clearedChats.size >= MAX_CLEARED_CHATS) clearedChats.clear()
  clearedChats.add(chatId)
  ctx.telegram.callApi('deleteMyCommands', { scope: { type: 'chat', chat_id: chatId } }).catch(() => {})
}

// /group — the "/" menu entry that replaced "Add to group" on /start.
module.exports.addToGroup = (ctx) => ctx.replyWithHTML(ctx.i18n.t('cmd.start.add_to_group'), {
  reply_markup: Markup.inlineKeyboard([[
    Markup.urlButton(ctx.i18n.t('cmd.start.commands.add_to_group'), `https://t.me/${ctx.botInfo.username}?startgroup=bot`)
  ]])
})

// A private message nothing else understood. Someone with a pack gets a short
// reminder of what to send and where it goes; the whole welcome banner used to
// be re-sent for every stray message.
module.exports.hint = async (ctx) => {
  const pack = ctx.session.userInfo?.stickerSet
  if (!pack?.name) return module.exports(ctx)

  return ctx.replyWithHTML(ctx.i18n.t('cmd.start.hint', {
    title: escapeHTML(stripBotSuffix(pack.title)),
    link: pack.inline ? `t.me/${ctx.options.username}` : packLink(pack)
  }), {
    reply_to_message_id: ctx.message?.message_id,
    allow_sending_without_reply: true,
    disable_web_page_preview: true,
    reply_markup: Markup.inlineKeyboard([[
      Markup.callbackButton(ctx.i18n.t('cmd.start.commands.packs'), 'packs:null'),
      Markup.callbackButton(ctx.i18n.t('cmd.start.commands.new'), 'new_pack:null')
    ]])
  })
}
