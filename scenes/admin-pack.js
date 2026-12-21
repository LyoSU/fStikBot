const Markup = require('telegraf/markup')
const Scene = require('telegraf/scenes/base')
const { escapeHTML } = require('../utils')
const { isRateLimitError, getRetryAfter } = require('../utils/retry-api')
const { matchTelegramErrorReason } = require('../utils/telegram-error')

// The sticker is not in the set any more: what the delete was for is done.
const isStickerGone = (error) => matchTelegramErrorReason(error) === 'sticker_not_in_set' ||
  /STICKERSET_NOT_MODIFIED/i.test(error?.description || error?.message || '')

/**
 * Empty a pack in Telegram and bring the database in line with what was
 * really removed: the pack is marked deleted only once nothing is left in it.
 * Used by the bulk delete too.
 *
 * @param {string} name the pack's short name
 * @returns {Promise<{total: number, removed: number, done: boolean, left: Object[], retryAfter?: number|null}>}
 *   `left`: the stickers still there; `retryAfter` is set (null when Telegram
 *   gave no time) only when a rate limit stopped the removal
 */
const removePack = async (ctx, name) => {
  const { stickers } = await ctx.telegram.getStickerSet(name)
  const removed = []
  const left = []
  let limit = {}

  for (const [index, sticker] of stickers.entries()) {
    try {
      await ctx.telegram.deleteStickerFromSet(sticker.file_id)
    } catch (error) {
      if (isRateLimitError(error)) {
        // Every call after this one would be refused as well.
        limit = { retryAfter: getRetryAfter(error) }
        left.push(...stickers.slice(index))
        break
      }
      if (!isStickerGone(error)) {
        console.error(`admin-pack: could not delete a sticker of ${name}:`, error.description || error.message)
        left.push(sticker)
        continue
      }
    }
    removed.push(sticker.file_unique_id)
  }

  const done = left.length === 0
  const pack = done
    // Otherwise the emptied pack stayed listed in the owner's /packs and the catalog.
    ? await ctx.db.StickerSet.findOneAndUpdate({ name }, { $set: { deleted: true } })
    : await ctx.db.StickerSet.findOne({ name })

  // Only this pack's rows: the same file can have a row in another pack.
  if (pack && (done || removed.length)) {
    await ctx.db.Sticker.updateMany(
      { stickerSet: pack._id, deleted: { $ne: true }, ...(done ? {} : { fileUniqueId: { $in: removed } }) },
      { $set: { deleted: true, deletedAt: new Date() } }
    )
  }

  return { total: stickers.length, removed: removed.length, done, left, ...limit }
}

/** Why a removal stopped early, as a sentence; empty when no limit did it. */
const limitNote = ({ retryAfter }) => {
  if (retryAfter === undefined) return ''
  return ` Telegram's rate limit stopped it, try again ${retryAfter ? `in ${retryAfter} s` : 'later'}.`
}

/** A tap under a message that is not the live question any more. */
const staleTap = async (ctx) => {
  await ctx.answerCbQuery('This button is out of date, use the latest message.').catch(() => {})
  return ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {})
}

const adminPackFind = new Scene('adminPackFind')

adminPackFind.enter(async (ctx) => {
  const welcomeText = `
<b>Welcome to the Admin Sticker Pack Management!</b>

To manage a sticker pack or custom emoji set, please send me:
• A sticker from the pack
• A custom emoji from the set
• The pack's share URL (e.g., https://t.me/addstickers/packname or https://t.me/addemoji/setname)
• Or simply the pack/set name

I'll help you view, edit, or remove the pack/set.
  `

  const replyMarkup = Markup.inlineKeyboard([
    [Markup.callbackButton('🏠 Back to Admin Menu', 'admin:menu')]
  ])

  await ctx.replyWithHTML(welcomeText, {
    reply_markup: replyMarkup
  }).catch(() => {})
})

