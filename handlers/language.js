const fs = require('fs')
const path = require('path')
const Markup = require('telegraf/markup')
const { replyOrEditBanner } = require('../banners')

const LOCALES_DIR = path.resolve(__dirname, '../locales')

const i18n = require('../utils/i18n')

// Built once: locale code → its own display name. A locale whose
// `language_name` falls back to the default one is treated as untranslated
// and left out of the picker.
const locales = {}
for (const fileName of fs.readdirSync(LOCALES_DIR)) {
  const localName = fileName.split('.')[0]
  if (localName === 'en' || i18n.t('en', 'language_name') !== i18n.t(localName, 'language_name')) {
    locales[localName] = { flag: i18n.t(localName, 'language_name') }
  }
}

// The current language carries a ✓. Picking one edits this same message:
// the text switches to the new language and the ✓ moves; nothing new is sent.
const picker = (current) => Markup.inlineKeyboard(
  Object.keys(locales).map((key) => Markup.callbackButton(
    (key === current ? '✓ ' : '') + locales[key].flag,
    `set_language:${key}`
  )),
  { columns: 2 }
)

module.exports = async (ctx) => {
  if (ctx.updateType === 'callback_query') {
    const locale = ctx.match[1]
    if (!locales[locale]) return ctx.answerCbQuery().catch(() => {})

    await ctx.answerCbQuery(locales[locale].flag).catch(() => {})
    ctx.session.userInfo.locale = locale
    ctx.session.userInfo.localeChosen = true
    ctx.i18n.locale(locale)
  }

  await replyOrEditBanner(ctx, 'language', ctx.i18n.t('cmd.lang.choose'), {
    reply_markup: picker(ctx.i18n.locale())
  })
}
