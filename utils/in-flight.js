// Updates being handled right now, for the shutdown (bot.js).
//
// telegraf doesn't wait for handlers (handlerTimeout: 1), so bot.stop()
// resolves while they run, and Telegram has already been told their updates
// are done: a process that exits then loses them for good.
const running = new Set()

/** Count every update `bot` handles until its handlers are finished. */
function trackUpdates (bot) {
  const handleUpdate = bot.handleUpdate.bind(bot)
  bot.handleUpdate = (...args) => {
    const work = handleUpdate(...args)
    running.add(work)
    const done = () => running.delete(work)
    work.then(done, done)
    return work
  }
}

/** Resolves once no update is being handled. */
async function idle () {
  while (running.size > 0) await Promise.allSettled([...running])
}

module.exports = { trackUpdates, idle, size: () => running.size }
