const assert = require('assert')
const { timeAgo } = require('../utils/time-ago')

const now = Date.UTC(2026, 11, 4, 12, 0, 0)
const ago = (seconds) => new Date(now - seconds * 1000)

assert.strictEqual(timeAgo(ago(5), 'en', now), 'this minute')
assert.strictEqual(timeAgo(ago(5 * 60), 'en', now), '5 minutes ago')
assert.strictEqual(timeAgo(ago(3 * 3600), 'en', now), '3 hours ago')
assert.strictEqual(timeAgo(ago(26 * 3600), 'en', now), 'yesterday')
assert.strictEqual(timeAgo(ago(3 * 86400), 'uk', now), '3 дні тому')
assert.strictEqual(timeAgo(ago(400 * 86400), 'en', now), 'last year')
// A date in the future (clock skew) is "now", not "in 2 minutes".
assert.strictEqual(timeAgo(new Date(now + 120000), 'en', now), 'this minute')
// An unknown locale tag falls back instead of throwing.
assert.ok(timeAgo(ago(60), 'not a locale!', now).length > 0)

console.log('time-ago OK')
