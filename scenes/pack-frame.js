const Scene = require('telegraf/scenes/base')
const Markup = require('telegraf/markup')
const coedit = require('../utils/coedit')
const { buildPackMenu } = require('../handlers/pack-menu')
const { cancelButton, ask, answerInPlace, takeQuestion, staleToast } = require('../utils/wizard-question')
const { askOnCard } = require('../utils/scene-exit')

// The selected pack can belong to somebody else (a co-edit link, /public).
// Pack-wide settings need the "settings" right: the owner and editors.
const canEditPackSettings = (ctx, stickerSet) => coedit.allowed(ctx, stickerSet, 'settings')

const packFrame = new Scene('packFrame')

const FRAME_TYPES = ['lite', 'medium', 'rounded', 'square', 'circle']
// A pack without a shape of its own gets square stickers (utils/add-sticker.js).
const DEFAULT_FRAME = 'square'
const CURRENT_MARK = '✓ '

const frameLabel = (ctx, type) => ctx.i18n.t(`scenes.frame.types.${type}`)

// The shapes under the question, the current one marked "✓ ", and Cancel.
// One to a row: three in a row were cut on phones, and "✓ Barely rounded"
// doesn't fit two in a row in several languages either.
const frameKeyboard = (ctx, current) => {
  const button = (type) => Markup.callbackButton((type === current ? CURRENT_MARK : '') + frameLabel(ctx, type), `wiz:frame:${type}`)
  return Markup.inlineKeyboard([...FRAME_TYPES.map((type) => [button(type)]), [cancelButton(ctx)]])
}

// No pack to set the shape for: the way to pick one.
const noPack = (ctx) => ({
  text: ctx.i18n.t('cmd.emoji.no_pack_selected'),
  extra: {
    reply_markup: Markup.inlineKeyboard([
      [Markup.callbackButton(ctx.i18n.t('cmd.start.commands.packs'), 'packs:null')]
    ])
  }
})

const question = (ctx, stickerSet) => ({
  text: ctx.i18n.t('scenes.frame.select_type', {
    example: 'https://telegra.ph/file/5267f02e571399ba02b84.png'
  }),
  extra: { reply_markup: frameKeyboard(ctx, stickerSet.frameType || DEFAULT_FRAME) }
})

// The pack whose menu opened the scene (set_frame:<id>), else the selected one:
// the menu of a pack that isn't selected must not change the selected pack.
const targetPack = async (ctx) => {
  const id = ctx.scene.state?.packId
  if (!id) return ctx.session.userInfo.stickerSet
  const stickerSet = await ctx.db.StickerSet.findById(id).catch(() => null)
  return stickerSet && !stickerSet.deleted ? stickerSet : null
}

packFrame.enter(async (ctx) => {
  if (ctx.callbackQuery) await ctx.answerCbQuery().catch(() => {})
  const stickerSet = await targetPack(ctx)
  if (!stickerSet) {
    await ctx.scene.leave()
    const { text, extra } = noPack(ctx)
    return ctx.replyWithHTML(text, extra)
  }

  // From a pack card the card becomes the question; Cancel turns it back
  // (scenes/index.js).
  const { text, extra } = question(ctx, stickerSet)
  if (ctx.scene.state?.packId) return askOnCard(ctx, text, extra)
  return ask(ctx, text, extra)
})

// Asked again when something other than a tap arrives (scenes/index.js guard).
packFrame.prompt = async (ctx) => {
  const stickerSet = await targetPack(ctx)
  return stickerSet ? question(ctx, stickerSet) : null
}

// The answer takes the question's place: the pack card the scene was opened
// from, or a line with the shape chosen.
packFrame.action(new RegExp(`^wiz:frame:(${FRAME_TYPES.join('|')})$`), async (ctx) => {
  // Once: a double tap must not write twice or build the card twice.
  if (!takeQuestion(ctx)) return staleToast(ctx)
  await ctx.answerCbQuery().catch(() => {})
  const stickerSet = await targetPack(ctx)
  if (!stickerSet) {
    await ctx.scene.leave()
    const { text, extra } = noPack(ctx)
    return answerInPlace(ctx, text, extra)
  }

  if (!await canEditPackSettings(ctx, stickerSet)) {
    await ctx.scene.leave()
    return answerInPlace(ctx, ctx.i18n.t('coedit.no_rights'))
  }

  const type = ctx.match[1]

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

  // Previously a falsy `ok` left the user with no reply at all.
  if (!updateResulet.ok && !updateResulet.acknowledged) return answerInPlace(ctx, ctx.i18n.t('error.unknown'))

  const notice = ctx.i18n.t('scenes.frame.selected', { type: frameLabel(ctx, type) }).trim()
  if (!fromCard) return answerInPlace(ctx, notice)

  // Opened from the pack's card: back to it, as a rename does.
  stickerSet.frameType = type
  const { text, extra } = await buildPackMenu(ctx, stickerSet, { notice })
  return answerInPlace(ctx, text, extra)
})

module.exports = [
  packFrame
]
module.exports.frameKeyboard = frameKeyboard
