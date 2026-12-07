// /copy and /restore wait for a pack: a sticker sent in answer names the pack
// and is never added to the selected one; the next other step ends the wait.
// /restore lists the hidden packs. /group_settings names the group's pack.
// No network, no database.

process.env.LOG_LEVEL = 'silent'
process.env.BOT_TOKEN = process.env.BOT_TOKEN || '0:test'

const assert = require('assert')
const copyPack = require('../handlers/pack-copy')
const { rightsKeyboard, settingsText } = require('../handlers/group-settings')

let failed = 0
const test = async (name, fn) => {
  try {
    await fn()
    console.log(`  PASS  ${name}`)
  } catch (error) {
    failed++
    console.log(`  FAIL  ${name}\n        ${error.stack}`)
  }
}

const makeCtx = ({ message, callbackQuery, session = {}, hidden = [] } = {}) => {
  const calls = { replies: [], scenes: [], answers: [], deleted: 0, api: [] }
  const ctx = {
    calls,
    chat: { id: 1, type: 'private' },
    from: { id: 1 },
    message,
    callbackQuery,
    session: { userInfo: { id: 'u1', _id: 'u1' }, ...session },
    i18n: { t: (key) => key },
    replyWithHTML: async (text, extra) => { calls.replies.push({ text, extra }) },
    answerCbQuery: async () => { calls.answers.push(true) },
    deleteMessage: async () => { calls.deleted++ },
    scene: { enter: async (id, state) => { calls.scenes.push([id, state]) } },
    telegram: {
      getStickerSet: async (name) => ({ name, sticker_type: 'regular', stickers: [{ needs_repainting: false }] }),
      callApi: async (method, data) => {
        calls.api.push([method, data])
        return [{ set_name: 'emoji_pack' }]
      }
    },
    db: {
      StickerSet: {
        find: (query) => {
          calls.query = query
          const chain = { sort: () => chain, limit: () => chain, select: () => chain, lean: async () => hidden }
          return chain
        }
      }
    }
  }
  return ctx
}

