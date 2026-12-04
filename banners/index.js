// Screen helpers. Banners (a photo with the text as its caption) are gone:
// every screen is a plain HTML text message now. The names and signatures
// stay, so callers keep working; `name` is ignored.
//
// Telegram can edit a text message into a photo but not a photo into text.
// A button under an old photo banner (sent before this change) therefore
// can't be edited in place: that message is deleted and the screen is sent
// as a new text message.

const TEXT_EXTRA = { parse_mode: 'HTML', disable_web_page_preview: true }

const notModified = (err) => /message is not modified/i.test(err?.description || '')

// First-time send (from a /command or plain message trigger).
async function sendBanner (ctx, name, text = '', extra = {}) {
  return ctx.reply(text, { ...TEXT_EXTRA, ...extra })
}

// Replace the screen the tapped button belongs to.
async function editBanner (ctx, name, text = '', extra = {}) {
  const msg = ctx.callbackQuery?.message

  if (msg && !msg.photo) {
    try {
      return await ctx.editMessageText(text, {
        ...TEXT_EXTRA,
        disable_web_page_preview: extra.disable_web_page_preview ?? true,
        reply_markup: extra.reply_markup
      })
    } catch (err) {
      if (notModified(err)) return
      // Too old or otherwise not editable: send a fresh one below.
    }
  }

  // An old photo banner: drop it so the chat doesn't keep two screens.
  if (msg?.photo) await ctx.deleteMessage().catch(() => {})
  return sendBanner(ctx, name, text, extra)
}

// Pick sendBanner vs editBanner by trigger type. Use in handlers that can be
// reached both as a command and as a callback from another menu.
async function replyOrEditBanner (ctx, name, text = '', extra = {}) {
  if (ctx.callbackQuery) return editBanner(ctx, name, text, extra)
  return sendBanner(ctx, name, text, extra)
}

module.exports = { sendBanner, editBanner, replyOrEditBanner }
