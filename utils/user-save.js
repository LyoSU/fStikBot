// Saving the session's user document (ctx.session.userInfo).
//
// Updates of one user run in parallel (an album, a double tap). Mongoose
// refuses a second save() of a document while one is in flight
// (ParallelSaveError) and the later change was lost, so saves of one document
// queue up, the next one writing whatever is dirty by then.
const log = require('./logger').scope('user-save')

const saving = new WeakMap()

const isDirty = (user) => typeof user?.save === 'function' && typeof user.isModified === 'function' && user.isModified()

/** Queue a save of what is changed on `user`. Never rejects. */
function saveUser (user) {
  const save = () => (user.isModified() ? user.save() : null)
  const queued = (saving.get(user) || Promise.resolve()).then(save)
    .catch((err) => log.error('Failed to save user:', err.message))
  saving.set(user, queued)
  return queued
}

/**
 * Bring the database in line with `user` before it is read again: saves what
 * a handler still running has changed, or waits for a save under way.
 *
 * @returns {Promise|undefined} undefined when there is nothing to wait for
 */
function flushUser (user) {
  if (!user) return undefined
  return isDirty(user) ? saveUser(user) : saving.get(user)
}

module.exports = { isDirty, saveUser, flushUser }
