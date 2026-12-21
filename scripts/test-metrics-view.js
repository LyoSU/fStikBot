// The admin's metrics screens (utils/metrics-view.js): what they add up, and
// that each fits a Telegram message with its tags closed.
const assert = require('assert')
const view = require('../utils/metrics-view')

const days = [
  { day: '2026-12-21', counts: { sticker_received: 10, sticker_added: 8, sticker_failed: 1, sticker_failed_pack_full: 1, new_step_started: 5 } },
  { day: '2026-12-20', counts: { sticker_received: 2000, sticker_added: 1900, sticker_failed: 100, sticker_failed_pack_full: 60, video_added: 90, video_failed: 10, video_failed_pack_full: 10, queue_full: 30, new_step_started: 95, new_step_type_asked: 80, new_step_type_chosen: 60, new_step_cancel_type: 5, new_step_left_type: 10, new_step_title_asked: 80, new_step_title_chosen: 75, new_step_cancel_link: 5, new_step_created: 74 } },
  { day: '2026-12-19', counts: { sticker_received: 1000 } }
]
const show = (name, data = days) => view[name](data, '2026-12-21')

const overview = show('overview')
assert.ok(overview.includes('Sent: <b>3 010</b> · <i>today 10</i>'))
assert.ok(overview.includes('▰▰▰▰▰▰▰▰▰▱ <b>95%</b> stickers'), 'not a full bar below 100%')
assert.ok(overview.includes('▰▰▰▰▰▰▰▱▱▱ <b>74%</b> /new'))
assert.ok(overview.includes('By day: <code>▅█</code>'), 'whole days only, oldest first')

const failures = show('failures')
assert.ok(failures.includes('<b>70%</b> pack is full\n<b>71</b> · <i>today 1</i>'), 'stickers and videos together')
assert.ok(failures.indexOf('pack is full') < failures.indexOf('too many files at once'), 'the biggest first')

const steps = show('steps')
assert.ok(steps.includes('Type — <b>20</b>: 5 cancelled, 10 moved on, 5 went silent'))
assert.ok(steps.includes('Title or link — <b>5</b>: 5 cancelled'), 'a link step is part of the title question')
assert.ok(steps.includes('Copying a pack by step</b>\n<i>No data yet.</i>'))

const counters = show('counters')
assert.ok(counters.includes('sticker_received — 3 010 · today 10') && !counters.includes('new_step_'))

const many = [{ day: '2026-12-21', counts: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`sticker_failed_some_reason_${i}`, 1234567])) }]
for (const name of Object.keys(view)) {
  for (const data of [days, many, []]) {
    const text = show(name, data)
    assert.ok(text.replace(/<[^>]*>/g, '').length <= 4096, `${name} fits a message`)
    assert.strictEqual((text.match(/<\w[^>]*>/g) || []).length, (text.match(/<\/\w+>/g) || []).length, `${name}: tags closed`)
    assert.ok(!/NaN|undefined/.test(text), name)
  }
}
assert.ok(/and \d+ more/.test(show('counters', many)))

console.log('metrics view test OK')
