# Bot UI flows — spec format

Each `flows/*.json` file holds an array of flows. A flow is one conversation a
user can have with the bot, step by step, as it appears in Telegram. The
renderer (`render.js`) resolves every text through the bot's real i18n
(`utils/i18n.js`), so locale edits show up on the next render.

```jsonc
{
  "id": "start-new-user",           // unique, kebab-case; used for links between flows
  "group": "Онбординг",             // sidebar section
  "title": "/start — новий користувач",
  "summary": "Що бачить людина, яка вперше відкрила бота",
  "source": ["handlers/start.js"],
  "chat": "private",                 // private | group | inline
  "steps": [ /* see below */ ]
}
```

## Steps

A step has exactly one of `user`, `tap`, `bot`, `note`.

```jsonc
{ "user": "/start" }                                   // user types text / command
{ "user": { "photo": "фото кота" } }                   // user sends media: photo | video | gif | sticker | document | video_note | voice
{ "user": { "sticker": "анімований стікер", "caption": "..." } }
{ "tap": { "t": "cmd.start.commands.packs" } }          // user presses a button (by i18n key or { "raw": "..." })
{ "note": "Якщо у людини вже є паки — див. start-returning" }  // narrator remark, not part of chat
{ "user": { "photo": "..." }, "reaction": "👀", "reaction_until": "почалась обробка" }  // bot's reaction on the user's message
{ "profile": true }                                    // the bot's empty-chat screen before Start (name, description, commands)

{ "bot": {
    "condition": "у користувача немає паків",            // optional: when this message appears
    "banner": "welcome",                                  // banners/dist/<name>.png above the text (photo + caption)
    "media": { "sticker": "щойно створений стікер" },     // or photo | video | document | gif | invoice; placeholder box
    "text": [ { "t": "cmd.start.enter", "vars": { "name": "Ліна" } }, "\n\n", { "t": "cmd.start.current_pack", "vars": { ... } } ],
    "keyboard": [                                         // inline keyboard, rows of buttons
      [ { "t": "cmd.start.commands.packs", "cb": "packs:null", "go": "packs-list" },
        { "t": "cmd.start.commands.new", "cb": "new_pack:null" } ],
      [ { "t": "cmd.start.commands.guide", "url": "https://fstik.app/guides" } ]
    ],
    "reply_keyboard": [ [ { "t": "..." } ] ],             // custom keyboard under the input field
    "remove_keyboard": true,
    "edit": true,                                         // this message replaces the previous bot message (editMessageText)
    "reply_to": true,                                     // quotes the user's last message
    "toast": { "t": "callback.x", "alert": false },       // answerCbQuery popup (alert=true → modal; plain=true → tags stripped, as the code's plain() does)
    "temp": "коли стікер готовий",                        // the bot deletes this message later (true or when)
    "chat_action": "надсилає фото",                       // sendChatAction status shown in the header while working
    "source": "handlers/start.js:52"
} }
```

### Text

`text` is a string, a `{ "t": key, "vars": {} }` object, a `{ "raw": "..." }`
object, or an array mixing them (joined with no separator). Texts are
Telegram HTML; values in `vars` are inserted as is, so escape `<`/`&` yourself.
A var may itself be a text spec — `{ "t": … }` or an array of parts — when the
code passes one translated string into another (`boostStatus: t('…status.on')`).
`{ "ago": 7200 }` is a time N seconds before now, worded as `utils/time-ago.js`
words it in that language ("2 години тому" / "2 hours ago") — for dates the
code formats with `timeAgo`.
Use realistic sample values (Ukrainian names, real-looking pack titles,
`t.me/addstickers/...` links).

### Buttons

Button `style`: `danger` | `primary` | `success` — copy it whenever the code sets
`style:` on the button (Telegram colours it red / blue / green).

`t` (i18n key, optional `vars`) or `raw` (literal label — only for labels built
in code, e.g. pack titles or `1/3`), or `label` — parts, for a label the code
builds around a key: `{ "label": ["✓ ", { "t": "coedit.roles.editor" }] }`,
`{ "label": ["Тарас · ", { "t": "coedit.roles.contributor" }] }`. A `tap` can
take the same `label` to name the button pressed. Kind: `cb` (callback data), `url`,
`webapp`, `switch_inline` / `switch_inline_current`, `pay`, `copy`. `go` links
to another flow id — the renderer makes it clickable.
