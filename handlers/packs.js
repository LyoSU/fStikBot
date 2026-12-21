const Markup = require('telegraf/markup')
const { sendBanner, editBanner } = require('../banners')
const { editPackMenu, isOwner, parseOrigin } = require('./pack-menu')
const { flushPendingStickers } = require('./sticker')
const coedit = require('../utils/coedit')
const stripBotSuffix = require('../utils/strip-bot-suffix')
const { width, roomFor } = require('../utils/button-width')

const PAGE_SIZE = 10

// The title without the bot's suffix, also when it came with stray spaces
// around it ("Cats ::@fStikBot ", from copies and old renames).
const listTitle = (title) => stripBotSuffix(String(title || '').replace(/\s*::\s*@\w+\s*$/, ''))
const PACK_TYPES = ['regular', 'custom_emoji', 'inline']
// Tabs also include packs other people shared with the user.
const VIEW_TYPES = [...PACK_TYPES, 'shared']

const typeFilter = (packType) => {
  if (packType === 'inline') return { inline: true }
  return {
    inline: { $ne: true },
    packType: packType === 'regular' ? { $in: ['regular', null] } : packType
  }
}

const selectedType = (userInfo) => {
  if (userInfo.stickerSet?.inline) return 'inline'
  return userInfo.stickerSet?.packType || 'regular'
}

// Which list to show, from the button that was pressed:
//   packs:type:<type>                  a tab
//   packs:list:<type>:<page>           a page of a tab
//   packs:hidden:<type>:<page>         hidden packs of a tab
//   packs:<page> / packs:null          older messages — the selected pack's tab
// The tab and page travel in the button. Switching tabs used to select that
// tab's newest pack (or none), so just looking at "Emoji" made the next photo
// fail with "no pack selected".
const parseView = (ctx) => {
  const view = { packType: selectedType(ctx.session.userInfo), page: 0, hidden: false }
  if (ctx.state.type) view.packType = ctx.state.type

  const data = ctx.callbackQuery?.data || ''
  const [, kind, type, page] = data.split(':')

  if (kind === 'type' || kind === 'list' || kind === 'hidden') {
    if (VIEW_TYPES.includes(type)) view.packType = type
    view.page = Math.max(0, parseInt(page, 10) || 0)
    view.hidden = kind === 'hidden'
  } else if (data.startsWith('packs:')) {
    view.page = Math.max(0, parseInt(kind, 10) || 0)
  }

  return view
}

// The inline pack is created on first visit to the inline tab.
const ensureInlinePack = async (ctx) => {
  const { userInfo } = ctx.session
  const existing = await ctx.db.StickerSet.findOne({ owner: userInfo.id, inline: true, deleted: { $ne: true } })
  if (existing) return existing

  return ctx.db.StickerSet.newSet({
    owner: userInfo.id,
    ownerTelegramId: ctx.from.id,
    name: 'inline_' + ctx.from.id,
    title: ctx.i18n.t('cmd.packs.inline_title'),
    emojiSuffix: '💫',
    create: true,
    inline: true
  })
}

const packCount = async (ctx, view, query, pageSize) => {
  const { userInfo } = ctx.session
  // Cached on the user document; counted (and cached) when missing.
  let total = userInfo.packsCount?.[view.packType] ?? 0
  if (total === 0 && pageSize > 0) {
    total = await ctx.db.StickerSet.countDocuments(query)
    if (!userInfo.packsCount) userInfo.packsCount = {}
    userInfo.packsCount[view.packType] = total
    ctx.db.User.updateOne({ _id: userInfo._id }, { $set: { [`packsCount.${view.packType}`]: total } }).catch(() => {})
  }
  return total
}

