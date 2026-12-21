# Maintenance scripts

One-shot operational scripts. Run from the project root:

```bash
node scripts/<name>.js
```

Each one loads `.env` from the parent directory, so no extra setup is needed.

## `ensure-indexes.js`

Creates the indexes declared in the schemas. The app runs with
`autoIndex: false`, so a new index (the pending-payment TTL, the co-edit
activity log TTL, broadcast recipient uniqueness, shared-pack lookups) only
exists once this has run against production.

```bash
node scripts/ensure-indexes.js --dry-run   # list what's missing
node scripts/ensure-indexes.js             # create the missing ones
```

It never drops or changes an existing index. A declared index whose key
already exists with different options (`unique`, `expireAfterSeconds`) is
reported and left alone — fix those by hand. Builds run in the background, but
on the big `stickers` collection pick a quiet hour anyway.

## `backfill-placeholder-checks.js`

One-off for the placeholder sweeper (`utils/placeholder-sweeper.js`). New packs
get `placeholderCheckAt` when they are created; packs made before the sweeper
still carry a placeholder marker and no check time. This gives each pack from
the last `--days` a first look, spread evenly over `--spread-hours` (on
2026-11-18: ~79k packs from 30 days). Run `ensure-indexes.js` first — the
sweeper's queue needs its `placeholderCheckAt` index.

```bash
node scripts/backfill-placeholder-checks.js --dry-run
node scripts/backfill-placeholder-checks.js --days 30 --spread-hours 72
```

## `backfill-tag-keys.js`

One-off for `utils/tag-normalize.js`. The catalogue scene now saves a pack's
tags cleaned (edges, duplicates), cut to the first 20, with `about.tagKeys`
next to them; this brings packs published earlier to the same shape. Dry run
unless `--apply`. It pages through every pack by `_id` alone (a tags filter
made each page walk the index past the untagged majority and time out) on its
own connection with a long socket timeout, skips packs without tags in the
script, and logs progress every 50k packs; writes go through
the driver, so `updatedAt` is untouched. Atlas is not written: fstik-nsfw
copies the cleaned `about.tags` when it next syncs a pack, and never `tagKeys`.
On the catalogue export of 2026-11-27 (110k packs with tags): every pack gets
keys, 1,853 are cut to 20, 1,233 more lose a duplicate or a trimmed edge.

```bash
node scripts/backfill-tag-keys.js                      # dry run with samples
node scripts/backfill-tag-keys.js --limit 5000          # dry run on the first 5000
node scripts/backfill-tag-keys.js --apply --pause-ms 200
```

## `inspect-db.js`

Read-only diagnostic of the `Sticker` and `StickerSet` collections. Dumps
counts, index list, a 1000-doc schema-shape sample, collection storage
stats, and oldest/newest `_id` timestamps.

```bash
node scripts/inspect-db.js
```

Doesn't modify any docs. Useful when sizing ops work.

To run against a different DB, override inline:

```bash
MONGODB_URI='mongodb://.../fStikBot?...' node scripts/inspect-db.js
```

## `prune-stickers.js`

Reclaims space in `stickers` in one pass, doing two unrelated cleanups per
`_id` range:

1. Hard-deletes soft-deleted docs past a 30-day restore window. `deletedAt`
   was added late, so ~89% of `deleted: true` docs carry no date — those fall
   back to `updatedAt`, which keeps the same 30-day guarantee.
2. `$unset`s the 14 sub-fields that live in the DB but not in `stickersSchema`
   (`info.width`, `file.mime_type`, …). The collection stores whole Telegram
   sticker objects while the schema declares only four keys per sub-document,
   so the rest is invisible to the app — ~74 bytes per doc, ~16 GiB overall.

```bash
node scripts/prune-stickers.js --dry-run --max-batches=200    # size the job
node scripts/prune-stickers.js --from=2023-01-01 --dry-run --max-batches=50
node scripts/prune-stickers.js              # 5000-doc batches, 50ms apart
node scripts/prune-stickers.js --batch=2000 --throttle=200    # gentler
node scripts/prune-stickers.js --skip-delete --until=2022-01-01   # strip only
node scripts/prune-stickers.js --reset      # forget the checkpoint
```

`--skip-delete` runs the `$unset` half alone. That half needs no fresh backup —
the fields are unreadable through the schema whether they are there or not —
while the hard delete removes records a user can still restore, so the two are
worth separating in time. Paired with `--until`, which bounds `_id` from above,
a strip pass covers the ~37M pre-2022 documents that actually carry dead
fields instead of walking all 511M.

The two modes keep **separate checkpoints** (`.prune-stickers-strip-state.json`
vs `.prune-stickers-full-state.json`). Sharing one would be a silent
correctness bug: a strip pass leaves the cursor at the 2022 boundary, and a
later full run would resume past it, never hard-deleting the expired
soft-deletes among the oldest documents — with nothing in the output to hint
that anything was skipped.

