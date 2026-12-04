const Scene = require('telegraf/scenes/base')
const Markup = require('telegraf/markup')
const {
  match
} = require('telegraf-i18n')
const coedit = require('../utils/coedit')

// The selected pack can belong to somebody else (a co-edit link, /public).
// Pack-wide settings need the "settings" right: the owner and editors.
const canEditPackSettings = (ctx, stickerSet) => coedit.allowed(ctx, stickerSet, 'settings')

const packFrame = new Scene('packFrame')

// The pack whose menu opened the scene (set_frame:<id>), else the selected one:
// the menu of a pack that isn't selected must not change the selected pack.
const targetPack = async (ctx) => {
  const id = ctx.scene.state?.packId
  if (!id) return ctx.session.userInfo.stickerSet
  const stickerSet = await ctx.db.StickerSet.findById(id).catch(() => null)
  return stickerSet && !stickerSet.deleted ? stickerSet : null
}

packFrame.enter(async (ctx) => {
  if (!await targetPack(ctx)) {
    await ctx.scene.leave()
    return ctx.replyWithHTML(ctx.i18n.t('scenes.frame.no_sticker_set'), {
      reply_markup: {
        remove_keyboard: true
      }
    })
  }

  await ctx.replyWithHTML(ctx.i18n.t('scenes.frame.select_type', {
    example: 'https://telegra.ph/file/5267f02e571399ba02b84.png'
  }), {
    reply_markup: Markup.keyboard([
      [
        ctx.i18n.t('scenes.frame.types.lite'),
        ctx.i18n.t('scenes.frame.types.medium'),
        ctx.i18n.t('scenes.frame.types.rounded')
      ],
      [
        ctx.i18n.t('scenes.frame.types.square'),
        ctx.i18n.t('scenes.frame.types.circle')
      ],
      [
        { text: ctx.i18n.t('scenes.btn.cancel'), style: 'danger' }
      ]
    ]).resize()
  })
})

packFrame.hears([
  match('scenes.frame.types.rounded'),
  match('scenes.frame.types.circle'),
  match('scenes.frame.types.square'),
  match('scenes.frame.types.lite'),
  match('scenes.frame.types.medium')
], async (ctx) => {
  const stickerSet = await targetPack(ctx)
  if (!stickerSet) {
    await ctx.scene.leave()
    return ctx.replyWithHTML(ctx.i18n.t('scenes.frame.no_sticker_set'), {
      reply_markup: {
        remove_keyboard: true
      }
    })
  }

  if (!await canEditPackSettings(ctx, stickerSet)) {
    await ctx.scene.leave()
    return ctx.replyWithHTML(ctx.i18n.t('error.access_denied'), {
      reply_markup: {
        remove_keyboard: true
      }
    })
  }

  let type

  switch (ctx.message.text) {
    case ctx.i18n.t('scenes.frame.types.rounded'):
      type = 'rounded'
      break
    case ctx.i18n.t('scenes.frame.types.circle'):
      type = 'circle'
      break
    case ctx.i18n.t('scenes.frame.types.square'):
      type = 'square'
      break
    case ctx.i18n.t('scenes.frame.types.lite'):
      type = 'lite'
      break
    case ctx.i18n.t('scenes.frame.types.medium'):
      type = 'medium'
      break
  }

  const updateResulet = await ctx.db.StickerSet.updateOne({
    _id: stickerSet._id
  }, {
    $set: {
      frameType: type
    }
  })

  const selected = ctx.session.userInfo.stickerSet
  if (selected && String(selected._id) === String(stickerSet._id)) selected.frameType = type

  await ctx.scene.leave()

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
