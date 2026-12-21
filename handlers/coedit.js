const crypto = require('crypto')
const Composer = require('telegraf/composer')
const Markup = require('telegraf/markup')
const escapeHTML = require('../utils/html-escape')
const packLink = require('../utils/pack-link')
const coedit = require('../utils/coedit')
const stripBotSuffix = require('../utils/strip-bot-suffix')
const { timeAgo } = require('../utils/time-ago')

// Up to this many members are listed in the menu itself; more go behind
// "👥 Members (N)", a list with pages. 20 in the menu made it 25 rows long,
// and the 21st member could not be reached at all.
const MEMBERS_INLINE = 3
const MEMBERS_PAGE = 10
const ACTIVITY_PAGE = 15
const ROLE_ICON = { editor: '✏️', contributor: '➕' }

const generatePasscode = () => crypto.randomBytes(16).toString('hex')

const composer = new Composer()

const show = (ctx, text, keyboard) => {
  const extra = { parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: Markup.inlineKeyboard(keyboard) }
  return ctx.editMessageText(text, extra).catch(() => ctx.replyWithHTML(text, extra))
}

const coeditLink = (ctx, pack) => `t.me/${ctx.botInfo.username}?start=s_${pack.passcode}`

const memberButton = (t, pack, member) => Markup.callbackButton(`${member.name} · ${coedit.roleLabel(t, member.role)}`, `ce:u:${pack._id}:${member.user}`)

// Where a member's screen goes back to: the list it was picked from.
const membersBack = (pack) => (pack.editors || []).length > MEMBERS_INLINE ? `ce:m:${pack._id}:0` : `coedit:${pack._id}`

// The pack, if the caller owns it.
const loadOwned = async (ctx, id) => {
  const pack = await ctx.db.StickerSet.findById(id).catch(() => null)
  if (!pack || pack.deleted) {
    await ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.not_found'))
    return null
  }
  if (coedit.idOf(pack.owner) !== coedit.idOf(ctx.session.userInfo)) {
    await ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.not_owner'))
    return null
  }
  return pack
}

// A role as shown everywhere: the same word in the text and on the buttons.
const roleButtonText = (t, role) => `${ROLE_ICON[role] || ROLE_ICON.editor} ${coedit.roleLabel(t, role)}`

// Users who got in through the link before the member list existed.
const adoptLegacyEditors = async (ctx, pack) => {
  if (pack.coedit?.migrated) return

  const known = new Set((pack.editors || []).map((entry) => coedit.idOf(entry.user)))
  const legacy = await ctx.db.User.find({ stickerSet: pack._id, _id: { $ne: pack.owner } })
    .select('_id telegram_id first_name last_name username')
    .limit(200)
    .lean()

  for (const user of legacy) {
    if (known.has(String(user._id))) continue
    pack.editors.push({
      user: user._id,
      telegramId: user.telegram_id,
      name: coedit.displayName({ ...user, id: user.telegram_id }),
      role: coedit.DEFAULT_ROLE,
      addedAt: new Date()
    })
  }

  pack.coedit = { ...(pack.coedit?.toObject ? pack.coedit.toObject() : pack.coedit), migrated: true }
  await pack.save()
}

