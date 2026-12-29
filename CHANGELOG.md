# Changelog

All notable changes to herdr-chat. Dated sections (the mod has no version numbers); newest first.
Items carry the finding ID of the audit they fix (2026-12-01's, or 2026-12-03's where marked).

## 2026-12-29

### Fixed
- In a narrow chat (a wide side panel, a split) the message box ran to the chat's edges, or past them. It
  now always keeps its margin, and its buttons adapt: Terminal, Clear and Remote show only their
  icons, then the usage line goes, then the model's name is shortened;
  the narrowest chats keep the mode, the mic and Send.
- While a plan waited for your approval, its step ("ExitPlanMode") and the folded line above it
  ("Used 4 tools") kept spinning, as if Claude were still working. A step whose card waits for you
  (a plan, a permission, a question) now shows its icon, still, until you answer; steps that
  really run beside it spin on.

## 2026-12-22

### Fixed
- A resumed chat could keep showing the models and slash commands of its last run (Opus 5.5, say,
  after Claude Code had moved to 5.6) for as long as its tab stayed open: it read the lists once,
  before Claude Code had sent the new ones. It now takes them whenever they change.

## 2026-12-21

### Fixed
- A double-clicked Resume could start two bridges on one conversation. The chat then followed the
  one that ended, showed "Claude Code isn't running", and every Resume was refused with "This
  conversation is open in another chat or Claude Code run" by the other, which nothing showed.
  Now a chat runs one bridge at a time (a lock in its state folder), and Resume does nothing while
  a start is under way or the chat's bridge still runs.

## 2026-12-18

### Added
- Quiet turns: a message another program puts in the chat's inbox with `"herdr_quiet": true`
  (txtbench does, after a comment or an Ask to Claude) ends its turn without Herdr's "finished"
  notification, sound or tab dot. The reply still shows in the chat; a turn that also has a
  message of yours announces itself as before.

## 2026-12-17

### Documentation
- Troubleshooting: why an MCP server that needs a variable from your shell profile fails in a
  chat but works in the terminal, and how to have it read its secret from the Keychain instead.

### Added
- A Clear button beside Terminal in the composer: `/clear` in a click. The first click turns it
  into "Clear chat?", a second within 3 s clears, so a stray click can't wipe Claude's context.
  It's faded while Claude works, and only in Claude chats. What you typed stays in the composer.

## 2026-12-16

### Fixed
- A prompt Claude gives a sub-agent (the Agent tool) no longer shows up as a message from you.
  It used to cut the turn's steps in two and start a second "Thinking…". The Agent row still
  shows the prompt when you open it. Chats saved before this fix lose the stray bubble too.

## 2026-12-10

