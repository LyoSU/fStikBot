// The pack menu — one renderer for every place a pack is opened: /packs, a
// co-edit link, a freshly created pack, and the screens that return to it
// (boost, hide/restore, catalog). There used to be three hand-built menus that
// disagreed on which buttons a pack had.
//
// The owner's menu is a flat grid where every button has a fixed place: boost
// stays where it is once active ("⚡ Boost ✓"), the catalog actions sit behind
// one catalog button, and "Hide" (a member's "Leave") has a row to itself,
// away from the working buttons. "📁 My packs" closes every menu.
const Composer = require('telegraf/composer')
const Markup = require('telegraf/markup')
const emojiRegex = require('emoji-regex')
const escapeHTML = require('../utils/html-escape')
const packLink = require('../utils/pack-link')
const coedit = require('../utils/coedit')
const stripBotSuffix = require('../utils/strip-bot-suffix')

// Catalog publishing is offered once a pack has something to show. The count
// is checked on the tap (scenes/pack-catalog.js), so the menu needs no query.
const CATALOG_MIN_STICKERS = 10

const isOwner = (ctx, stickerSet) => String(stickerSet.owner) === String(ctx.session.userInfo.id)

// Where the next photo goes.
const isSelected = (ctx, stickerSet) => coedit.idOf(ctx.session.userInfo?.stickerSet) === String(stickerSet._id || stickerSet.id)

// A pack made elsewhere is only listed in the catalog: the bot can't edit it,
// so it has no menu to go back to.
const backToMenu = (ctx, stickerSet) => stickerSet.thirdParty
  ? []
  : [[Markup.callbackButton(ctx.i18n.t('cmd.guide.btn.back'), `pack_menu:${stickerSet.id}`)]]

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
    ...backToMenu(ctx, stickerSet)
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
      ...backToMenu(ctx, stickerSet)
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
  // "Send a photo to add it" only where the photo would really land here.
  else if (isSelected(ctx, stickerSet)) text = t('callback.pack.set_pack', { title, link: packLink(stickerSet) })
  else text = `<a href="${packLink(stickerSet)}">${title}</a>\n`

  const member = ['editor', 'contributor'].includes(access?.role)
  if (member && !hidden) text += '\n' + t('coedit.your_role', { role: coedit.roleLabel(t, access.role) })
  return text
}

const packAccess = async (ctx, stickerSet) => isOwner(ctx, stickerSet)
  ? { role: 'owner' }
  : coedit.getAccess(ctx, stickerSet)

// The emoji a sticker gets when none comes with it (utils/add-sticker.js).
const DEFAULT_EMOJI = '🌟'
const QUICK_EMOJI = ['🌟', '😀', '😂', '😍', '🥰', '😎', '😢', '😡', '👍', '❤️', '🔥', '🎉']
const packEmoji = (stickerSet) => stickerSet.emojiSuffix || DEFAULT_EMOJI
// Only the first one on the button: /emoji takes several.
const firstEmoji = (text) => (String(text).match(emojiRegex()) || [DEFAULT_EMOJI])[0]

// The list a pack was opened from, as the callback data of its page, out of
// set_pack:<id>:<list|hidden>:<type>:<page> (handlers/packs.js). Buttons from
// older messages carry only the id: null, and the menu goes back to the
// pack's own tab.
const parseOrigin = ([kind, type, page]) => {
  if (!['list', 'hidden'].includes(kind) || !['regular', 'custom_emoji', 'inline', 'shared'].includes(type)) return null
  return `packs:${kind}:${type}:${Math.max(0, parseInt(page, 10) || 0)}`
}

// The list "📁 My packs" goes back to: the page the pack was last opened from
// (kept in the session, so a trip through a submenu doesn't lose it), or the
// pack's own tab. A pack hidden or restored since is in the other list.
const defaultBack = (ctx, stickerSet) => {
  const list = isOwner(ctx, stickerSet) && stickerSet.hide === true ? 'hidden' : 'list'
  const origin = ctx.session.packOrigin
  if (origin?.id === String(stickerSet.id) && origin.back.startsWith(`packs:${list}:`)) return origin.back

  if (!isOwner(ctx, stickerSet)) return 'packs:list:shared:0'
  return `packs:${list}:${stickerSet.inline ? 'inline' : (stickerSet.packType || 'regular')}:0`
}

/**
 * Text and keyboard for a pack's menu.
 *
 * @param {Object} ctx
 * @param {Object} stickerSet StickerSet document
 * @param {Object} [options]
 * @param {string} [options.notice] HTML line shown above the menu (e.g. boost result)
 * @param {string} [options.text] HTML replacing the menu's own text
 * @param {boolean} [options.rawTitle] show the title with the bot's suffix
 * @param {string} [options.back] callback data of the /packs page the menu was opened from
 * @returns {Promise<{text: string, extra: Object}>}
 */
