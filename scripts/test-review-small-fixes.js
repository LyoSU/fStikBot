// Three small fixes from the 2026-12-09 review. No network, no DB.
//  - a callback whose handler throws is still answered (bot/middleware.js);
//  - "have no access to the user" has its own text (utils/telegram-error.js);
//  - a convert result for a deleted pack removes the progress message and
//    says the pack is gone (utils/convert-results.js): see the source check.

process.env.BOT_TOKEN = process.env.BOT_TOKEN || '1:test'
const assert = require('assert')
const fs = require('fs')
const path = require('path')
const yaml = require('js-yaml')
const { matchTelegramErrorReason, reasonKey } = require('../utils/telegram-error')

let passed = 0
let failed = 0
async function test (name, fn) {
  try {
    await fn()
    passed++
    console.log(`  PASS  ${name}`)
  } catch (error) {
    failed++
    console.log(`  FAIL  ${name}`)
    console.log(`        ${error.stack}`)
  }
}

// The chain-actions middleware, picked out of everything bot/middleware.js mounts.
const chainMiddleware = () => {
  const mounted = []
  const pass = (ctx, next) => next()
  const deps = { i18n: pass, sessionMiddleware: pass, updateUser: async () => {}, updateGroup: pass, stats: pass, retryMiddleware: () => pass }
  require('../bot/middleware')({ use: (fn) => mounted.push(fn) }, deps)
  const found = mounted.find((fn) => typeof fn === 'function' && String(fn).includes('settleCallback'))
  assert.ok(found, 'the middleware that settles callbacks is mounted')
  return found
}

const callbackCtx = () => {
  const ctx = {
    answered: 0,
    callbackQuery: { data: 'x' },
    state: {},
    session: {},
    answerCbQuery: async () => { ctx.answered++ }
  }
  return ctx
}

;(async () => {
  const chain = chainMiddleware()

  await test('a callback whose handler throws is answered, and the error goes on', async () => {
    const ctx = callbackCtx()
    await assert.rejects(chain(ctx, async () => { throw new Error('boom') }), /boom/)
    assert.strictEqual(ctx.answered, 1)
  })

  await test('a callback the handler answered is not answered again, thrown or not', async () => {
    for (const next of [async () => {}, async () => { throw new Error('boom') }]) {
      const ctx = callbackCtx()
      ctx.state.cbAnswered = true
      await chain(ctx, next).catch(() => {})
      assert.strictEqual(ctx.answered, 0)
    }
  })

  await test('a callback no handler answered is answered once; a failing answer is swallowed', async () => {
    const ctx = callbackCtx()
    await chain(ctx, async () => {})
    assert.strictEqual(ctx.answered, 1)
    const late = callbackCtx()
    late.answerCbQuery = async () => { throw new Error('query is too old') }
    await chain(late, async () => {})
  })

  await test('the owner Telegram won\'t serve has its own reason and a text in every locale', async () => {
    for (const description of ['Bad Request: have no access to the user', 'Bad Request: user not found']) {
      assert.strictEqual(matchTelegramErrorReason({ code: 400, description }), 'owner_unreachable')
    }
    assert.strictEqual(matchTelegramErrorReason({ code: 403, description: 'Forbidden: bot was blocked by the user' }), 'cannot_reach_user')
    const key = reasonKey('owner_unreachable').split('.')
    const dir = path.resolve(__dirname, '../locales')
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.yaml'))) {
      const text = key.reduce((node, part) => node?.[part], yaml.load(fs.readFileSync(path.join(dir, file), 'utf8')))
      assert.ok(typeof text === 'string' && text.length > 20, `${file} has the text`)
    }
  })

  await test('a convert result for a deleted pack removes the progress message and says the pack is gone', async () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../utils/convert-results.js'), 'utf8')
    const branch = source.slice(source.indexOf("i18nKey: 'pack_deleted'"))
    const end = branch.indexOf('return')
    assert.ok(branch.slice(0, end).includes('deleteMessage(input.chatId, input.convertingMessageId)'))
    assert.ok(branch.slice(0, end).includes("'callback.pack.answerCbQuer.not_found'"))
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
})()