// 'custom_emoji' is not a telegraf updateSubType — a custom emoji arrives as a
// text message carrying a custom_emoji entity, so that branch never ran.
adminPackFind.on(['sticker', 'text'], async (ctx) => {
  const { sticker, text, entities } = ctx.message
  let packName

  const customEmoji = entities && entities.find((e) => e.type === 'custom_emoji')

  if (sticker) {
    packName = sticker.set_name
  } else if (customEmoji) {
    const emojiStickers = await ctx.telegram.callApi('getCustomEmojiStickers', {
      custom_emoji_ids: [customEmoji.custom_emoji_id]
    }).catch(() => null)

    packName = emojiStickers && emojiStickers[0] && emojiStickers[0].set_name
  } else if (text) {
    const urlMatch = text.match(/(?:addstickers|addemoji)\/(.+)/)
    if (urlMatch) {
      packName = urlMatch[1]
    } else {
      packName = text.trim()
    }
  }

  if (!packName) {
    return ctx.replyWithHTML('❌ Invalid input. Please send a sticker, custom emoji, pack URL, or pack name.')
  }

  let stickerSet
  try {
    stickerSet = await ctx.telegram.getStickerSet(packName)
  } catch (firstErr) {
    // Pack not found as a sticker set — try emoji set lookup before giving up.
    try {
      const customEmojiStickers = await ctx.telegram.getCustomEmojiStickers([packName.split('_')[0]])
      if (customEmojiStickers?.length > 0) {
        stickerSet = {
          name: packName,
          title: 'Custom Emoji Set',
          is_emoji: true,
          stickers: customEmojiStickers
        }
      }
    } catch (secondErr) {
      console.error('admin-pack: emoji set lookup failed:', secondErr.message)
    }
  }

  if (!stickerSet) {
    return ctx.replyWithHTML(`❌ Pack/emoji set <code>${escapeHTML(packName)}</code> not found. Check the name and try again.`)
  }

  if (!packName.endsWith(`_by_${ctx.options.username}`)) {
    return ctx.replyWithHTML('⚠️ This pack/set is not managed by this bot. You can only manage packs/sets created with this bot.')
  }

  let info
  try {
    info = await ctx.db.StickerSet.findOne({ name: packName })
  } catch (dbErr) {
    console.error('admin-pack: DB lookup failed:', dbErr.message)
    return ctx.replyWithHTML('❌ Database error while fetching pack info. Try again later.')
  }

  ctx.session.admin = { editPack: stickerSet, info }
  await ctx.scene.enter('adminPackEdit')
})

const adminPackEdit = new Scene('adminPackEdit')

adminPackEdit.enter(async (ctx) => {
  const admin = ctx.session.admin
  const { editPack, info } = admin || {}

  if (!editPack) {
    return ctx.scene.enter('adminPackFind')
  }

  const packOwner = await ctx.db.User.findById(info?.owner)
  const resultText = `
<b>${editPack.is_emoji ? 'Custom Emoji Set' : 'Sticker Pack'} Details:</b>

📦 Name: <code>${escapeHTML(editPack.name)}</code>
🏷 Title: ${escapeHTML(editPack.title)}
👤 Owner: <a href="tg://user?id=${packOwner?.telegram_id}">${escapeHTML(packOwner?.first_name)}</a>
🖼 ${editPack.is_emoji ? 'Emojis' : 'Stickers'}: ${editPack.stickers.length}

What would you like to do with this ${editPack.is_emoji ? 'set' : 'pack'}?
  `

  const replyMarkup = Markup.inlineKeyboard([
    [
      Markup.callbackButton('🔄 Change Owner', 'admin:pack:edit:change_owner'),
      Markup.callbackButton('🗑 Remove', 'admin:pack:edit:remove')
    ],
    [Markup.callbackButton('🔙 Back to Search', 'admin:pack:find')]
  ])

  const card = await ctx.replyWithHTML(resultText, { reply_markup: replyMarkup }).catch(() => null)
  admin.cardId = card?.message_id
})

// The buttons carry no pack: under an older card they would act on the pack
// opened last ("Yes, remove" asked about pack A removed pack B). Only the live
// card's work. The handler gets that card's pack, read before any await, so
// opening another one meanwhile doesn't change what is acted on.
const onCardTap = (action, handler) => {
  adminPackEdit.action(`admin:pack:edit:${action}`, async (ctx) => {
    const admin = ctx.session.admin
    if (!admin?.cardId || ctx.callbackQuery.message?.message_id !== admin.cardId) return staleTap(ctx)
    return handler(ctx, admin)
  })
}

// Whether the admin is still at this pack after a long await.
const stillAt = (ctx, admin) => ctx.session.admin === admin && ctx.scene.current?.id === 'adminPackEdit'