async function renderList (ctx, view) {
  const { userInfo } = ctx.session
  const t = (key) => ctx.i18n.t(key)

  const shared = view.packType === 'shared'
  const query = shared
    ? { 'editors.user': userInfo._id, create: true, deleted: { $ne: true } }
    // Deleted packs keep their row (deleted: true) and used to stay listed.
    : { owner: userInfo.id, create: true, deleted: { $ne: true }, hide: view.hidden ? true : { $ne: true }, ...typeFilter(view.packType) }

  // The selected pack (where new stickers go) is pinned first in its tab. It
  // is looked up with the list's own query, so it is pinned only where it
  // would be listed anyway, and left out of the pages, so it isn't counted
  // twice: page 1 holds it and PAGE_SIZE - 1 others.
  const selectedId = String(userInfo.stickerSet?._id || userInfo.stickerSet || '')
  const pinned = !view.hidden && /^[0-9a-f]{24}$/.test(selectedId)
    ? await ctx.db.StickerSet.findOne({ ...query, _id: selectedId }).lean()
    : null
  const listQuery = pinned ? { ...query, _id: { $ne: pinned._id } } : query
  const skip = pinned ? Math.max(0, view.page * PAGE_SIZE - 1) : view.page * PAGE_SIZE
  const size = pinned && view.page === 0 ? PAGE_SIZE - 1 : PAGE_SIZE

  // limit+1 tells whether there is a next page without a count query.
  const stickerSets = await ctx.db.StickerSet.find(listQuery)
    .sort({ updatedAt: -1 })
    .skip(skip)
    .limit(size + 1)
    .lean()

  const hasNextPage = stickerSets.length > size
  if (hasNextPage) stickerSets.pop()
  if (pinned && view.page === 0) stickerSets.unshift(pinned)

  if (view.packType === 'inline' && !view.hidden && view.page === 0 && stickerSets.length === 0) {
    const inlineSet = await ensureInlinePack(ctx)
    if (inlineSet.hide !== true) stickerSets.push(inlineSet)
  }

  const keyboard = []
  let text

  if (view.hidden) {
    text = t(stickerSets.length > 0 ? 'cmd.packs.hidden_info' : 'cmd.packs.hidden_empty')
  } else if (stickerSets.length > 0) {
    const total = shared ? await ctx.db.StickerSet.countDocuments(query) : await packCount(ctx, view, query, stickerSets.length)
    text = t('cmd.packs.info')
    // In words: "1/3 (27)" read like a code.
    if (total > PAGE_SIZE) {
      text += '<i>' + ctx.i18n.t('cmd.packs.page', { total, page: view.page + 1, pages: Math.ceil(total / PAGE_SIZE) }) + '</i>\n'
    }
  } else {
    // "No packs yet, send a photo" only when it's true: another tab may have
    // packs, and the photo would go to the selected one.
    text = t(view.packType === 'regular' && !selectedId ? 'cmd.packs.empty' : 'cmd.packs.empty_tab')
  }

  // Tabs above the list, pages under it.
  if (!view.hidden) {
    const hasShared = shared || await ctx.db.StickerSet.exists({ 'editors.user': userInfo._id, deleted: { $ne: true } })
    const tabs = [...PACK_TYPES, hasShared && 'shared'].filter(Boolean).map((type) => Markup.callbackButton(
      // A dot, not "✓": the check marks the selected pack in the list.
      (view.packType === type ? '• ' : '') + t(`cmd.packs.types.${type}`),
      `packs:type:${type}`
    ))
    // Four tabs in one row were cut off on a phone: two rows of two. Three
    // share a row only where every label fits a third of it with the dot
    // ("• ステッカー" does not), so the layout stays put from tab to tab.
    const fits = tabs.every((tab) => width('• ' + tab.text.replace(/^• /, '')) <= roomFor(tabs.length))
    if (tabs.length > 3 || !fits) keyboard.push(tabs.slice(0, 2), tabs.slice(2))
    else keyboard.push(tabs)
  }

  const listKind = view.hidden ? 'hidden' : 'list'
  for (const pack of stickerSets) {
    const mark = String(pack._id) === selectedId ? '✓ ' : ''
    // The list the pack is opened from rides along, so the menu's "back"
    // returns to the same tab and page (at most 57 bytes of the 64 allowed).
    keyboard.push([Markup.callbackButton(mark + listTitle(pack.title), `set_pack:${pack._id}:${listKind}:${view.packType}:${view.page}`)])
  }

  if (view.packType === 'inline' && !view.hidden) {
    const gif = userInfo.inlineType === 'gif'
    keyboard.push([Markup.callbackButton((gif ? '✓ ' : '') + t('cmd.packs.gif_search'), 'set_pack:gif')])
    // GIF search is used from the inline query: one tap to a chat with it.
    if (gif) keyboard.push([Markup.switchToChatButton(t('callback.pack.btn.send_to_chat'), '')])
  }

  const pagination = []
  if (view.page > 0) pagination.push(Markup.callbackButton(`‹ ${view.page}`, `packs:${listKind}:${view.packType}:${view.page - 1}`))
  if (hasNextPage) pagination.push(Markup.callbackButton(`${view.page + 2} ›`, `packs:${listKind}:${view.packType}:${view.page + 1}`))
  if (pagination.length) keyboard.push(pagination)

  if (view.hidden) {
    keyboard.push([Markup.callbackButton(ctx.i18n.t('cmd.guide.btn.back'), `packs:list:${view.packType}:0`)])
  } else {
    const hasHidden = !shared && await ctx.db.StickerSet.exists({ owner: userInfo.id, create: true, deleted: { $ne: true }, hide: true, ...typeFilter(view.packType) })
    // Only one inline pack per user — its name is fixed, a second would wipe it.
    const canCreate = !['inline', 'shared'].includes(view.packType)
    keyboard.push([
      canCreate && Markup.callbackButton(t('cmd.start.btn.new'), `new_pack:${view.packType}`),
      hasHidden && Markup.callbackButton(t('cmd.packs.hidden_btn'), `packs:hidden:${view.packType}:0`)
    ].filter(Boolean))
  }

  const extra = { reply_markup: Markup.inlineKeyboard(keyboard.filter((row) => row.length > 0)) }

  if (ctx.callbackQuery) return editBanner(ctx, 'packs', text, extra)
  return sendBanner(ctx, 'packs', text, {
    ...extra,
    reply_to_message_id: ctx.message?.message_id,
    allow_sending_without_reply: true
  })
}