### Changed
- "Since you left" is quieter. The card above the composer, which looked like a second composer,
  is now a small pill at the top of the conversation ("↑ 2 messages · 6 commands since you
  left"), and a thin "New since you left" line marks where the new part starts. Click the pill to
  jump there; the line stays until you send something. × appears when you point at the pill.

### Fixed
- No "Thinking…" spinner under a card that waits for you (a plan to approve, a permission, a
  question): Claude is waiting for your answer then, not thinking.
- A message could look sent, with "Thinking…" for good, while it never reached Claude Code: the
  write into the bridge's inbox hung without failing. A message or `!` command that hasn't been
  handed over after 5 s now goes back into the composer, with "Message not sent".
- "Jump to where you left" went much further back than where you left: it always showed at least
  40 rows, and counted records rather than the rows drawn (a run of tool calls is one row). It
  now shows the new rows and the one read row above them.
- "Since you left" now goes away when you send anything, including `!` commands and the chat's
  own commands (`/fork`, `/resume`, `/remote`, `/voice`), and doesn't come up after a message
  sent within 2 seconds of coming back.

## 2026-12-09

### Added
- When a turn ends, `status.json`'s `msg` says how Claude's reply opens (its first line with words,
  without markdown, at most 140 characters), so a layout's "has finished" notification can say
  what happened. The macOS theme used the chat's title instead, its first message, which is often
  a command such as `/clear`. Herdr's own status line is unchanged.

## 2026-12-06

### Fixed
- Esc didn't stop Claude in a chat, as it does in Claude Code's terminal app: only the Stop button
  did. In the composer the text field kept Esc, and elsewhere in the chat Esc only closed the "/"
  menu. Esc now stops Claude while it works, from the composer and from anywhere else in the
  chat; an open "/" menu, @ picker or dictation closes first, and what you typed stays. With
  nothing to stop, Esc goes on to Herdr as before.

## 2026-12-05

### Fixed
- A chat with tables flashed a yellow bar over its conversation now and then: "This view could
  not be re-rendered; showing the last version that worked · interrupted". Herdr cuts off a redraw
  that takes more than about 50 ms, and each redraw parsed every visible reply's Markdown and every
  table cell again (each cell twice, for the cell and for Copy table): 20 to 53 ms in a chat with
  a few tables. A reply's blocks and each cell are now parsed once and reused.

## 2026-12-04

### Fixed
- A long answer on an answered question card ran off the right edge on one line instead of
  wrapping; so did long finished plan and permission rows ("Allowed: …"). Their text now wraps,
  with the tick or cross beside its first line.
- A turn of short replies between folded steps had a tall gap under each reply: every reply kept
  room for its Copy row (24 px plus spacing) even while the row was empty. Only a turn's last reply
  keeps the row now; a reply between steps shows Copy over its top right corner while the pointer
  is over it, taking no room.
- Approving a plan left Claude in Ask first, so it stopped to ask before each step of the plan it
  had just been allowed to carry out. Approve (or 1) now switches the chat to Auto; Approve, accept
  edits (2) still switches it to Accept edits. The mode button shows the new mode at once. A
  Gemini chat's plans still go to Ask first: Antigravity refuses Auto. The mode new chats start in
  is unchanged. (Made on 2026-12-03 but left on an unmerged branch, so later installs
  from main had put Approve back to Ask first.)
- Chats signed in with the shell's `ANTHROPIC_API_KEY` even when a claude.ai subscription login
  worked and the key had been refused in the terminal app: headless Claude Code takes the key
  without asking. Such chats were billed to the key and lost the 5h / 7d usage line (an API key
  has no usage windows). A chat now signs in as the terminal app does: the key only when it was
  approved there, or, never asked about, when there is no subscription login (`claude auth
  status`, asked without the key); a refused key is never used. This corrects the entry below,
  which said the key was used "as the terminal app does".
- Links in a table weren't clickable: a cell was drawn as plain text, its `[label](url)` reduced to
  the label. A cell's http(s) links (`[label](url)`, `<url>`, a bare URL, a URL in backticks) now
  show in the accent colour, underlined, and open in the default browser on a click; the pointer
  over one shows the address. Other links (files, `mailto:`) keep their label as text.
- A URL in a table lost its underscores and asterisks (`…/utm_source=a_b` showed as
  `…/utmsource=ab`): stripping emphasis marks ran over it. A URL is now kept whole, and punctuation
  after a bare URL stays outside it.
- A chat's Claude Code signs in with the `ANTHROPIC_API_KEY` your shell profile sets, as the
  terminal app does. Herdr opened from the Dock doesn't see the profile's variables, so a chat had
  no key and, once the stored login had lapsed, answered every message with "Not logged in ·
  Please run /login". The bridge already asked the login shell for its PATH; it now asks for the
  key in the same call, and an interactive shell when the key is only in `~/.zshrc`. A key Herdr
  already has stays. The key goes into Claude Code's environment only.
- A chat switched to the terminal before its first message opened a shell with "No conversation
  found with session ID": Claude Code saves a session only once something is sent, and the switch
  ran `claude --resume` on it. It now starts the session there (`claude --session-id`).
- A turn that failed before reaching the model said "The turn ended with an error (success)":
  Claude Code reports such a turn as a success with an error flag. The banner now names the
  reason (`api_error`).

## 2026-12-03

### Fixed
- A hold-Space dictation was thrown away when the composer lost the keyboard: a question card
  arriving in another chat took it 58 s into a recording, which stopped, and the words were lost.
  Losing the keyboard now ends the recording as releasing Space would, and its words land in the
  composer, unsent; only Esc and closing the chat throw a recording away. A new card also takes
  the keyboard only when its own chat has it, and not while that chat dictates.

### Changed
- CI checks more (audit 2026-12-03, M2, M4, L5): mypy also reads the body of functions without
  annotations (it skipped them: most of the bridge and all of the Antigravity translator) and the
  tests; a new `workflows` job lints the workflow files with actionlint and zizmor; a new `secrets`
  job runs gitleaks over the whole history; the macOS job treats an unclosed file as an error, as
  the Linux one does. Dependabot waits a week before proposing a new release. The CI tools are
  listed in `requirements-ci.in`.
- The bridge and the Antigravity translator are fully annotated, and CI runs `mypy --strict` on
  them (audit 2026-12-03, M2): every function's arguments and result are typed, and the shapes
  they hand on (tasks.json's entries, /resume's list, usage windows, session holders, the
  Antigravity models, commands and turn) are named types. No change in what they do.
- `scripts/typecheck.sh` type-checks the chat view (`main.js`) with TypeScript 7 against the
  declarations Herdr writes for the mod; it fails when the error count (681 today, mostly untyped
  parameters) rises above `scripts/typecheck-baseline`. Local only: CI has no Herdr to write the
  declarations, and a committed copy would go stale (audit 2026-12-03, M3). TypeScript is pinned
  with hashes in `package-lock.json`, and Dependabot proposes its updates.
- The README has a Contents list, and each section ends with a link back to it (audit
  2026-12-03, L4).

### Added
- Tables can be copied, though their cells still can't be selected (they are plain text, which
  wraps in its column): a cell under the pointer shows a Copy button in its top right corner,
  the same icon as Copy table, without a tooltip over the text; Copy table, over the table's top right corner, copies the whole table as tab-separated
  plain text, which pastes into a spreadsheet as a grid.