onCardTap('change_owner', async (ctx, { editPack }) => {
  ctx.scene.state.awaitingNewOwner = true
  await ctx.answerCbQuery().catch(() => {})
  await ctx.replyWithHTML(`👤 To change the owner of "${escapeHTML(editPack.title)}" (<code>${escapeHTML(editPack.name)}</code>), please send me the Telegram ID of the new owner.`)
})

adminPackEdit.on('text', async (ctx) => {
  if (ctx.scene.state.awaitingNewOwner) {
    // Before any await: the pack the prompt named.
    const admin = ctx.session.admin
    const { info } = admin || {}
    const newOwnerId = ctx.message.text.trim()
    const newOwner = await ctx.db.User.findOne({ telegram_id: newOwnerId })

    if (!newOwner) {
      return ctx.replyWithHTML('❌ User not found. Please check the ID and try again.')
    }

    // The pack exists in Telegram but has no row in our DB (third-party pack) —
    // there is nothing to reassign, and info.save() threw a TypeError.
    if (!info) {
      ctx.scene.state.awaitingNewOwner = false
      return ctx.replyWithHTML('❌ This pack has no record in the database, so its owner cannot be changed.')
    }

    info.owner = newOwner._id
    await info.save()

    await ctx.replyWithHTML(`✅ ${info.is_emoji ? 'Set' : 'Pack'} owner has been changed to <a href="tg://user?id=${newOwner.telegram_id}">${escapeHTML(newOwner.first_name)}</a>`)
    if (!stillAt(ctx, admin)) return
    ctx.scene.state.awaitingNewOwner = false
    return ctx.scene.reenter()
  }
})

onCardTap('remove', async (ctx, { editPack }) => {
  const confirmText = `
⚠️ <b>Warning: ${editPack.is_emoji ? 'Custom Emoji Set' : 'Sticker Pack'} Removal</b>

You are about to remove the ${editPack.is_emoji ? 'set' : 'pack'} "${escapeHTML(editPack.title)}".
This action cannot be undone.

Are you sure you want to proceed?
  `

  const replyMarkup = Markup.inlineKeyboard([
    [
      Markup.callbackButton('✅ Yes, remove', 'admin:pack:edit:remove:confirm'),
      Markup.callbackButton('❌ No, cancel', 'admin:pack:edit:remove:cancel')
    ]
  ])

  await ctx.editMessageText(confirmText, {
    parse_mode: 'HTML',
    reply_markup: replyMarkup
  }).catch(() => {})
})

onCardTap('remove:confirm', async (ctx, admin) => {
  const { editPack } = admin
  const title = escapeHTML(editPack.title)
  // Taken before any await: a second tap finds no live card.
  admin.cardId = null

  // Answer before the per-sticker loop: a big pack outlives the callback
  // query, and the button just spun until then.
  await ctx.answerCbQuery('⏳ Removing…').catch(() => {})
  await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {})

  try {
    const result = await removePack(ctx, editPack.name)

    if (result.done) {
      await ctx.replyWithHTML(`✅ The ${editPack.is_emoji ? 'custom emoji set' : 'sticker pack'} "${title}" has been removed.`)
      return stillAt(ctx, admin) ? ctx.scene.enter('adminPackFind') : undefined
    }

    editPack.stickers = result.left
    await ctx.replyWithHTML(`⚠️ "${title}": ${result.removed} of ${result.total} removed. The rest is still in Telegram, so the pack stays listed.${limitNote(result)}`)
  } catch (error) {
    console.error('Error removing sticker pack or custom emoji set:', error)
    await ctx.replyWithHTML(`❌ An error occurred while removing "${title}". Please try again later.`)
  }

  // A fresh card to try again from.
  if (stillAt(ctx, admin)) return ctx.scene.reenter()
})

onCardTap('remove:cancel', async (ctx, admin) => {
  admin.cardId = null
  await ctx.answerCbQuery('Operation cancelled').catch(() => {})
  await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {})
  if (stillAt(ctx, admin)) return ctx.scene.reenter()
})

adminPackEdit.action('admin:pack:find', async (ctx) => {
  await ctx.answerCbQuery()
  return ctx.scene.enter('adminPackFind')
})

module.exports = [
  adminPackFind,
  adminPackEdit
]
module.exports.removePack = removePack
module.exports.limitNote = limitNote
module.exports.staleTap = staleTap
