# Changelog

All notable changes to herdr-chat. Dated sections (the mod has no version numbers); newest first.
Items carry the finding ID of the 2026-12-01 audit where they fix one.

## 2026-12-01

### Fixed
- A failure to bind the chat's keys (the "/" and @ menus, Option+Enter) now shows a notice
  instead of passing silently. The menus' keys stopped working once (2026-12-01) after a keymap
  rebuild that didn't touch `keys.json`; the README's Troubleshooting says how to get them back.
- Text in code boxes, tool input and output, thinking, and a permission's command or file can be
  selected, any part of it, as Claude's replies could already. Long code lines now wrap instead
  of scrolling sideways. Table cells and diffs still can't be selected.
- Switching a tab to the chat twice in quick succession (a second click while the first switch
  ran) started a second bridge: the chat showed "This conversation is open in another chat",
  and switching back to the terminal left the first bridge's Claude Code running on the session.
  A second switch of a tab is now ignored while one runs, switching to the terminal also stops
  the bridge that actually started Claude Code, and a bridge that finds its own chat's bridge
  already running leaves the chat alone (it no longer rebuilds the history before checking).
  A bridge such a switch left running is stopped by the next switch to the chat.
- The raw log `events.jsonl` no longer grows without limit: streaming deltas (about half of it)
  are left out, it moves to `events.jsonl.1` past 10 MB, and an ended chat's raw logs are deleted
  after 14 days (M1).
- The chats' folders and files are readable by their owner only (`0700` / `0600`); they were
  world-readable (M2).
- A message the chat was still writing to the inbox could be read half-written and lost; the
  bridge now waits for the file's final newline (M3).
- Opening a terminal session as a chat no longer erases the chat's history when Claude Code's
  transcript can't be found (L1), and one unreadable transcript line no longer stops it (L2).
- The one-writer-per-session check tells a reused pid apart by Claude Code's recorded start time,
  so it also works where Claude Code runs as `node` (L3).

### Added
- Files dragged from the files panel (herdr-macos-theme's `files-md`) onto the chat go into the
  message as @ references, as files dropped from Finder do. Herdr's own file drag reaches terminals
  only, so the panel shares the pressed row's path and the chat takes a release over it as the drop.
- `!` commands in the chat, as in Claude Code's terminal app: a message starting with `!` runs in
  the chat's folder, shows as a row with its output and a Stop, and goes to Claude with your
  next message. The composer shows when a message will run as a command. Terminal `!` commands
  in an imported conversation show as the same rows.
- CI: the bridge's tests on Python 3.13 (Linux) and on macOS's own python3 (3.9), the view's tests, ruff, mypy and shellcheck,
  with actions pinned by commit and tools pinned by hash; Dependabot for both (M4, L5).
- This changelog, a Troubleshooting section and status badges in the README (L4).
