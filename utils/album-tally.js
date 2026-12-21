// How the videos of an album ended, so they go into the album's one summary
// instead of a message each (handlers/sticker.js addAlbum).
//
// In memory: after a restart the album is unknown here, and a video that was
// still converting answers for itself, as a single one does.
const TTL_MS = 30 * 60 * 1000

const albums = new Map()

/**
 * Start counting for an album. `outcomes` fills up as videos end, in any
 * order, possibly before the caller knows how many there are.
 */
function open (id) {
  const album = { outcomes: [], expected: Infinity, onAll: null }
  const close = () => {
    clearTimeout(timer)
    albums.delete(id)
  }
  // A job that never ends must not be kept for good.
  const timer = setTimeout(close, TTL_MS)
  if (timer.unref) timer.unref()
  albums.set(id, album)

  return {
    outcomes: album.outcomes,
    close,
    /** Resolves once `expected` videos ended, or after `ms`. */
    wait: (expected, ms) => {
      album.expected = expected
      if (album.outcomes.length >= expected) return Promise.resolve()
      return new Promise((resolve) => {
        const limit = setTimeout(finish, ms)
        function finish () {
          clearTimeout(limit)
          album.onAll = null
          resolve()
        }
        album.onAll = finish
      })
    },
    /** Runs `callback` when the last of them ends; the album is closed then. */
    whenAll: (callback) => {
      const finish = () => {
        album.onAll = null
        close()
        return callback()
      }
      if (album.outcomes.length >= album.expected) return finish()
      album.onAll = finish
    }
  }
}

/**
 * A video ended. False when its album is not counted here: the caller tells
 * the person itself.
 *
 * @param {Object} input the convert job's input (albumId, replyToMessageId)
 * @param {{ok: boolean, text?: string, stickerId?: *, trimmed?: Object}} outcome
 */
async function done (input, outcome) {
  const album = input.albumId && albums.get(input.albumId)
  if (!album) return false
  album.outcomes.push({ replyTo: input.replyToMessageId, ...outcome })
  if (album.outcomes.length >= album.expected && album.onAll) await album.onAll()
  return true
}

/** "Undo": no more summaries for this album. */
const forget = (id) => albums.delete(id)

module.exports = { open, done, forget }