- Dictation: hold Space in the composer, speak, release (or click the mic beside Send, speak, click
  again); the words appear at the cursor, unsent. Speech-to-text runs on this computer: NVIDIA
  Parakeet v3 through sherpa-onnx by default (25 European languages; about 1.5 s per short clip on
  an Apple M4), or Whisper large-v3-turbo through whisper.cpp (99 languages). `/voice` lists the
  models and downloads (with progress) or switches them; every download is checked against a
  pinned SHA-256 before it is unpacked. ffmpeg records the microphone (`bridge.py --dictate
  start|stop|cancel`). A tap still types a space; Esc cancels; text typed while the model works is
  kept. Recordings are owner-only and deleted after every step, a recording stops by itself after
  5 minutes, and Whisper's stock lines over silence are dropped. Settings (model, Whisper's
  language, microphone) are in `~/.config/herdr-chat/voice.json`. macOS and Linux
  (PulseAudio/PipeWire or ALSA; Linux not yet tried on a desktop).

### Fixed
- A line in a chat's inbox that is JSON but not an object (a list, a string, a number) no longer
  ends the bridge: it is dropped with an error in the chat, like a line that isn't JSON (audit
  2026-12-03, L2).
- `install.sh` replaces Herdr's `keys.json` in one step (a temp file beside it, renamed over it,
  same mode) on install and on `--remove`; `--remove` used to empty the file and then write it,
  so a failure part-way could cut short the whole keymap (audit 2026-12-03, L3).