// set_pack:<id>[:origin] — open a pack from the list. A visible pack is
// selected (new stickers go there); a hidden one just shows its
// restore/delete menu. The menu replaces the list in the same message: a new
// message per pack left a trail of menus, and the list above was redrawn on
// page 1.
async function openPack (ctx) {
  const { userInfo } = ctx.session
  const [id, ...origin] = String(ctx.match[2] || '').split(':')

  if (id === 'gif') {
    userInfo.inlineType = 'gif'
    if (userInfo.stickerSet?.inline) userInfo.stickerSet = null
    userInfo.inlineStickerSet = null
    await ctx.answerCbQuery(ctx.i18n.t('cmd.packs.gif_on'))
    return renderList(ctx, { packType: 'inline', page: 0, hidden: false })
  }

  const stickerSet = await ctx.db.StickerSet.findById(id).catch(() => null)
  if (!stickerSet || stickerSet.deleted) {
    return ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.not_found'))
  }
  const owner = isOwner(ctx, stickerSet)
  if (!owner && !await coedit.allowed(ctx, stickerSet, 'add')) {
    return ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.not_owner'))
  }

  await ctx.answerCbQuery()

  if (stickerSet.hide !== true || !owner) {
    if (owner) {
      stickerSet.updatedAt = new Date()
      await ctx.db.StickerSet.updateOne({ _id: stickerSet._id }, { updatedAt: stickerSet.updatedAt })
    }

    if (stickerSet.inline) {
      userInfo.inlineType = 'packs'
      userInfo.inlineStickerSet = stickerSet
    }
    userInfo.stickerSet = stickerSet
  }

  const back = parseOrigin(origin)
  if (back) ctx.session.packOrigin = { id: String(stickerSet._id), back }
  await editPackMenu(ctx, stickerSet, { back })

  if (stickerSet.hide !== true || !owner) flushPendingStickers(ctx, stickerSet)
}

module.exports = async (ctx) => {
  if (ctx.chat.type !== 'private') {
    return ctx.replyWithHTML(ctx.i18n.t('cmd.packs.select_group_pack_info'), {
      reply_markup: Markup.inlineKeyboard([
        Markup.switchToCurrentChatButton(ctx.i18n.t('cmd.packs.select_group_pack'), 'select_group_pack')
      ]),
      reply_to_message_id: ctx.message?.message_id,
      allow_sending_without_reply: true
    })
  }

  if (!ctx.session.userInfo) ctx.session.userInfo = await ctx.db.User.getData(ctx.from)

  if (ctx.callbackQuery && ctx.match?.[1] === 'set_pack') return openPack(ctx)

  return renderList(ctx, parseView(ctx))
}
