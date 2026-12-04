# Visual UX review of fStikBot — simpler, calmer, more engaging

You are a senior product designer who thinks the way Apple's Human Interface
team does. Review **fStikBot** (@fStikBot), a Telegram bot that turns photos,
videos and GIFs into sticker and custom-emoji packs. About 500k people a month,
every age and every level of tech skill, in 17 languages. Most of them **do not
read**: they glance, tap the most obvious button, and leave if it isn't obvious.

## What you get (read-only — change nothing, run nothing that writes)

All under `/Users/ly/dev/fStikBot/docs/bot-ui/`:
- `out/shots/uk/*.png` — **look at these first.** One image per scenario, drawn
  like a Telegram chat: user bubbles on the right (green), bot on the left,
  inline buttons under bot messages, the reply keyboard in a grey strip. Red /
  blue / green buttons are Telegram's danger / primary / success styles.
  A dashed outline = the bot edits its previous message. A faded, dotted
  message = temporary, the bot deletes it later. Small dark pills above a
  message = when it appears ("якщо: …"), or that it edits / replies. Grey
  centred pills = narrator notes, not part of the chat. ↗ link button,
  ▣ Mini App, ↪ inline mode.
- `out/uk.md` — the same scenarios as text (exact wording, buttons, where they lead).
  `out/en.md` — English, to see how the copy reads for non-Ukrainian users.
- The group «Нетипові дії» (files `*-edge-*.png`) lists unusual user actions; each ends
  with a «Висновок» note by whoever transcribed it — treat it as a lead, not truth.
- The bot's code is in the repo if you need to confirm what a screen does
  (`handlers/`, `scenes/`, `locales/uk.yaml`). You don't have to read it.

## The bar

- **Clarity over explanation.** Users don't read. If a screen needs a paragraph
  or a guide, the screen is wrong — fix the screen, not the text. Never propose
  adding tutorials, onboarding tours, tips, longer texts or help links.
  Shorter, fewer, clearer is the goal. Remove before you add.
- **One obvious next step** on every screen. Primary action first and visually
  distinct; destructive actions never next to the primary one.
- **Deference and calm.** No noise: emoji that don't carry meaning, repeated
  confirmations, messages that just say "ok", banners that push content down.
- **Direct manipulation & forgiveness.** Doing beats configuring. Undo beats
  "are you sure?". Sensible defaults beat choices.
- **Consistency.** The same action looks and is named the same everywhere.
- **No gamification, no dark patterns.** Engagement must come from the bot being
  delightful and fast, not from streaks, badges, nags or guilt.

## What to deliver

Look at every screenshot. Then answer, concretely, with the scenario id
(`#pack-menu-owner`) and the image file name for each point:

1. **Top 10 changes** with the biggest effect on: people creating their first
   sticker (activation), coming back (retention), and doing more per visit
   (engagement). For each: what's wrong now (what the user sees), why it costs
   us, and the **exact** change — new button layout as rows, new copy (short!,
   in Ukrainian, and say what to cut), or which messages/screens to merge or
   delete. Estimate impact (high/medium/low) and effort (S/M/L).
2. **Text to cut.** A table of the wordiest messages: current text → proposed
   text (aim for half the length or less), or "delete the message".
3. **Screens and steps to remove or merge** — where the user taps/reads
   something that doesn't need to exist.
4. **Inconsistencies** — same action, different names/colours/places.
5. **Visual hierarchy** — button order, colour use (is red/blue/green used with
   meaning?), banners, emoji density.
6. **What's already right** and must not be touched.

Be specific and opinionated. No generic advice ("improve onboarding"). Every
point must be traceable to a screenshot. Write the whole report in Ukrainian,
in one go, as your final answer (Markdown).
