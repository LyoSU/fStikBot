// The pack menu — one renderer for every place a pack is opened: /packs, a
// co-edit link, a freshly created pack, and the screens that return to it
// (boost, hide/restore, catalog). There used to be three hand-built menus that
// disagreed on which buttons a pack had.
//
// The owner's menu is a flat grid of at most five rows where every button has
// a fixed place: boost stays where it is once active ("⚡ Boost ✓"), the
// catalog actions sit behind one catalog button, and "Hide" (a member's
// "Leave") has the bottom row to itself, away from the working buttons.
const Composer = require('telegraf/composer')
const Markup = require('telegraf/markup')
const escapeHTML = require('../utils/html-escape')
const packLink = require('../utils/pack-link')
const coedit = require('../utils/coedit')
const stripBotSuffix = require('../utils/strip-bot-suffix')

// Catalog publishing is offered once a pack has something to show. The count
// is checked on the tap (scenes/pack-catalog.js), so the menu needs no query.
const CATALOG_MIN_STICKERS = 10

const isOwner = (ctx, stickerSet) => String(stickerSet.owner) === String(ctx.session.userInfo.id)

const row = (...buttons) => buttons.filter(Boolean)

// The one catalog button, always there and labelled by state: a published
// pack opens the catalog submenu, an unpublished one starts publishing (a
// pack under CATALOG_MIN_STICKERS gets a toast with the count instead).
const catalogButton = (ctx, stickerSet) => stickerSet.public
  ? Markup.callbackButton(ctx.i18n.t('callback.pack.btn.catalog_on'), `pack_catalog:${stickerSet.id}`)
  : Markup.callbackButton(ctx.i18n.t('callback.pack.btn.catalog'), `catalog:publish:${stickerSet.id}`)

// "Remove" sits alone on its row: it acts at once.
const catalogKeyboard = (ctx, stickerSet) => {
  const t = (key) => ctx.i18n.t(key)
  const bot = ctx.options.username
  return [
    [
      Markup.urlButton(t('callback.pack.btn.catalog_open'), `https://t.me/${bot}/catalog?startApp=set=${stickerSet.name}&startapp=set=${stickerSet.name}`),
      Markup.urlButton(t('callback.pack.btn.catalog_share'), `https://t.me/share/url?url=https://t.me/${bot}/catalog?startapp=set=${stickerSet.name}`)
    ],
    [Markup.callbackButton(t('callback.pack.btn.catalog_edit'), `catalog:publish:${stickerSet.id}`)],
    [Markup.callbackButton(t('callback.pack.btn.catalog_delete'), `catalog:unpublish:${stickerSet.id}`)],
    [Markup.callbackButton(t('cmd.guide.btn.back'), `pack_menu:${stickerSet.id}`)]
  ]
}

const catalogParams = (stickerSet) => ({
  title: escapeHTML(stripBotSuffix(stickerSet.title)),
  link: packLink(stickerSet)
})

// The catalog submenu has a header of its own, so it doesn't read as the menu.
const catalogScreen = (ctx, stickerSet) => ({
  text: ctx.i18n.t('callback.pack.catalog_header', catalogParams(stickerSet)),
  extra: {
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: Markup.inlineKeyboard(catalogKeyboard(ctx, stickerSet))
  }
})

// Right after "Remove from catalog": one tap puts it back as it was — the
// description, tags and languages stay on the pack, only `public` changed.
const catalogRemovedScreen = (ctx, stickerSet) => ({
  text: ctx.i18n.t('callback.pack.catalog_removed', catalogParams(stickerSet)),
  extra: {
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: Markup.inlineKeyboard([
      [{ ...Markup.callbackButton(ctx.i18n.t('callback.pack.btn.catalog_return'), `catalog:republish:${stickerSet.id}`), style: 'primary' }],
      [Markup.callbackButton(ctx.i18n.t('cmd.guide.btn.back'), `pack_menu:${stickerSet.id}`)]
    ])
  }
})

// Opens the Studio Mini App on the pack. web_app buttons only work in private
// chats, and the Studio only accepts the owner and co-edit members — not the
// shared demo pack, inline packs or deleted ones.
const studioButton = (ctx, stickerSet, access, hidden) => {
  const base = (process.env.STUDIO_URL || '').replace(/\/+$/, '')
  if (!base || hidden || stickerSet.inline || stickerSet.deleted || stickerSet.passcode === 'public') return null
  if (ctx.chat?.type !== 'private' || !['owner', 'editor', 'contributor'].includes(access?.role)) return null
  return {
    text: ctx.i18n.t('callback.pack.btn.open_studio'),
    web_app: { url: `${base}/pack/${encodeURIComponent(stickerSet.name)}` }
  }
}