const renderMenu = async (ctx, pack, notice) => {
  const t = (key, params) => ctx.i18n.t(key, params)
  if (!pack.passcode) {
    pack.passcode = generatePasscode()
    await pack.save()
  }
  await adoptLegacyEditors(ctx, pack)

  const members = pack.editors || []
  const defaultRole = pack.coedit?.defaultRole || coedit.DEFAULT_ROLE
  // The member count and the role of new members are on the buttons below;
  // the text used to repeat both.
  const text = [
    notice,
    t('coedit.info', {
      title: escapeHTML(stripBotSuffix(pack.title)),
      link: packLink(pack)
    })
  ].filter(Boolean).join('\n\n')

  // The history button only once there is something in it.
  const hasActivity = await ctx.db.PackActivity.exists({ stickerSet: pack._id }).catch(() => false)

  const shareText = encodeURIComponent(t('coedit.share', { title: stripBotSuffix(pack.title) }))
  const keyboard = [
    [{ ...Markup.urlButton(t('coedit.btn.send'), `https://t.me/share/url?url=${coeditLink(ctx, pack)}&text=${shareText}`), style: 'primary' }],
    // The share sheet can't paste the link into another app or a pinned post.
    [{ text: t('coedit.btn.copy'), copy_text: { text: `https://${coeditLink(ctx, pack)}` } }],
    // "Taras · adds only": a bare "➕ Taras" read as "add Taras".
    ...(members.length > MEMBERS_INLINE
      ? [[Markup.callbackButton(t('coedit.btn.members', { count: members.length }), `ce:m:${pack._id}:0`)]]
      : members.map((member) => [memberButton(t, pack, member)])),
    // A row each: the role's name rides on the second one ("New: can only
    // add"), and next to the history it was cut off on a phone.
    ...(hasActivity ? [[Markup.callbackButton(t('coedit.btn.activity'), `ce:log:${pack._id}:0`)]] : []),
    [Markup.callbackButton(t('coedit.btn.default_role', { role: coedit.roleLabel(t, defaultRole) }), `ce:def:${pack._id}`)],
    [Markup.callbackButton(t('coedit.btn.reset'), `coedit:reset:${pack._id}`)],
    // Red only on the confirmation it leads to.
    ...(members.length ? [[Markup.callbackButton(t('coedit.btn.clear'), `ce:clear:${pack._id}`)]] : []),
    [Markup.callbackButton(t('coedit.btn.back'), `pack_menu:${pack._id}`)]
  ]

  return show(ctx, text, keyboard)
}

const findMember = (pack, userId) => (pack.editors || []).find((entry) => coedit.idOf(entry.user) === userId)

// What a member did in the pack, as the log keeps it (30 days). Adds close
// together are one entry with a count, so entries alone undercounted them.
const countActions = async (ctx, pack, member) => {
  const [result] = await ctx.db.PackActivity.aggregate([
    { $match: { stickerSet: pack._id, 'actor.telegramId': member.telegramId } },
    { $group: { _id: null, total: { $sum: { $ifNull: ['$count', 1] } } } }
  ]).catch(() => [])
  return result?.total || 0
}

const renderMember = async (ctx, pack, member) => {
  const t = (key, params) => ctx.i18n.t(key, params)
  const actions = await countActions(ctx, pack, member)
  const role = member.role || coedit.DEFAULT_ROLE
  const mark = (value) => (role === value ? '✓ ' : '')

  return show(ctx, t('coedit.member', {
    name: escapeHTML(member.name),
    role: coedit.roleLabel(t, role),
    date: member.addedAt ? timeAgo(member.addedAt, ctx.i18n.locale()) : '—',
    actions
  }), [
    // A row each: a role is a phrase in most languages ("adds and deletes"),
    // and two side by side were cut off on a phone.
    [Markup.callbackButton(mark('editor') + roleButtonText(t, 'editor'), `ce:r:${pack._id}:${member.user}:e`)],
    [Markup.callbackButton(mark('contributor') + roleButtonText(t, 'contributor'), `ce:r:${pack._id}:${member.user}:c`)],
    // Red only on the confirmation it leads to.
    [Markup.callbackButton(t('coedit.btn.remove'), `ce:rm:${pack._id}:${member.user}`)],
    [Markup.callbackButton(t('coedit.btn.back'), membersBack(pack))]
  ])
}

