# Brief: transcribe the bot's screens into flow specs

Goal: a Telegram-looking gallery of every screen of fStikBot (a Telegram
sticker bot, telegraf 3, HTML parse mode), so another reviewer can judge how
clear and logical the bot is for users. You do the transcription for a set of
source files; the renderer is already written.

Read first:
- `docs/bot-ui/SCHEMA.md` — the JSON format (authoritative).
- `docs/bot-ui/flows/00-start.json` — a finished example.
- `bot/commands.js` — routing: which command/callback/text opens which handler or scene.
- `locales/uk.yaml` — all texts (keys are what you reference; `en.yaml` has the same keys).

Rules:
1. Write only your own files: `docs/bot-ui/flows/<your prefix>-*.json`. Don't touch other files.
2. Every text and button label must come from the code: use the exact i18n key the code passes to
   `ctx.i18n.t(...)` and the vars it passes (fill them with realistic sample values: Ukrainian
   names, pack titles like «Котики Ліни», links like `https://t.me/addstickers/kotyky_by_fStikBot`).
   Use `raw` only for strings the code builds itself (pack titles in a list, counters, emoji).
   Concatenated texts → an array of parts, in the same order and with the same separators as the code.
3. Keyboards: same rows/order as the code, same kind (callback / url / web_app / switch_inline / pay).
   Put callback data into `cb`. Where a button opens another screen you transcribed (yours or one
   listed in "Known flow ids" below), add `go`.
4. Show a branch's variants: when the code shows different text/buttons for different states
   (owner vs editor, empty vs non-empty, emoji vs stickers, video vs static, limits hit, errors the
   user can realistically get), make separate flows or `condition` on the message. Include the
   error/limit/validation replies a normal user can hit — they matter for usability.
   Skip admin-only and owner-only (bot owner) screens.
5. Mark `edit: true` when the code edits the previous message instead of sending a new one
   (editMessageText / editMessageCaption / editBanner / safe-edit utils), `toast` for answerCbQuery
   with text (`alert: true` when show_alert), `banner` for sendBanner/editBanner (name = banner
   name, files in banners/dist), `media` for stickers/photos/documents the bot sends.
6. `source`: `path:line` of the reply call.
7. Group name (sidebar section) in Ukrainian; flow titles and summaries in Ukrainian, short.
8. After writing, run `node docs/bot-ui/render.js uk` and fix every problem it lists in
   `docs/bot-ui/out/coverage.txt` that concerns your flows (missing keys, unfilled `${vars}`,
   unknown `go`). Unknown `go` to a flow another agent owns is fine if it's in the known list.
9. Don't commit. Don't run the bot. Read code; don't guess — if a branch is unclear, add a `note` step
   saying what's uncertain.

Known flow ids (others are being written in parallel; link to them with `go`):
- `start-new`, `start-returning`, `start-group` (done)
- packs agent: `packs-list`, `pack-menu-owner`, `pack-menu-editor`, `pack-new-stickers`, `pack-new-emoji`, `pack-rename`, `pack-delete`, `pack-frame`, `pack-boost`, `pack-hide`, `pack-restore`, `pack-copy`, `pack-select-group`
- stickers agent: `sticker-add-photo`, `sticker-add-video`, `sticker-add-no-pack`, `sticker-delete`, `sticker-restore`, `sticker-original`, `sticker-link`, `emoji-set`
- tools agent: `mosaic`, `photo-clear`, `video-round`, `pack-about`, `inline-query`
- misc agent: `catalog-search`, `catalog-publish`, `coedit-invite`, `coedit-join`, `language`, `help`, `donate`, `boost-buy`, `news-channel`, `group-settings`
Use these ids for the flows you own when they fit (you may add more flows with other ids).

Finish with a short report: files written, number of flows, which screens you deliberately
skipped or were unsure about.
