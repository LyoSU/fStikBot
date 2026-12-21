const mongoose = require('mongoose')

// A file that was reported and has to stay down. The list is fstikbot-api's
// (scripts/file-takedown.js there writes it, the API refuses to serve what is on
// it); the bot only reads it, through utils/takedowns.js. `_id` is Telegram's
// document id, the same in every file_id of the file.
module.exports = mongoose.Schema({
  _id: String
}, {
  collection: 'filetakedowns',
  versionKey: false
})