// All members, a page at a time, when there are too many for the menu.
const renderMembers = async (ctx, pack, page) => {
  const t = (key, params) => ctx.i18n.t(key, params)
  const members = pack.editors || []
  if (members.length <= MEMBERS_INLINE) return renderMenu(ctx, pack)

  const pages = Math.ceil(members.length / MEMBERS_PAGE)
  page = Math.min(Math.max(0, page), pages - 1)

  const nav = []
  // Same page buttons as /packs: the number of the page they lead to.
  if (page > 0) nav.push(Markup.callbackButton(`‹ ${page}`, `ce:m:${pack._id}:${page - 1}`))
  if (page < pages - 1) nav.push(Markup.callbackButton(`${page + 2} ›`, `ce:m:${pack._id}:${page + 1}`))

  return show(ctx, t('coedit.members', {
    title: escapeHTML(stripBotSuffix(pack.title)),
    link: packLink(pack),
    count: members.length
  }), [
    ...members.slice(page * MEMBERS_PAGE, (page + 1) * MEMBERS_PAGE).map((member) => [memberButton(t, pack, member)]),
    ...(nav.length ? [nav] : []),
    [Markup.callbackButton(t('coedit.btn.back'), `coedit:${pack._id}`)]
  ])
}

const ownerActor = (ctx) => ctx.from

// A new link: the old one stops working, members keep their access. People
// removed earlier may join again through the new one — the owner sends it.
// Asks first: the link may already be out in a chat, and it can't be revived.
composer.action(/^coedit:reset:(\w+)(:y)?$/, async (ctx) => {
  const pack = await loadOwned(ctx, ctx.match[1])
  if (!pack) return
  if (!ctx.match[2]) {
    await ctx.answerCbQuery()
    return show(ctx, ctx.i18n.t('coedit.reset_confirm'), [
      [Markup.callbackButton(ctx.i18n.t('coedit.btn.reset'), `coedit:reset:${pack._id}:y`)],
      [Markup.callbackButton(ctx.i18n.t('coedit.btn.back'), `coedit:${pack._id}`)]
    ])
  }
  pack.passcode = generatePasscode()
  coedit.forgetRemoved(pack)
  await pack.save()
  coedit.track(ctx.db, pack, ownerActor(ctx), 'reset')
  // Said in a toast: a line above the card stayed there after it was read.
  await ctx.answerCbQuery(ctx.i18n.t('coedit.reset'))
  return renderMenu(ctx, pack)
})

composer.action(/^coedit:(.+)$/, async (ctx) => {
  const pack = await loadOwned(ctx, ctx.match[1])
  if (!pack) return
  await ctx.answerCbQuery()
  return renderMenu(ctx, pack)
})

composer.action(/^ce:m:(\w+):(\d+)$/, async (ctx) => {
  const pack = await loadOwned(ctx, ctx.match[1])
  if (!pack) return
  await ctx.answerCbQuery()
  return renderMembers(ctx, pack, parseInt(ctx.match[2], 10) || 0)
})

composer.action(/^ce:u:(\w+):(\w+)$/, async (ctx) => {
  const pack = await loadOwned(ctx, ctx.match[1])
  if (!pack) return
  const member = findMember(pack, ctx.match[2])
  await ctx.answerCbQuery()
  if (!member) return renderMenu(ctx, pack)
  return renderMember(ctx, pack, member)
})

composer.action(/^ce:r:(\w+):(\w+):(e|c)$/, async (ctx) => {
  const pack = await loadOwned(ctx, ctx.match[1])
  if (!pack) return
  const member = findMember(pack, ctx.match[2])
  if (!member) {
    await ctx.answerCbQuery()
    return renderMenu(ctx, pack)
  }

  const role = ctx.match[3] === 'c' ? 'contributor' : 'editor'
  await ctx.answerCbQuery()
  if (member.role === role) return renderMember(ctx, pack, member)

  await ctx.db.StickerSet.updateOne({ _id: pack._id, 'editors.user': member.user }, { $set: { 'editors.$.role': role } })
  member.role = role
  coedit.track(ctx.db, pack, ownerActor(ctx), 'role', { target: { telegramId: member.telegramId, name: member.name }, role })
  coedit.notify(ctx.db, ctx.telegram, member.user, 'coedit.role_notice', (t) => ({
    title: escapeHTML(stripBotSuffix(pack.title)),
    role: coedit.roleLabel(t, role)
  }))
  return renderMember(ctx, pack, member)
})