async function buildPackMenu (ctx, stickerSet, { notice, text: textOverride, rawTitle, back } = {}) {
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

  // Opened without selecting it ("Manage", "Back"): one tap makes it the pack
  // new files go to.
  if (!hidden && !stickerSet.inline && !isSelected(ctx, stickerSet) && (owner || coedit.can(access, 'add'))) {
    keyboard.push([{ ...Markup.callbackButton(t('callback.sticker.btn.add_to_pack'), `set_pack:${id}`), style: 'primary' }])
  }

  if (owner && hidden) {
    // Not side by side: a slip off "Restore" must not land on "Delete".
    keyboard.push(
      [{ ...Markup.callbackButton(t('callback.pack.btn.restore'), `hide_pack:${id}`), style: 'success' }],
      [Markup.callbackButton(t('callback.pack.btn.delete'), `delete_pack:${id}`)]
    )
  } else if (owner && stickerSet.inline) {
    keyboard.push([Markup.callbackButton(t('callback.pack.btn.hide'), `hide_pack:${id}`)])
  } else if (owner) {
    const mosaic = stickerSet.packType === 'custom_emoji' && Markup.callbackButton(t('callback.pack.btn.mosaic'), `mosaic:enter:${id}`)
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
      // Both shape what a new sticker gets.
      row(
        Markup.callbackButton(t('callback.pack.btn.frame'), `set_frame:${id}`),
        emojiButton(ctx, stickerSet)
      ),
      // Three in a row would cut "Sticker shape" off.
      row(mosaic),
      row(Markup.callbackButton(t('callback.pack.btn.hide'), `hide_pack:${id}`))
    )
  } else if (access) {
    const settings = !stickerSet.inline && coedit.can(access, 'settings')
    keyboard.push(
      row(
        settings && Markup.callbackButton(t('callback.pack.btn.frame'), `set_frame:${id}`),
        settings && emojiButton(ctx, stickerSet)
      ),
      // Leaving asks first (handlers/coedit.js); still the bottom row of its own.
      row(member && Markup.callbackButton(t('coedit.btn.leave'), `ce:leave:${id}`))
    )
  }

  // Back to the list, under everything else.
  keyboard.push([Markup.callbackButton(t('cmd.start.commands.packs'), back || defaultBack(ctx, stickerSet))])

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

const emojiButton = (ctx, stickerSet) => Markup.callbackButton(
  ctx.i18n.t('callback.pack.btn.emoji', { emoji: firstEmoji(packEmoji(stickerSet)) }),
  `pack_emoji:${stickerSet.id}`
)

// The emoji new stickers of a pack get, picked from a few with one tap.
// `/emoji 😎` (handlers/emoji.js) takes any emoji, but only for the selected
// pack, so the hint is shown on that pack only. `back`: false when the screen
// is its own message (/emoji), not the menu's.
function emojiScreen (ctx, stickerSet, { back = true } = {}) {
  const t = (key, params) => ctx.i18n.t(key, params)
  const current = packEmoji(stickerSet)
  const selected = isSelected(ctx, stickerSet)

  let text = t('callback.pack.emoji', {
    title: escapeHTML(stripBotSuffix(stickerSet.title)),
    link: packLink(stickerSet),
    emoji: current
  })
  if (selected) text += '\n' + t('callback.pack.emoji_any')
  // This screen only sets the emoji for new stickers; the one of a sticker
  // already there is changed by sending it, then the emoji.
  text += '\n\n' + t('callback.pack.emoji_existing')

  const buttons = QUICK_EMOJI.map((emoji, index) => Markup.callbackButton(
    (emoji === current ? '✓ ' : '') + emoji,
    `pack_emoji:${stickerSet.id}:${index}`
  ))
  const keyboard = []
  for (let i = 0; i < buttons.length; i += 4) keyboard.push(buttons.slice(i, i + 4))
  if (back) keyboard.push([Markup.callbackButton(t('cmd.guide.btn.back'), `pack_view:${stickerSet.id}`)])

  return {
    text,
    extra: { parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: Markup.inlineKeyboard(keyboard) }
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

// The pack, if the caller may see its menu (the owner or a member). Answers
// the button itself when not.
const loadViewable = async (ctx, id) => {
  const stickerSet = await ctx.db.StickerSet.findById(id).catch(() => null)
  if (!stickerSet || stickerSet.deleted) {
    await ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.not_found'))
    return null
  }
  if (!await packAccess(ctx, stickerSet)) {
    await ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.not_owner'))
    return null
  }
  return stickerSet
}

// pack_view:<id> — back to the menu for anyone who can open it; pack_menu:<id>
// (handlers/pack-boost.js) is the owner's only.
actions.action(/^pack_view:([0-9a-f]{24})$/, async (ctx) => {
  const stickerSet = await loadViewable(ctx, ctx.match[1])
  if (!stickerSet) return
  await ctx.answerCbQuery()
  return editPackMenu(ctx, stickerSet)
})

// pack_emoji:<id> — the emoji screen; pack_emoji:<id>:<n> picks QUICK_EMOJI[n]
// and goes back to the menu, whose button now shows it.
actions.action(/^pack_emoji:([0-9a-f]{24})(?::(\d+))?$/, async (ctx) => {
  const stickerSet = await loadViewable(ctx, ctx.match[1])
  if (!stickerSet) return
  if (!await coedit.allowed(ctx, stickerSet, 'settings')) {
    return ctx.answerCbQuery(ctx.i18n.t('coedit.no_rights'))
  }

  const emoji = ctx.match[2] !== undefined && QUICK_EMOJI[parseInt(ctx.match[2], 10)]
  if (!emoji) {
    await ctx.answerCbQuery()
    const { text, extra } = emojiScreen(ctx, stickerSet)
    return editOrReply(ctx, text, extra)
  }

  if (emoji !== stickerSet.emojiSuffix) {
    stickerSet.emojiSuffix = emoji
    await ctx.db.StickerSet.updateOne({ _id: stickerSet._id }, { $set: { emojiSuffix: emoji } })
    const selected = ctx.session.userInfo.stickerSet
    if (coedit.idOf(selected) === String(stickerSet._id) && typeof selected === 'object') selected.emojiSuffix = emoji
  }
  await ctx.answerCbQuery(ctx.i18n.t('cmd.emoji.pack_done', { emoji }))
  return editPackMenu(ctx, stickerSet)
})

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
  emojiScreen,
  parseOrigin,
  isOwner,
  actions,
  catalogRemovedScreen,
  CATALOG_MIN_STICKERS
}
