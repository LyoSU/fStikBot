const assert = require('assert')
const { localeSwitch } = require('../utils/locale-switch')

assert.strictEqual(localeSwitch({ locale: 'ru' }, 'uk'), 'uk')
assert.strictEqual(localeSwitch({ locale: 'en' }, 'fa'), 'fa')
assert.strictEqual(localeSwitch({ locale: 'en' }, 'fa-IR'), 'fa')
// A language picked in /lang stays.
assert.strictEqual(localeSwitch({ locale: 'ru', localeChosen: true }, 'uk'), null)
assert.strictEqual(localeSwitch({ locale: 'en', localeChosen: true }, 'fa'), null)
// Everyone else stays too.
assert.strictEqual(localeSwitch({ locale: 'ru' }, 'fa'), null)
assert.strictEqual(localeSwitch({ locale: 'en' }, 'uk'), null)
assert.strictEqual(localeSwitch({ locale: 'fa' }, 'fa'), null)
assert.strictEqual(localeSwitch({ locale: 'en' }, 'de'), null)
assert.strictEqual(localeSwitch({ locale: 'en' }, undefined), null)
assert.strictEqual(localeSwitch(undefined, 'fa'), null)

console.log('locale-switch OK')
