// A change to the user document survives another update of the same user
// arriving while its handler still runs. The bot's real middleware chain and
// session store; the User model is a mongoose document over one fake row.
process.env.REDIS_HOST = ''
process.env.BOT_TOKEN = process.env.BOT_TOKEN || '1:test'

const assert = require('assert')
const mongoose = require('mongoose')
const Telegraf = require('telegraf')
const { sessionMiddleware } = require('../bot/session-store')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const pass = (ctx, next) => next()

const User = mongoose.model('UserSaveTest', new mongoose.Schema({
  telegram_id: Number, first_name: String, last_name: String, username: String, locale: String, blocked: Boolean, stickerSet: String
}))
let row
let saves = 0
User.prototype.save = async function () {
  saves++
  const changed = Object.fromEntries(this.modifiedPaths().map((path) => [path, this[path]]))
  this.$__reset()
  await sleep(10)
  Object.assign(row, changed)
  return this
}
User.findOne = () => {
  const query = { populate: () => query, then: (ok, fail) => sleep(5).then(() => User.hydrate({ ...row })).then(ok, fail) }
  return query
}
User.updateOne = async () => ({})

const makeBot = (handler) => {
  const bot = new Telegraf('1:test', { handlerTimeout: 1 })
  bot.context.config = { mainAdminId: 0 }
  bot.context.db = { User }
  require('../bot/middleware')(bot, {
    i18n: (ctx, next) => { ctx.i18n = { locale () {}, languageCode: 'en', t: (key) => key }; return next() },
    sessionMiddleware: sessionMiddleware(),
    updateUser: require('../utils/user-update'),
    updateGroup: pass,
    stats: pass,
    retryMiddleware: () => pass
  })
  bot.on('text', handler)
  return bot
}

let userId = 0
const reset = () => {
  userId++
  saves = 0
  row = { _id: new mongoose.Types.ObjectId(), telegram_id: userId, first_name: 'a', last_name: '', username: 'u', locale: 'en', blocked: false, stickerSet: 'OLD' }
}
const update = (id, text) => ({
  update_id: id,
  message: { message_id: id, text, chat: { id: userId, type: 'private' }, from: { id: userId, first_name: 'a', username: 'u' } }
})

let failed = 0
const test = async (name, fn) => {
  try {
    reset()
    await fn()
    console.log(`  PASS  ${name}`)
  } catch (err) {
    failed++
    console.log(`  FAIL  ${name}\n        ${err.message}`)
  }
}

;(async () => {
  await test('a file right after picking a pack goes into the picked pack, and the pick is saved', async () => {
    let used
    const bot = makeBot(async (ctx) => {
      if (ctx.message.text === 'pick') {
        ctx.session.userInfo.stickerSet = 'NEW'
        await sleep(80) // the menu is being sent
      } else used = ctx.session.userInfo.stickerSet
    })
    const pick = bot.handleUpdate(update(1, 'pick'))
    await sleep(30)
    await Promise.all([pick, bot.handleUpdate(update(2, 'file'))])
    assert.strictEqual(used, 'NEW')
    assert.strictEqual(row.stickerSet, 'NEW')
  })

  await test('a change made after the other update took the session over is saved too', async () => {
    const bot = makeBot(async (ctx) => {
      if (ctx.message.text !== 'pick') return
      const { userInfo } = ctx.session // as handlers/pack-select.js holds it
      await sleep(50)
      userInfo.stickerSet = 'NEW'
    })
    const pick = bot.handleUpdate(update(1, 'pick'))
    await sleep(20)
    await Promise.all([pick, bot.handleUpdate(update(2, 'file'))])
    assert.strictEqual(row.stickerSet, 'NEW')
  })

  await test('an update that changes nothing saves nothing', async () => {
    const bot = makeBot(async () => {})
    await bot.handleUpdate(update(1, 'a'))
    await bot.handleUpdate(update(2, 'b'))
    assert.strictEqual(saves, 0)
  })

  if (failed) process.exit(1)
  console.log('user-save test OK')
  process.exit(0)
})()