// rawTitle: the title exactly as Telegram has it, " :: @bot" included. Shown
// right after a rename, so nobody takes the hidden tail for removed.
const menuText = (ctx, stickerSet, access, { rawTitle = false } = {}) => {
  const t = (key, params) => ctx.i18n.t(key, params)
  const title = escapeHTML(rawTitle ? stickerSet.title : stripBotSuffix(stickerSet.title))
  const hidden = stickerSet.hide === true

  let text
  if (hidden) text = t('callback.pack.hidden', { title, link: packLink(stickerSet) })
  else if (stickerSet.inline) text = t('callback.pack.set_inline_pack', { title, botUsername: ctx.options.username })
  else text = t('callback.pack.set_pack', { title, link: packLink(stickerSet) })

  const member = ['editor', 'contributor'].includes(access?.role)
  if (member && !hidden) text += '\n' + t('coedit.your_role', { role: coedit.roleLabel(t, access.role) })
  return text
}

const packAccess = async (ctx, stickerSet) => isOwner(ctx, stickerSet)
  ? { role: 'owner' }
  : coedit.getAccess(ctx, stickerSet)

/**
 * Text and keyboard for a pack's menu.
 *
 * @param {Object} ctx
 * @param {Object} stickerSet StickerSet document
 * @param {Object} [options]
 * @param {string} [options.notice] HTML line shown above the menu (e.g. boost result)
 * @param {string} [options.text] HTML replacing the menu's own text
 * @param {boolean} [options.rawTitle] show the title with the bot's suffix
 * @returns {Promise<{text: string, extra: Object}>}
 */
async function buildPackMenu (ctx, stickerSet, { notice, text: textOverride, rawTitle } = {}) {
  const t = (key) => ctx.i18n.t(key)
  const owner = isOwner(ctx, stickerSet)
  const access = await packAccess(ctx, stickerSet)
  const member = ['editor', 'contributor'].includes(access?.role)
  const hidden = stickerSet.hide === true
  const id = stickerSet.id

  let text = textOverride || menuText(ctx, stickerSet, access, { rawTitle })
  if (notice) text = `${notice}\n\n${text}`

  // The Studio shares the first row with "Open pack": both open the pack, and
  // a row of its own gave it more weight than the actions below.
  const studio = studioButton(ctx, stickerSet, access, hidden)
  const keyboard = [row(
    stickerSet.inline
      ? Markup.switchToChatButton(t('callback.pack.btn.send_to_chat'), '')
      : Markup.urlButton(t('callback.pack.btn.use_pack'), `https://${packLink(stickerSet)}`),
    studio
  )]

  if (owner && hidden) {
    // Not side by side: a slip off "Restore" must not land on "Delete".
    keyboard.push(
      [{ ...Markup.callbackButton(t('callback.pack.btn.restore'), `hide_pack:${id}`), style: 'success' }],
      [Markup.callbackButton(t('callback.pack.btn.delete'), `delete_pack:${id}`)]
    )
  } else if (owner && stickerSet.inline) {
    keyboard.push([Markup.callbackButton(t('callback.pack.btn.hide'), `hide_pack:${id}`)])
  } else if (owner) {
    const mosaic = stickerSet.packType === 'custom_emoji' && Markup.callbackButton(t('callback.pack.btn.mosaic'), 'mosaic:enter')
    keyboard.push(
      row(
        stickerSet.boost
          ? Markup.callbackButton(t('callback.pack.btn.boost_on'), `pack_boosted:${id}`)
          : Markup.callbackButton(t('callback.pack.btn.boost'), `boost:${id}`),
        Markup.callbackButton(t('callback.pack.btn.rename'), `rename_pack:${id}`)
      ),
      // Both put the pack in front of other people.
      row(
        catalogButton(ctx, stickerSet),
        Markup.callbackButton(t('callback.pack.btn.coedit'), `coedit:${id}`)
      ),
      row(
        Markup.callbackButton(t('callback.pack.btn.frame'), `set_frame:${id}`),
        mosaic
      ),
      row(Markup.callbackButton(t('callback.pack.btn.hide'), `hide_pack:${id}`))
    )
  } else if (access) {
    keyboard.push(
      row(!stickerSet.inline && coedit.can(access, 'settings') && Markup.callbackButton(t('callback.pack.btn.frame'), `set_frame:${id}`)),
      // Leaving takes no confirmation: it gets the bottom row to itself.
      row(member && Markup.callbackButton(t('coedit.btn.leave'), `ce:leave:${id}`))
    )
  }

  return {
    text,
    extra: {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: Markup.inlineKeyboard(keyboard.filter((buttons) => buttons.length > 0))
    }
  }
}

