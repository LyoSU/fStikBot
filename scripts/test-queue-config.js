// Unit test for utils/queues.js: Bull's subscriber notices a Redis host that
// went away without closing the connection only through TCP keepalive.

const assert = require('assert')

process.env.REDIS_HOST = '127.0.0.1'
process.env.REDIS_PORT = '6379'

const created = []
require.cache[require.resolve('bull')] = {
  exports: class FakeQueue {
    constructor (name, options) { created.push({ name, options }) }
    setMaxListeners () {}
  }
}
require('../utils/queues')

assert.deepStrictEqual(created.map((q) => q.name), ['convert', 'removebg', 'videoNote'])
for (const { name, options } of created) {
  const { keepAlive } = options.redis
  assert.ok(keepAlive > 0 && keepAlive <= 30_000, `${name}: keepAlive is ${keepAlive}`)
}
console.log('  PASS  every queue probes an idle Redis connection')
