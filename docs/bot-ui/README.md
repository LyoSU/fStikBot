# Bot UI gallery

Every screen of the bot, drawn as a Telegram chat, for usability review.

```bash
node docs/bot-ui/render.js uk en
```

`out/` is generated and not committed; render before handing it to a reviewer.

- `flows/*.json` — screens, step by step (format: `SCHEMA.md`). Texts are i18n keys,
  resolved through `utils/i18n.js` at render time, so locale edits show up on re-render.
- `out/<lang>.html` — the gallery (one self-contained file; hover a bubble/button for keys and callback data).
- `out/<lang>.md` — the same as a plain transcript, easier for a model to read.
- `out/coverage.txt` — render problems and locale keys no flow shows yet.
- `REVIEW_PROMPT.md` — the task for a reviewer agent.