// Asks first: they are told at once, and only a new link lets them back.
composer.action(/^ce:rm:(\w+):(\w+?)(:y)?$/, async (ctx) => {
  const pack = await loadOwned(ctx, ctx.match[1])
  if (!pack) return
  const member = findMember(pack, ctx.match[2])
  await ctx.answerCbQuery()
  if (member && !ctx.match[3]) {
    return show(ctx, ctx.i18n.t('coedit.remove_confirm', { name: escapeHTML(member.name), title: escapeHTML(stripBotSuffix(pack.title)) }), [
      [{ ...Markup.callbackButton(ctx.i18n.t('coedit.btn.remove'), `ce:rm:${pack._id}:${member.user}:y`), style: 'danger' }],
      [Markup.callbackButton(ctx.i18n.t('coedit.btn.back'), `ce:u:${pack._id}:${member.user}`)]
    ])
  }
  if (member) {
    // Kept out of this link: it used to let them straight back in.
    await coedit.removeMember(ctx.db, pack, member.user, { block: true })
    coedit.track(ctx.db, pack, ownerActor(ctx), 'removed', { force: true, target: { telegramId: member.telegramId, name: member.name } })
    coedit.notify(ctx.db, ctx.telegram, member.user, 'coedit.removed_notice', { title: escapeHTML(stripBotSuffix(pack.title)) })
  }
  const fresh = await ctx.db.StickerSet.findById(pack._id)
  // Back to the list the member was picked from.
  return (fresh.editors || []).length > MEMBERS_INLINE ? renderMembers(ctx, fresh, 0) : renderMenu(ctx, fresh)
})

composer.action(/^ce:def:(\w+)$/, async (ctx) => {
  const pack = await loadOwned(ctx, ctx.match[1])
  if (!pack) return
  const next = (pack.coedit?.defaultRole || coedit.DEFAULT_ROLE) === 'editor' ? 'contributor' : 'editor'
  await ctx.db.StickerSet.updateOne({ _id: pack._id }, { $set: { 'coedit.defaultRole': next } })
  await ctx.answerCbQuery(coedit.roleLabel((key) => ctx.i18n.t(key), next))
  return renderMenu(ctx, await ctx.db.StickerSet.findById(pack._id))
})

// Remove everyone — asks first, and replaces the link so nobody walks back in.
composer.action(/^ce:clear:(\w+)(:y)?$/, async (ctx) => {
  const pack = await loadOwned(ctx, ctx.match[1])
  if (!pack) return
  await ctx.answerCbQuery()

  if (!ctx.match[2]) {
    return show(ctx, ctx.i18n.t('coedit.clear_confirm', { count: (pack.editors || []).length, title: escapeHTML(stripBotSuffix(pack.title)) }), [
      [{ ...Markup.callbackButton(ctx.i18n.t('coedit.btn.clear_confirm'), `ce:clear:${pack._id}:y`), style: 'danger' }],
      [Markup.callbackButton(ctx.i18n.t('coedit.btn.back'), `coedit:${pack._id}`)]
    ])
  }

  const members = pack.editors || []
  pack.editors = []
  pack.passcode = generatePasscode()
  pack.coedit = { ...(pack.coedit?.toObject ? pack.coedit.toObject() : pack.coedit), migrated: true }
  coedit.forgetRemoved(pack)
  await pack.save()
  await ctx.db.User.updateMany({ stickerSet: pack._id, _id: { $ne: pack.owner } }, { $set: { stickerSet: null } })
  coedit.track(ctx.db, pack, ownerActor(ctx), 'clear', { force: true, count: members.length })
  for (const member of members) {
    coedit.notify(ctx.db, ctx.telegram, member.user, 'coedit.removed_notice', { title: escapeHTML(stripBotSuffix(pack.title)) })
  }
  return renderMenu(ctx, pack, ctx.i18n.t('coedit.cleared'))
})

