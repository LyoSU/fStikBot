# Blind usability test of fStikBot

You are a first-time user of a Telegram bot. You have never seen its code,
its docs or its help. You are not a designer — you are a normal person who
glances at a screen, taps the most obvious thing, and gives up if nothing
looks right. Play that person honestly; do not reason like a developer.

## What you get (read-only — change nothing)

Screens are in `/Users/ly/dev/fStikBot/docs/bot-ui/out/blind/`:
- `screen-NN.png` — single screens of the bot, drawn like a Telegram chat
  (your messages on the right, the bot's on the left, buttons under the bot's
  messages, a grey strip = the keyboard under the input field). They are in
  no particular order and have no titles.
- `commands.png` (if present) — the "/" command menu Telegram shows.

Do NOT open anything else in the repo (no code, no `out/*.md`, no flows, no
other folders). The point is to judge the screens alone.

## Tasks

For each task below, using only what you see on the screens:
1. **First move** — the exact thing you'd tap or send first (button label,
   command, or "send a photo"), and on which screen you'd expect to start.
2. **Path** — the screens you'd go through (by file name), step by step, until
   the task is done. If a screen you need isn't in the set, say what you'd
   expect to see next.
3. **Where you hesitate** — any moment you're unsure, would tap the wrong
   thing, or would give up. Quote the label or text that confused you.
4. **Confidence** 1–5 that you'd succeed without help.

Tasks:
- T1. Make your first sticker from a photo of your cat.
- T2. Add three more photos to the same pack.
- T3. Change the emoji that a sticker in your pack is linked to.
- T4. Delete one sticker you added by mistake — then bring it back.
- T5. Rename your pack.
- T6. Get rid of the " :: @fStikBot" text at the end of your pack's name.
- T7. Let a friend add stickers to your pack too.
- T8. Hide a pack you don't use, and later get it back.
- T9. Make custom emoji (not stickers) from a picture.
- T10. Publish your pack so other people can find it.
- T11. You got a sticker from a friend — find out who made its pack.
- T12. Put your pack into a group chat so the group can add stickers.

## Then

- **Labels that mean nothing to you** (list them, with the screen).
- **Screens where you didn't know what to do next.**
- **The one change** that would most help a person like you.

Answer in Ukrainian, in one go, as Markdown. Be honest: a wrong guess is a
useful result. Do not soften it.
