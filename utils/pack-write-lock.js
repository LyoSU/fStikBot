// One "add, then read the pack back" at a time per pack. Telegram doesn't say
// which sticker an add made; the read after it does, as the newest one, and
// that holds only while no other add of ours lands in between. Uploads, the
// slow part, stay parallel. The bot is one process, so a map is enough.
const tails = new Map()

const withPackLock = async (name, fn) => {
  const before = tails.get(name) || Promise.resolve()
  const run = before.then(fn)
  const tail = run.catch(() => {})
  tails.set(name, tail)
  try {
    return await run
  } finally {
    if (tails.get(name) === tail) tails.delete(name)
  }
}

module.exports = { withPackLock }