composer.action(/^ce:log:(\w+):(\d+)$/, async (ctx) => {
  const pack = await loadOwned(ctx, ctx.match[1])
  if (!pack) return
  await ctx.answerCbQuery()

  const t = (key, params) => ctx.i18n.t(key, params)
  const page = parseInt(ctx.match[2], 10) || 0
  const entries = await ctx.db.PackActivity.find({ stickerSet: pack._id })
    .sort({ createdAt: -1 })
    .skip(page * ACTIVITY_PAGE)
    .limit(ACTIVITY_PAGE + 1)
    .lean()

  const hasMore = entries.length > ACTIVITY_PAGE
  if (hasMore) entries.pop()

  const lines = entries.map((entry) => `${escapeHTML(entry.actor?.name || '?')} — ${t(`coedit.actions.${entry.action}`, {
    count: entry.count || 1,
    target: escapeHTML(entry.target?.name || ''),
    role: entry.role ? coedit.roleLabel(t, entry.role) : ''
  })} · ${timeAgo(entry.createdAt, ctx.i18n.locale())}`)

  const nav = []
  // Same page buttons as /packs: the number of the page they lead to.
  if (page > 0) nav.push(Markup.callbackButton(`‹ ${page}`, `ce:log:${pack._id}:${page - 1}`))
  if (hasMore) nav.push(Markup.callbackButton(`${page + 2} ›`, `ce:log:${pack._id}:${page + 1}`))

  return show(ctx, t('coedit.activity', {
    title: escapeHTML(stripBotSuffix(pack.title)),
    link: packLink(pack),
    entries: lines.join('\n') || t('coedit.activity_empty')
  }), [
    ...(nav.length ? [nav] : []),
    [Markup.callbackButton(t('coedit.btn.back'), `coedit:${pack._id}`)]
  ])
})

// A member leaves on their own, after a second tap: one slip used to take the
// access away and tell the owner. ce:leave:<id> asks, ce:leave:<id>:y leaves.
composer.action(/^ce:leave:(\w+)(:y)?$/, async (ctx) => {
  const pack = await ctx.db.StickerSet.findById(ctx.match[1]).catch(() => null)
  const userId = coedit.idOf(ctx.session.userInfo)
  if (!pack || !findMember(pack, userId)) return ctx.answerCbQuery(ctx.i18n.t('callback.pack.answerCbQuer.not_found'))

  if (!ctx.match[2]) {
    await ctx.answerCbQuery()
    return show(ctx, ctx.i18n.t('coedit.leave_confirm', { title: escapeHTML(stripBotSuffix(pack.title)) }), [
      [{ ...Markup.callbackButton(ctx.i18n.t('coedit.btn.leave_confirm'), `ce:leave:${pack._id}:y`), style: 'danger' }],
      // pack_view, not pack_menu: that one is the owner's only.
      [Markup.callbackButton(ctx.i18n.t('coedit.btn.back'), `pack_view:${pack._id}`)]
    ])
  }

  await coedit.removeMember(ctx.db, pack, ctx.session.userInfo._id)
  if (coedit.idOf(ctx.session.userInfo.stickerSet) === String(pack._id)) ctx.session.userInfo.stickerSet = null
  if (coedit.idOf(ctx.session.userInfo.inlineStickerSet) === String(pack._id)) ctx.session.userInfo.inlineStickerSet = null

  coedit.track(ctx.db, pack, ctx.from, 'leave', { force: true })
  coedit.notify(ctx.db, ctx.telegram, pack.owner, 'coedit.left_notice', {
    name: escapeHTML(coedit.displayName(ctx.from)),
    title: escapeHTML(stripBotSuffix(pack.title))
  })

  await ctx.answerCbQuery()
  const extra = {
    parse_mode: 'HTML',
    reply_markup: Markup.inlineKeyboard([[Markup.callbackButton(ctx.i18n.t('cmd.start.commands.packs'), 'packs:null')]])
  }
  const text = ctx.i18n.t('coedit.left', { title: escapeHTML(stripBotSuffix(pack.title)) })
  return ctx.editMessageText(text, extra).catch(() => ctx.replyWithHTML(text, extra))
})

module.exports = composer
