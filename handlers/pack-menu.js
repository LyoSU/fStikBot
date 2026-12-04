// The pack menu — one renderer for every place a pack is opened: /packs, a
// co-edit link, a freshly created pack, and the screens that return to it
// (boost, hide/restore, catalog). There used to be three hand-built menus that
// disagreed on which buttons a pack had.
//
// The owner's menu is a flat grid of at most five rows where every button has
// a fixed place: boost stays where it is once active ("⚡ Boost ✓"), and the
// catalog actions sit behind one "🗂 Catalog" button.
const Composer = require('telegraf/composer')
const Markup = require('telegraf/markup')
const escapeHTML = require('../utils/html-escape')
const packLink = require('../utils/pack-link')
const coedit = require('../utils/coedit')
const stripBotSuffix = require('../utils/strip-bot-suffix')

// Catalog publishing is offered once a pack has something to show.
const CATALOG_MIN_STICKERS = 10

const isOwner = (ctx, stickerSet) => String(stickerSet.owner) === String(ctx.session.userInfo.id)

const row = (...buttons) => buttons.filter(Boolean)

// The one catalog button: a published pack opens the catalog submenu; an
// unpublished one has a single action, so the button starts publishing.
const catalogButton = async (ctx, stickerSet) => {
  const label = ctx.i18n.t('callback.pack.btn.catalog')
  if (stickerSet.public) return Markup.callbackButton(label, `pack_catalog:${stickerSet.id}`)

  const count = await ctx.db.Sticker.countDocuments({ stickerSet: stickerSet._id, deleted: false })
  if (count < CATALOG_MIN_STICKERS) return null
  return Markup.callbackButton(label, `catalog:publish:${stickerSet.id}`)
}

const catalogKeyboard = (ctx, stickerSet) => {
  const t = (key) => ctx.i18n.t(key)
  const bot = ctx.options.username
  return [
    [
      Markup.callbackButton(t('callback.pack.btn.catalog_edit'), `catalog:publish:${stickerSet.id}`),
      Markup.callbackButton(t('callback.pack.btn.catalog_delete'), `catalog:unpublish:${stickerSet.id}`)
    ],
    [
      Markup.urlButton(t('callback.pack.btn.catalog_share'), `https://t.me/share/url?url=https://t.me/${bot}/catalog?startapp=set=${stickerSet.name}`),
      Markup.urlButton(t('callback.pack.btn.catalog_open'), `https://t.me/${bot}/catalog?startApp=set=${stickerSet.name}&startapp=set=${stickerSet.name}`)
    ],
    [Markup.callbackButton(t('cmd.guide.btn.back'), `pack_menu:${stickerSet.id}`)]
  ]
}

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

const menuText = (ctx, stickerSet, access) => {
  const t = (key, params) => ctx.i18n.t(key, params)
  const title = escapeHTML(stripBotSuffix(stickerSet.title))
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
 * @returns {Promise<{text: string, extra: Object}>}
 */
async function buildPackMenu (ctx, stickerSet, { notice, text: textOverride } = {}) {
  const t = (key) => ctx.i18n.t(key)
  const owner = isOwner(ctx, stickerSet)
  const access = await packAccess(ctx, stickerSet)
  const member = ['editor', 'contributor'].includes(access?.role)
  const hidden = stickerSet.hide === true
  const id = stickerSet.id

  let text = textOverride || menuText(ctx, stickerSet, access)
  if (notice) text = `${notice}\n\n${text}`

  const keyboard = [[stickerSet.inline
    ? Markup.switchToChatButton(t('callback.pack.btn.send_to_chat'), '')
    : Markup.urlButton(t('callback.pack.btn.use_pack'), `https://${packLink(stickerSet)}`)
  ]]

  const studio = studioButton(ctx, stickerSet, access, hidden)

  if (owner && hidden) {
    // Not side by side: a slip off "Restore" must not land on "Delete".
    keyboard.push(
      [{ ...Markup.callbackButton(t('callback.pack.btn.restore'), `hide_pack:${id}`), style: 'success' }],
      [Markup.callbackButton(t('callback.pack.btn.delete'), `delete_pack:${id}`)]
    )
  } else if (owner && stickerSet.inline) {
    keyboard.push([Markup.callbackButton(t('callback.pack.btn.hide'), `hide_pack:${id}`)])
  } else if (owner) {
    // Mosaic makes emoji the way the Studio makes stickers: they share a row.
    const mosaic = stickerSet.packType === 'custom_emoji' && Markup.callbackButton(t('callback.pack.btn.mosaic'), 'mosaic:enter')
    keyboard.push(
      row(studio, mosaic),
      row(
        stickerSet.boost
          ? Markup.callbackButton(t('callback.pack.btn.boost_on'), `pack_boosted:${id}`)
          : Markup.callbackButton(t('callback.pack.btn.boost'), `boost:${id}`),
        Markup.callbackButton(t('callback.pack.btn.rename'), `rename_pack:${id}`)
      ),
      row(
        Markup.callbackButton(t('callback.pack.btn.frame'), `set_frame:${id}`),
        Markup.callbackButton(t('callback.pack.btn.coedit'), `coedit:${id}`)
      ),
      row(
        await catalogButton(ctx, stickerSet),
        Markup.callbackButton(t('callback.pack.btn.hide'), `hide_pack:${id}`)
      )
    )
  } else if (access) {
    keyboard.push(
      row(studio),
      row(
        !stickerSet.inline && coedit.can(access, 'settings') && Markup.callbackButton(t('callback.pack.btn.frame'), `set_frame:${id}`),
        member && Markup.callbackButton(t('coedit.btn.leave'), `ce:leave:${id}`)
      )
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
    return ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.not_found'), true)
  }
  if (!isOwner(ctx, stickerSet)) {
    return ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.not_owner'), true)
  }
  await ctx.answerCbQuery()
  // Unpublished since the menu was drawn: the menu itself is the answer.
  if (!stickerSet.public) return editPackMenu(ctx, stickerSet)

  return editOrReply(ctx, menuText(ctx, stickerSet, { role: 'owner' }), {
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: Markup.inlineKeyboard(catalogKeyboard(ctx, stickerSet))
  })
})

module.exports = { sendPackMenu, editPackMenu, refreshPackMenu, buildPackMenu, isOwner, actions }
