const Scene = require('telegraf/scenes/base')
const Markup = require('telegraf/markup')
const coedit = require('../utils/coedit')
const { buildPackMenu } = require('../handlers/pack-menu')

// The selected pack can belong to somebody else (a co-edit link, /public).
// Pack-wide settings need the "settings" right: the owner and editors.
const canEditPackSettings = (ctx, stickerSet) => coedit.allowed(ctx, stickerSet, 'settings')

const packFrame = new Scene('packFrame')

const FRAME_TYPES = ['lite', 'medium', 'rounded', 'square', 'circle']
// A pack without a shape of its own gets square stickers (utils/add-sticker.js).
const DEFAULT_FRAME = 'square'
const CURRENT_MARK = '✓ '

const frameLabel = (ctx, type) => ctx.i18n.t(`scenes.frame.types.${type}`)

// The shape a button stands for; the current one carries a "✓ " mark.
const frameOf = (ctx, text) => {
  const label = (text || '').startsWith(CURRENT_MARK) ? text.slice(CURRENT_MARK.length) : text
  return FRAME_TYPES.find((type) => frameLabel(ctx, type) === label) || null
}

// The pack whose menu opened the scene (set_frame:<id>), else the selected one:
// the menu of a pack that isn't selected must not change the selected pack.
const targetPack = async (ctx) => {
  const id = ctx.scene.state?.packId
  if (!id) return ctx.session.userInfo.stickerSet
  const stickerSet = await ctx.db.StickerSet.findById(id).catch(() => null)
  return stickerSet && !stickerSet.deleted ? stickerSet : null
}

packFrame.enter(async (ctx) => {
  const stickerSet = await targetPack(ctx)
  if (!stickerSet) {
    await ctx.scene.leave()
    return ctx.replyWithHTML(ctx.i18n.t('cmd.emoji.no_pack_selected'), {
      reply_markup: {
        remove_keyboard: true
      }
    })
  }

  const current = stickerSet.frameType || DEFAULT_FRAME
  const button = (type) => (type === current ? CURRENT_MARK : '') + frameLabel(ctx, type)

  await ctx.replyWithHTML(ctx.i18n.t('scenes.frame.select_type', {
    example: 'https://telegra.ph/file/5267f02e571399ba02b84.png'
  }), {
    reply_markup: Markup.keyboard([
      FRAME_TYPES.slice(0, 3).map(button),
      FRAME_TYPES.slice(3).map(button),
      [{ text: ctx.i18n.t('scenes.btn.cancel') }]
    ]).resize()
  })
})

packFrame.hears((text, ctx) => frameOf(ctx, text), async (ctx) => {
  const stickerSet = await targetPack(ctx)
  if (!stickerSet) {
    await ctx.scene.leave()
    return ctx.replyWithHTML(ctx.i18n.t('cmd.emoji.no_pack_selected'), {
      reply_markup: {
        remove_keyboard: true
      }
    })
  }

  if (!await canEditPackSettings(ctx, stickerSet)) {
    await ctx.scene.leave()
    return ctx.replyWithHTML(ctx.i18n.t('coedit.no_rights'), {
      reply_markup: {
        remove_keyboard: true
      }
    })
  }

  const type = frameOf(ctx, ctx.message.text)

  const updateResulet = await ctx.db.StickerSet.updateOne({
    _id: stickerSet._id
  }, {
    $set: {
      frameType: type
    }
  })

  const selected = ctx.session.userInfo.stickerSet
  if (selected && String(selected._id) === String(stickerSet._id)) selected.frameType = type

  const fromCard = !!ctx.scene.state?.packId
  await ctx.scene.leave()

  if ((updateResulet.ok || updateResulet.acknowledged) && fromCard) {
    // Opened from the pack's card: back to it, as a rename does.
    stickerSet.frameType = type
    const { text, extra } = await buildPackMenu(ctx, stickerSet, {
      notice: ctx.i18n.t('scenes.frame.selected', { type: frameLabel(ctx, type) }).trim()
    })
    // One message does both: sent with the reply keyboard removed, then given
    // the card's buttons.
    const message = await ctx.replyWithHTML(text, {
      disable_web_page_preview: true,
      reply_markup: { remove_keyboard: true }
    })
    await ctx.telegram.editMessageReplyMarkup(message.chat.id, message.message_id, null, extra.reply_markup)
      .catch(() => {})
    return message
  }

  if (updateResulet.ok || updateResulet.acknowledged) {
    await ctx.replyWithHTML(ctx.i18n.t('scenes.frame.selected', {
      type: ctx.i18n.t(`scenes.frame.types.${type}`)
    }), {
      reply_markup: {
        remove_keyboard: true
      }
    })
  } else {
    // Previously a falsy `ok` left the user staring at the frame keyboard with
    // no reply at all.
    await ctx.replyWithHTML(ctx.i18n.t('error.unknown'), {
      reply_markup: {
        remove_keyboard: true
      }
    })
  }
})

module.exports = [
  packFrame
]
module.exports.frameOf = frameOf
