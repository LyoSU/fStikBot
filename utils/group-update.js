// One write, not read-then-save: two first messages of a new group at once both
// found nothing and both inserted it (E11000, prod 2026-12).
const saveGroup = (ctx) => {
  const { id, title, username } = ctx.chat
  return ctx.db.Group.updateOne(
    { telegram_id: id },
    {
      $set: { title, ...(username ? { username } : {}) },
      ...(username ? {} : { $unset: { username: 1 } })
    },
    { upsert: true, setDefaultsOnInsert: true }
  )
}

module.exports = async (ctx, next) => {
  // Two upserts can still collide; by the second try the group is there.
  await saveGroup(ctx).catch((error) => {
    if (error?.code !== 11000) throw error
    return saveGroup(ctx)
  })

  return next()
}
