const Scene = require('telegraf/scenes/base')
const Markup = require('telegraf/markup')
const { escapeHTML } = require('../utils')
const { removePack, limitNote, staleTap } = require('./admin-pack')

const adminPackBulkDelete = new Scene('adminPackBulkDelete')

adminPackBulkDelete.enter(async (ctx) => {
  const welcomeText = `
Bulk Delete Sticker Packs

This tool allows you to delete multiple sticker packs and custom emoji sets based on the links provided in your message.

⚠️ Warning: This action is irreversible. Use with caution.

To proceed, please send me a message containing links to the sticker packs you want to delete.
The links can be visible or hidden in the message entities.
Or click "Cancel" to go back.
  `

  const replyMarkup = Markup.inlineKeyboard([
    [Markup.callbackButton('❌ Cancel', 'admin:pack:bulk_delete:cancel')]
  ])

  await ctx.replyWithHTML(welcomeText, { reply_markup: replyMarkup })
})

adminPackBulkDelete.on('message', async (ctx) => {
  const message = ctx.message
  const entities = message.entities || message.caption_entities || []
  const text = message.text || message.caption || ''

  const links = new Set()

  // Extract links from visible text
  const visibleLinks = text.match(/https?:\/\/t\.me\/addstickers\/\w+/g) || []
  visibleLinks.forEach(link => links.add(link))

  // Extract links from entities
  entities.forEach(entity => {
    if (entity.type === 'text_link') {
      if (entity.url.startsWith('https://t.me/addstickers/')) {
        links.add(entity.url)
      }
    } else if (entity.type === 'url') {
      const url = text.slice(entity.offset, entity.offset + entity.length)
      if (url.startsWith('https://t.me/addstickers/')) {
        links.add(url)
      }
    }
  })

  if (links.size === 0) {
    return ctx.replyWithHTML('❌ No valid sticker pack links found in your message. Please try again with valid links.')
  }

  const stickerSetNames = Array.from(links).map(link => link.split('/').pop())

  const confirmText = `
Found ${stickerSetNames.length} sticker pack(s) in your message:

${stickerSetNames.map(name => `• ${escapeHTML(name)}`).join('\n')}

Are you sure you want to delete all these packs?

⚠️ This action cannot be undone!
  `

  const replyMarkup = Markup.inlineKeyboard([
    [
      Markup.callbackButton('✅ Yes, delete all', 'admin:pack:bulk_delete:confirm'),
      Markup.callbackButton('❌ No, cancel', 'admin:pack:bulk_delete:cancel')
    ]
  ])

  // The confirm carries no list: only the one under the latest list works.
  const pending = { names: stickerSetNames }
  ctx.session.bulkDelete = pending

  const question = await ctx.replyWithHTML(confirmText, { reply_markup: replyMarkup })
  pending.questionId = question?.message_id
})

adminPackBulkDelete.action('admin:pack:bulk_delete:confirm', async (ctx) => {
  const pending = ctx.session.bulkDelete
  if (!pending?.questionId || ctx.callbackQuery.message?.message_id !== pending.questionId) return staleTap(ctx)
  // Taken before any await: a second tap finds nothing to delete.
  delete ctx.session.bulkDelete

  // Answer before the loop: it can run for minutes, far past the callback query.
  await ctx.answerCbQuery('⏳ Deleting…').catch(() => {})
  await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {})

  const { names } = pending
  const problems = []
  let deletedCount = 0

  for (const [index, name] of names.entries()) {
    try {
      const result = await removePack(ctx, name)
      if (result.done) {
        deletedCount++
        continue
      }
      problems.push(`⚠️ ${escapeHTML(name)}: ${result.removed} of ${result.total} removed.${limitNote(result)}`)
      if (result.retryAfter !== undefined) {
        // The limit holds for the packs after this one too.
        const skipped = names.slice(index + 1)
        if (skipped.length) problems.push(`Not started: ${skipped.map(escapeHTML).join(', ')}`)
        break
      }
    } catch (error) {
      console.error(`Error deleting sticker set ${name}:`, error)
      problems.push(`❌ ${escapeHTML(name)}: failed`)
    }
  }

  const summary = `✅ Fully deleted: ${deletedCount} of ${names.length} pack(s)`
  await ctx.replyWithHTML([summary, ...problems].join('\n').slice(0, 4000))

  // Unless a new list was sent, or another mode entered, meanwhile.
  if (!ctx.session.bulkDelete && ctx.scene.current?.id === 'adminPackBulkDelete') return ctx.scene.leave()
})

adminPackBulkDelete.action('admin:pack:bulk_delete:cancel', async (ctx) => {
  await ctx.answerCbQuery('Operation cancelled')
  delete ctx.session.bulkDelete
  return ctx.scene.leave()
})

adminPackBulkDelete.on('callback_query', async (ctx) => {
  await ctx.answerCbQuery('Unknown action')
})

module.exports = adminPackBulkDelete