A full dry run costs two `countDocuments` per batch across 100k+ batches, so
sample a few hundred batches and read the extrapolation the summary prints.
Use `--from` for that: the checkpoint starts at the oldest docs, and 2019-2021
records have a different shape from everything after, which would skew the
estimate.

Safe to interrupt: progress is checkpointed to `scripts/.prune-stickers-state.json`
after every 20 batches, and re-running resumes from there. Both operations run
server-side per range, so documents never travel to the Node process.

Two things worth knowing before running it:

- It deliberately uses `.collection` (raw driver) rather than the mongoose
  model. Under `strict: true` mongoose drops unknown paths from an update, so
  a model-level `$unset` of `info.width` would succeed and change nothing.
- WiredTiger does not return freed space to the OS on its own. After the run,
  `compact` (with `force: true` on a single-node replica set) is what actually
  shrinks the file. Dropping an index, by contrast, frees space right away —
  though even then the ident sits in `drop-pending` for a few minutes until
  `oldest_timestamp` passes it.

## `test-*.js`

Dependency-free unit/smoke tests. No DB, no Redis, no Telegram connection —
run them all with:

```bash
npm test
```

- `test-callback-routing.js` — the `action(...)` / `hears(...)` regexes in
  `bot/commands.js` and the scene exit-command list. Guards against the
  unanchored-regex class of bug (`/publish/` swallowing `catalog:publish:<id>`).
- `test-i18n-keys.js` — every `i18n.t('literal')` in the source resolves in
  `en.yaml`. A missing key is not an error at runtime (`allowMissing`); it is
  shown to the user as the raw key.
- `test-tenor-mapping.js` — Tenor v2 URL building (key, `client_key=gboard`,
  `media_filter`) and the `media_formats` → inline-result mapping, against a
  hardcoded v2 fixture. Also pins that 400/401/403 degrade to `TENOR_DISABLED`.
- `test-lottie-rescale.js` — retargeting a TGS to another canvas
  (`utils/lottie-rescale.js`; the bot always targets 512×512, which Telegram
  requires for custom emoji too): precomp wrapper + scale, untouched when the
  canvas already matches, the 64 KB cap, and malformed input →
  `invalid_animated`.
- `test-sticker-geometry.js` — output size of a static sticker
  (`utils/sticker-geometry.js`): longer side exactly 512, other side
  proportional, small sources scaled up instead of padded.
- `test-add-sticker-text.js` — the success/error text built from an
  `addSticker` result, incl. the monochrome-emoji notice and the humanized
  429 ("wait N seconds" instead of the raw Telegram dump).
- `test-sniff-media.js` — magic-byte container detection
  (`utils/sniff-media.js`): mp4/webm/gif originals that arrive with no
  mime_type or extension must be routed to the video converter, not sharp.
- `test-callback-text.js` — the 200-char / no-HTML clamp every
  `ctx.answerCbQuery` text goes through (`utils/callback-text.js`).
- `test-catch-noise.js` — which Telegram errors stay out of the admin log
  channel (`utils/expected-noise.js`): demoted/kicked bot, blocked user,
  expired callback query.
- `test-sticker-update.js` — emoji change by text against a fake ctx: a
  deleted `previousSticker` falls through to the last sticker in the set;
  `STICKER_ALREADY_DELETED` syncs the DB row.
- `test-tgs-static-fix.js` — repair of a TGS Telegram refuses as static
  (`utils/tgs-static-fix.js`): dropped keyframes get interpolators back, a
  fully static file gets a micro-animation, real animations stay untouched.
- `test-placeholder.js` — bootstrap-placeholder removal.
- `test-retry-api.js` — 429 retry / cooldown policy.
- `test-perf-timing.js` — perf-stage instrumentation.

## `check-bot-api-contract.js`

Not a unit test: it talks to the real Bot API and checks the sticker behaviour
the bot relies on — TGS canvas (512×512 only, custom emoji included), TGS
across pack types by `file_id`, `attach://` uploads, `setStickerPositionInSet`
semantics, `replaceStickerInSet` on a one-sticker pack, an empty pack after
deleting the last sticker, a re-added sticker
getting a new `file_unique_id`, keyword/emoji limits. Run it when Telegram
ships a Bot API update or before relying on one of these in new code:

```bash
node scripts/check-bot-api-contract.js [owner_user_id]   # default: config.mainAdminId
```

`BOT_TOKEN` must be a **test** bot (the script refuses the bot behind
`MAIN_BOT_TOKEN`): uploads count against a bot-wide flood quota shared by all
users. It creates two `zz_contract_*` packs and deletes them at the end, and
can sit in a 429 wait for a few minutes. Exit code 1 means Telegram's
behaviour no longer matches.

## `check-pack-ops-live.js`