;(async () => {
  console.log('pack prompt test')

  const watch = copyPack.watch(async (ctx, next) => next())

  await test('/copy asks with a Cancel button and waits', async () => {
    const ctx = makeCtx()
    await copyPack.askForPack('copy')(ctx)
    assert.strictEqual(ctx.session.packPrompt.mode, 'copy')
    assert.strictEqual(ctx.calls.replies[0].text, 'cmd.copy')
    assert.strictEqual(ctx.calls.replies[0].extra.reply_markup.inline_keyboard[0][0].callback_data, 'pack_prompt:cancel')
  })

  await test('a sticker after /copy copies its pack and is not added', async () => {
    const ctx = makeCtx({ message: { message_id: 3, sticker: { set_name: 'cats_by_x' } }, session: { packPrompt: { mode: 'copy', at: Date.now() } } })
    let passed = false
    await watch(ctx, async () => { passed = true })
    assert.strictEqual(passed, false)
    assert.strictEqual(ctx.calls.scenes[0][0], 'newPack')
    assert.strictEqual(ctx.calls.scenes[0][1].copyPack.name, 'cats_by_x')
    assert.strictEqual(ctx.session.packPrompt, null)
  })

  await test('a custom emoji after /copy copies its emoji pack', async () => {
    const ctx = makeCtx({
      message: { message_id: 3, text: 'x', entities: [{ type: 'custom_emoji', offset: 0, length: 2, custom_emoji_id: '42' }] },
      session: { packPrompt: { mode: 'copy', at: Date.now() } }
    })
    await watch(ctx, async () => { throw new Error('passed on') })
    assert.deepStrictEqual(ctx.calls.api[0], ['getCustomEmojiStickers', { custom_emoji_ids: ['42'] }])
    assert.strictEqual(ctx.calls.scenes[0][1].copyPack.name, 'emoji_pack')
  })

  await test('a sticker from no pack is answered and the wait goes on', async () => {
    const ctx = makeCtx({ message: { message_id: 3, sticker: {} }, session: { packPrompt: { mode: 'copy', at: Date.now() } } })
    await watch(ctx, async () => { throw new Error('passed on') })
    assert.strictEqual(ctx.calls.replies[0].text, 'scenes.packAbout.no_pack')
    assert.ok(ctx.session.packPrompt)
  })

  await test('a sticker after /restore goes to restore, a foreign pack to copy', async () => {
    let restored = null
    const restoreWatch = copyPack.watch(async (ctx, next) => {
      restored = ctx.match[2]
      return next()
    })
    const ctx = makeCtx({ message: { message_id: 3, sticker: { set_name: 'mine_by_x' } }, session: { packPrompt: { mode: 'restore', at: Date.now() } } })
    await restoreWatch(ctx, async () => { throw new Error('passed on') })
    assert.strictEqual(restored, 'mine_by_x')
    assert.strictEqual(ctx.calls.scenes[0][0], 'newPack')
  })

  await test('anything else ends the wait and goes on as usual', async () => {
    for (const update of [
      { message: { message_id: 3, text: '/packs', entities: [{ type: 'bot_command', offset: 0, length: 6 }] } },
      { message: { message_id: 3, photo: [{}] } },
      { callbackQuery: { data: 'set_pack:abc' } }
    ]) {
      const ctx = makeCtx({ ...update, session: { packPrompt: { mode: 'copy', at: Date.now() } } })
      let passed = false
      await watch(ctx, async () => { passed = true })
      assert.strictEqual(passed, true)
      assert.strictEqual(ctx.session.packPrompt, null)
      assert.strictEqual(ctx.calls.scenes.length, 0)
    }
  })

  await test('an old wait does not catch a sticker', async () => {
    const ctx = makeCtx({ message: { message_id: 3, sticker: { set_name: 'cats_by_x' } }, session: { packPrompt: { mode: 'copy', at: Date.now() - 6 * 60 * 1000 } } })
    let passed = false
    await watch(ctx, async () => { passed = true })
    assert.strictEqual(passed, true)
    assert.strictEqual(ctx.calls.scenes.length, 0)
  })

  await test('no wait: a sticker goes on to the pack', async () => {
    const ctx = makeCtx({ message: { message_id: 3, sticker: { set_name: 'cats_by_x' } } })
    let passed = false
    await watch(ctx, async () => { passed = true })
    assert.strictEqual(passed, true)
  })

  await test('Cancel ends the wait and takes the question away, even a stale one', async () => {
    for (const session of [{ packPrompt: { mode: 'copy', at: Date.now() } }, {}]) {
      const ctx = makeCtx({ callbackQuery: { data: 'pack_prompt:cancel' }, session })
      await watch(ctx, async () => { throw new Error('passed on') })
      assert.strictEqual(ctx.calls.answers.length, 1)
      assert.strictEqual(ctx.calls.deleted, 1)
      assert.ok(!ctx.session.packPrompt)
    }
  })

  await test('/restore lists the hidden packs as buttons', async () => {
    const ctx = makeCtx({ hidden: [{ _id: 'p1', title: 'Cats :: @fStikBot' }, { _id: 'p2', title: 'Dogs' }] })
    await copyPack.askForPack('restore')(ctx)
    assert.strictEqual(ctx.calls.query.hide, true)
    assert.strictEqual(ctx.calls.query.owner, 'u1')
    const { text, extra } = ctx.calls.replies[0]
    assert.strictEqual(text, 'cmd.restore_pick')
    const rows = extra.reply_markup.inline_keyboard
    assert.deepStrictEqual(rows.map((row) => row.map((b) => b.callback_data)), [['set_pack:p1'], ['set_pack:p2'], ['packs:0', 'pack_prompt:cancel']])
    assert.strictEqual(rows[0][0].text, 'Cats')
    assert.strictEqual(ctx.session.packPrompt.mode, 'restore')
  })

  await test('/restore with no hidden packs asks for a link or sticker', async () => {
    const ctx = makeCtx()
    await copyPack.askForPack('restore')(ctx)
    assert.strictEqual(ctx.calls.replies[0].text, 'cmd.restore')
  })

  await test('group settings name the pack and offer to open or change it', async () => {
    const ctx = { i18n: { t: (key, params) => (params?.title ? `${key}:${params.title}` : key) } }
    const pack = { name: 'cats_by_x', title: 'Cats :: @fStikBot', packType: 'regular' }
    const group = { settings: { rights: { add: 'admins', delete: 'all' } } }
    const rows = rightsKeyboard(ctx, group, pack).inline_keyboard
    assert.ok(rows[0][0].url.endsWith('cats_by_x'))
    assert.strictEqual(rows[0][1].switch_inline_query_current_chat, 'select_group_pack')
    assert.deepStrictEqual(rows.slice(1).map((row) => row[0].callback_data), ['group_rights:add', 'group_rights:delete'])
    assert.ok(settingsText(ctx, pack).startsWith('callback.group_settings.pack:Cats\n\n'))

    const bare = rightsKeyboard(ctx, group).inline_keyboard
    assert.strictEqual(bare[0].length, 1)
    assert.strictEqual(bare[0][0].switch_inline_query_current_chat, 'select_group_pack')
    assert.ok(settingsText(ctx, null).startsWith('callback.group_settings.no_pack'))
  })

  if (failed) process.exit(1)
  console.log('pack prompt test OK')
  process.exit(0)
})()
