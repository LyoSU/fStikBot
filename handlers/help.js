const Markup = require('telegraf/markup')
const { replyOrEditBanner } = require('../banners')

module.exports = async (ctx) => {
  // The text points at the packs: the buttons go there, or make the first one.
  const keyboard = Markup.inlineKeyboard([
    [
      Markup.callbackButton(ctx.i18n.t('cmd.start.commands.packs'), 'packs:null'),
      Markup.callbackButton(ctx.i18n.t('cmd.start.btn.new'), 'new_pack:null')
    ],
    [Markup.urlButton(ctx.i18n.t('cmd.guide.btn.open'), 'https://fstik.app/guides')]
  ])

  await replyOrEditBanner(ctx, 'help', ctx.i18n.t('cmd.guide.web'), {
    reply_markup: keyboard
  })
}