Runs the publish planner (`pack-ops/plan.js`) against the real Bot API:
builds a pack, publishes drafts with deletes, replaces, adds and reorders,
and checks `getStickerSet` ends up exactly as planned. A stale draft must be
refused. Then it runs the executor (`pack-ops/execute.js`) with replies
dropped after Telegram applied the call — the rerun must settle them from
`getStickerSet` — and with a file already in the pack, which must stop the
commit as a duplicate. Same rules as above: test bot only, one `packops_*` pack deleted at
the end. Run it after changing the planner; `test-pack-ops-plan.js` covers the
logic offline against a simulated pack.

```bash
node scripts/check-pack-ops-live.js [owner_user_id]   # default: config.mainAdminId
```

## `check-studio-worker-live.js`

Runs the Studio publish worker (`pack-ops/worker.js`) end to end against the
real Bot API and a throwaway MongoDB: seeds a pack with sticker docs, a queued
commit and studioassets (delete one sticker, reorder, change an emoji, add two
new files), runs the worker, then checks the pack in Telegram and the sticker
docs (order, file_ids, `emojiList`, `keywords` only where set, deleted docs,
placeholder unset). A commit with an expired asset must fail as
`asset_missing`. The production `MONGODB_URI` from `.env` is never used: the
database is `mongodb://127.0.0.1:27098/studio_worker_live` and gets dropped.
Test bot only, one `packops_*` pack deleted at the end.

```bash
docker run -d --rm --name studio-worker-mongo -p 27098:27017 mongo:7
node scripts/check-studio-worker-live.js [owner_user_id]   # default: config.mainAdminId
docker stop studio-worker-mongo
```

## `check-placeholder-live.js`

Runs the placeholder sweeper against the real Bot API: creates a pack the way
`/new` does (one placeholder), adds a sticker straight through the API — as a
Telegram app would, with the bot's add path never involved — and checks one
sweep removes the placeholder and nothing else; a second pack holding only the
placeholder must stay as it is. Test bot only, both `phlive_*` packs deleted
at the end.

```bash
node scripts/check-placeholder-live.js [owner_user_id]   # default: config.mainAdminId
```

## A note on schema migration

At 513M Sticker docs (94% in the legacy `info.*` shape) and ~101 GiB of data
plus ~30 GiB of indexes, the codebase treats the legacy shape as a
**first-class format**, not tech debt: every read path uses `$or` across both
the flat `fileId` and the nested `info.file_id`, and the getters on
`stickersSchema` normalize the difference away.

Two caveats to earlier versions of this note:

- Only some of those paths are index-backed. `fileUniqueId`,
  `file.file_unique_id` and `original.fileUniqueId` each have an index;
  `fileId` and `info.file_id` have none, and are only ever read off a document
  already fetched by another key.
- A bulk rewrite is heavy but not the "weeks of sustained writes" this note
  used to claim — batched server-side updates move ~5k docs/s, i.e. tens of
  hours end to end. The real reasons to avoid a full rewrite are oplog churn
  and the fact that rewriting every doc buys nothing the getters don't already
  provide. Removing the *undeclared* sub-fields is a different matter, and
  that is what `prune-stickers.js` does.

## Sticker uid indexes

`stickers` carries two indexes only the duplicate check read:
`file.file_unique_id` (8.1 GB, made by hand) and `original.fileUniqueId_1`
(1.2 GB). `Sticker.findLiveBySource` now reads a pack's live stickers through
`stickerSet_1_deleted_1` (a hint) and checks the three uid fields on those, so
nothing in the bot reads them. **Do not drop them while fstikbot-api does**: its
`utils/takedown-list.js` finds the copies of files taken down (`filetakedowns`)
by exactly these two fields, and without the indexes each lookup scans the whole
collection. The fields stay: `file.file_unique_id` is the legacy rows'
source file (what the user sent), not a copy of `fileUniqueId`; the two differ
in every row sampled.

`fileUniqueId_1` is not one of them: lookups by a sticker's own uid use it
everywhere.

Before dropping, with the hinted build deployed:

1. `db.stickers.aggregate([{ $indexStats: {} }])`: note `accesses.ops` of the
   two; a day later they have not grown (a growth means another reader: find
   it before going on).
2. `db.stickers.find({ stickerSet: <a big pack's _id>, deleted: false, $or: [...] }).hint({ stickerSet: 1, deleted: 1 }).explain('executionStats')`:
   `IXSCAN stickerSet_1_deleted_1`, `totalDocsExamined` about the pack's size,
   a few ms.
3. `db.stickers.hideIndex('file.file_unique_id')` and
   `db.stickers.hideIndex('original.fileUniqueId_1')`: the planner stops using
   them, the index is still maintained, and `unhideIndex` brings it back at
   once. A week with the bot's sticker adds and restores at their usual
   latency, nothing new in the slow-query log.
4. `db.stickers.dropIndex('file.file_unique_id')`, then
   `db.stickers.dropIndex('original.fileUniqueId_1')`. ~9.3 GB of indexes; the
   space goes back to WiredTiger at once (the files are dropped).