async function sendPackMenu (ctx, stickerSet, options) {
  const { text, extra } = await buildPackMenu(ctx, stickerSet, options)
  return ctx.replyWithHTML(text, extra)
}

const editOrReply = async (ctx, text, extra) => {
  try {
    await ctx.editMessageText(text, extra)
  } catch (err) {
    if (/message is not modified/i.test(err.description || err.message || '')) return
    await ctx.replyWithHTML(text, extra)
  }
}

// Re-render the menu in the message the button was pressed on. Falls back to a
// new message when that one can't be edited (too old, or it's a banner photo).
async function editPackMenu (ctx, stickerSet, options) {
  const { text, extra } = await buildPackMenu(ctx, stickerSet, options)
  return editOrReply(ctx, text, extra)
}

// Re-render the menu in a message other than the one the update came from
// (the menu a scene was opened from). Silent when it can't be edited.
async function refreshPackMenu (ctx, chatId, messageId, stickerSet, options) {
  const { text, extra } = await buildPackMenu(ctx, stickerSet, options)
  return ctx.telegram.editMessageText(chatId, messageId, null, text, extra).catch(() => {})
}

// Buttons of the menu that keep the user in it.
const actions = new Composer()

// "⚡ Boost ✓" keeps its place in the grid; a tap only says it's on.
actions.action(/^pack_boosted:/, (ctx) => ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.boosted')).catch(() => {}))

// pack_catalog:<id> — the catalog submenu of a published pack, in place of
// the menu; "Back" (pack_menu:<id>, handlers/pack-boost.js) returns to it.
actions.action(/^pack_catalog:([0-9a-f]{24})$/, async (ctx) => {
  const stickerSet = await ctx.db.StickerSet.findById(ctx.match[1]).catch(() => null)
  if (!stickerSet || stickerSet.deleted) {
    return ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.not_found'))
  }
  if (!isOwner(ctx, stickerSet)) {
    return ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.not_owner'))
  }
  await ctx.answerCbQuery()
  // Unpublished since the menu was drawn: the menu itself is the answer.
  if (!stickerSet.public) return editPackMenu(ctx, stickerSet)

  const { text, extra } = catalogScreen(ctx, stickerSet)
  return editOrReply(ctx, text, extra)
})

// catalog:republish:<id> — "Back to catalog" right after removing it: the
// description, tags and languages are still on the pack, so no questions. A
// pack with no description (never really published) goes through the flow.
actions.action(/^catalog:republish:([0-9a-f]{24})$/, async (ctx) => {
  const stickerSet = await ctx.db.StickerSet.findById(ctx.match[1]).catch(() => null)
  if (!stickerSet || stickerSet.deleted) {
    return ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.not_found'))
  }
  if (!isOwner(ctx, stickerSet)) {
    return ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.not_owner'))
  }
  if (ctx.session.userInfo.publicBan === true) {
    return ctx.answerCbQuery(ctx.i18n.t('scenes.catalog.publish.banned'), true)
  }
  if (!stickerSet.public && !stickerSet.about?.description) return ctx.scene.enter('catalogPublish')

  // The same floor as publishing: stickers may have been deleted since.
  if (!stickerSet.public) {
    const count = await ctx.db.Sticker.countDocuments({ stickerSet: stickerSet._id, deleted: false })
    if (count < CATALOG_MIN_STICKERS) {
      return ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.catalog_min', { min: CATALOG_MIN_STICKERS, count }))
    }
  }

  if (!stickerSet.public) {
    stickerSet.public = true
    // The page goes up again: it is dated, as on the first publish.
    stickerSet.contentUpdatedAt = new Date()
    await stickerSet.save()
  }

  await ctx.answerCbQuery(ctx.i18n.t('scenes.catalog.unpublish.returned'))
  const { text, extra } = catalogScreen(ctx, stickerSet)
  return editOrReply(ctx, text, extra)
})

module.exports = {
  sendPackMenu,
  editPackMenu,
  refreshPackMenu,
  buildPackMenu,
  isOwner,
  actions,
  catalogRemovedScreen,
  CATALOG_MIN_STICKERS
}