- A file whose path has a quote in it is referenced so that Claude Code opens that file: the chat
  wrote `@"a\"b.txt"`, but Claude Code reads a quoted reference up to the next quote with no
  escapes, so it looked for `a\`. Paths are quoted only for whitespace now, and a bubble reads
  references the way Claude Code does (found by CodeQL, js/incomplete-sanitization).

- Reinstalling no longer leaves the "/" menu without its keys (↑↓, Tab, Enter, Esc): `install.sh`
  rewrote `keys.json` even unchanged, which makes Herdr rebuild its keymap and drop the chat's
  bindings, and a reloaded chat didn't bind them again. It now writes the file only when it
  changes, and freshly loaded chat code binds the keys once.
- The bridge sets its owner-only umask before any one-shot subcommand runs (it was set only after
  `--sessions` had returned), so files a subcommand makes, dictation's recordings included, are
  private from the start.
- The "/" menu closes once a command is sent (Enter) or filled in (Tab, click). The composer
  emptied from code fires no "change", so the menu kept matching the text typed before (`/cl`)
  and stayed open over an empty composer after `/clear`. The menu now follows the field's own text.
- Esc closes the "/" menu from anywhere in the chat, not only while the composer has the cursor.

## 2026-12-02

### Added
- A Logseq block reference another panel sends (herdr-inbox's link icon on a TODO) lands in the
  composer of the chat shown beside it, as a chip: shared state `herdr-chat.insert`
  (`{text, tab, at}`), taken once by the chat whose tab it names, within 15 s, and only a single
  `((uuid))`.
- Gemini chats: the same chat with Google's Antigravity CLI (`agy acp`) as its agent, opened with
  Shift+Cmd+G (the new `herdr-chat-gemini` launcher mod). `acp_shim.py` translates between the
  bridge's stream-json and the Agent Client Protocol: streamed replies and thinking, tool rows,
  permission cards, Stop, modes, models and thinking levels, slash commands, `/clear`, `@` files and
  images, and resuming (the ACP session id is kept in the chat's `acp.json`). The Gemini API key
  comes from `$GEMINI_API_KEY` or the Keychain item `gemini-api-key` and goes to `agy` only.
- `bridge.py --backend antigravity`; the bridge's messages name the agent that runs.
- Gemini chats switch to Antigravity's terminal app and back: chat → `agy --conversation <id>` with
  the Keychain key (for that run only), and an `agy` tab → a Gemini chat on the conversation it runs
  (found in its log by pid), with the conversation's history imported from what ACP `session/load`
  replays (`--conversation`, `--import`). The chat's Terminal button shows on Gemini chats too.
- A Gemini chat whose model Google refuses for the key (403, though Antigravity lists it) moves to
  one that answers and sends the message again; the refusal is remembered for a week
  (`antigravity-refused.json`), so later chats don't start on that model.

### Fixed
- Switching a Claude Code tab to a chat failed with "Couldn't tell which Claude Code session this
  tab is running" when the terminal ran Claude Code itself, with no shell (a tab an automation
  started, such as Email Triage's): the session was looked for only in the shell's children.
- A new Gemini chat no longer shows "Auto mode is not available" when the last Claude chat was in
  Auto: Gemini chats keep their own last mode, and a start setting Antigravity refuses is skipped
  quietly (in the raw log only). The chat hears of the session once its start settings are in, so
  it shows the model and mode actually in use.
- A layout's chat/terminal switch no longer turns a Gemini chat into a terminal running
  `claude --resume` on its id ("No conversation found"): it opens `agy` on it, and the same switch
  on a tab an older version left that way reopens it as its chat.
- A new Gemini chat no longer starts on a model the key is refused: the last model picked (Gemini 4
  Neon) made every new chat's first message fail with a 403.
- Antigravity's terminal app opened from a chat uses the chat's model and mode (`--model`, `--mode`,
  kept in `acp.json`); it took its own, Gemini 4 Neon, which the key is refused.
- A chat switched back from `agy` showed its history twice, then (after a first fix) nothing: the
  view is now rebuilt from the conversation once Antigravity replays it, and a rebuilt view has a new
  generation (`view.json`), so the chat reads it anew even when it came out longer than before.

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
- A chat's tab can move to another space: opened as an overlay `{move: <tab>, to: <space>}`, the
  mod opens the chat's tab in that space, moves the chat's record to it and closes the old tab;
  the bridge keeps running. The macOS theme's spaces list uses it when a chat tab is dropped on
  a space (before, the drop did nothing: the theme only moved terminal panes).
- Repeated tool rows are folded. Calls of one tool in a row show as one row ("Ran 5 commands",
  "Youtube Analytics · overview ×10"), opening to one row per call: its own line, or for MCP
  tools the inputs that set it apart. Thoughts in a row show as one. The steps between two of
  Claude's replies fold into one line ("Used 15 tools · thought twice · 1 failed"); while Claude
  works, its last three steps stay unfolded. MCP tools read as "Server · tool" instead of
  `mcp__server__server_tool` (the full name shows on hover).
- A chat tab is named after the conversation instead of "Chat": switched from the terminal app it
  keeps the title the terminal app gave the tab, and a chat started as a chat takes its first
  message's first line. A name you gave the tab stays, and switching back to the terminal app lets
  it name the tab again.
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
