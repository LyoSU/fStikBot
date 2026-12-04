const { replyOrEditBanner } = require('../banners')

// /catalog, the "catalog" start payload and catalog/search_catalog buttons
// left on old messages.
module.exports = async (ctx) => {
  await replyOrEditBanner(ctx, 'catalog', ctx.i18n.t('cmd.start.catalog'), {
    reply_markup: {
      inline_keyboard: [
        [{ text: ctx.i18n.t('cmd.start.btn.catalog'), url: ctx.config.catalogUrl }],
        [{ text: ctx.i18n.t('cmd.start.btn.catalog_app'), url: ctx.config.catalogAppUrl }],
        [{ text: ctx.i18n.t('cmd.start.commands.publish'), callback_data: 'publish' }]
      ]
    }
  })
}
