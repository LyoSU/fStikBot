// The removebg queue serves everyone in priority order, and within a priority
// first come first served: an album of 17 pictures sent to /clear made the next
// person's one picture wait behind all of it (35 s, 2026-12-05). A person's
// first FREE_RUN pictures in work go at their normal priority; each one past
// that goes a step lower, so other people's pictures are taken in between.
// A Boost pack's stay ahead of the free chat's however long the album.
//
// Counted per process: the bot runs as one.
const FREE_RUN = 4 // one round of the converter's 4 slots
const BOOST_PRIORITY = 5
const FREE_PRIORITY = 10

// How long a picture may wait for its turn; the converter drops it at the same
// age (data.maxAgeMs). It does 25-30 a minute, so an album of 100 needs about
// 4 minutes: at 120 s its tail was dropped (85 pictures on 2026-12-24).
const REMOVEBG_WAIT_MS = 10 * 60 * 1000

const inWork = new Map()

/**
 * Takes a place for one of this person's pictures.
 *
 * @param {number|string|undefined} userId who sent it; without one, no change
 * @param {number} priority the picture's own priority (5 Boost, 10, 15 ru)
 * @returns {{priority: number, release: () => void}}
 */
function removebgPlace (userId, priority) {
  if (userId === undefined || userId === null) return { priority, release: () => {} }

  const ahead = inWork.get(userId) || 0
  inWork.set(userId, ahead + 1)

  let lowered = priority + Math.max(0, ahead + 1 - FREE_RUN)
  if (priority <= BOOST_PRIORITY) lowered = Math.min(lowered, FREE_PRIORITY - 1)

  let released = false
  const release = () => {
    if (released) return
    released = true
    const left = (inWork.get(userId) || 1) - 1
    if (left > 0) inWork.set(userId, left)
    else inWork.delete(userId)
  }

  return { priority: lowered, release }
}

module.exports = { removebgPlace, FREE_RUN, REMOVEBG_WAIT_MS }
