# Claude Chat View

Last updated: 2026-12-09 07:13 PM CET

[![CI](https://github.com/CR0CKER/herdr-chat/actions/workflows/ci.yml/badge.svg)](https://github.com/CR0CKER/herdr-chat/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/github/license/CR0CKER/herdr-chat)](LICENSE)

Claude Code as a chat in [Herdr](https://herdr.dev), in place of its terminal: your messages in
bubbles, Claude's replies as rendered Markdown with code boxes and tables, tool calls as compact rows
you can open, and permission requests, questions and plans as cards you answer with a click or a
key. Switch a tab between the chat and Claude Code's own terminal app at any time: the conversation
moves with you.

Built with Claude Code 2.1.332 and Herdr 0.1.18 (herdr-core 0.1.22) on Linux. The mod is called
`herdr-chat`.

Claude Chat View is unofficial. It is not affiliated with Anthropic or Herdr.

## Contents

- [What you get](#what-you-get)
- [Requirements](#requirements)
- [Install](#install)
  - [Gemini chats](#gemini-chats)
  - [Dictation](#dictation)
  - [With a layout](#with-a-layout)
- [How it works](#how-it-works)
- [Limits](#limits)
- [Troubleshooting](#troubleshooting)
- [Tests](#tests)
- [License](#license)

## What you get

- **A chat instead of a terminal.** Replies stream in as Claude writes them. Code shows in boxes
  with a Copy button, tables as grids, and every message has a Copy button while the pointer is
  over it. Tool calls are one-line rows ("Read src/main.js", "Ran npm test") that open to show their
  input and output; Claude's thinking folds away the same way. Calls of one tool in a row become
  one row ("Ran 5 commands", "Youtube Analytics · overview ×10"), and the steps between two replies
  fold into one line ("Used 15 tools · thought twice"; the last three stay open while Claude
  works); each opens down to every call. A chat's tab keeps the conversation's name. Any part of a reply, a code box, a
  tool's input and output or Claude's thinking can be selected and copied (one box at a time;
  table cells and diffs can't be selected yet). In a table, a cell under the pointer shows a Copy
  button in its corner, and Copy table over the table's top right corner copies all of it (tab-separated, so it pastes into a spreadsheet as a grid). A link in a table opens in your default browser on a click. A command that runs for more than a few seconds
  shows its last lines under its row while it runs.
- **Cards for what needs you.** A permission request shows what Claude wants to do, with Allow,
  Allow for this chat and Decline. A question with options (AskUserQuestion) shows one question at
  a time, with its options, several where Claude allows, and room for your own answer. In Plan
  mode the plan arrives as a card to approve or send back: Approve switches the chat to Auto so
  Claude carries the plan out (Ask first in a Gemini chat, where Antigravity refuses Auto), and
  Approve, accept edits switches it to Accept edits. The newest card takes the keyboard
  while the composer is empty and the chat has the keyboard (never from another chat, or while
  you dictate): digits pick or answer, Enter goes on or sends.
- **The composer.** Enter sends, Shift+Enter starts a new line (on macOS, Option+Enter too), the
  square button or Esc stops Claude (as in the terminal app; Esc closes an open menu first, and
  what you typed stays). While Claude works, Enter adds your message to the running turn
  (at Claude's next step) and Alt+Enter (Cmd+Enter on macOS) queues it for after the turn;
  either can be taken back until Claude takes it in.
  Up and Down in an empty composer bring back the messages you sent. Type `@` for a picker of
  the folder's files.
  Type `/` for the session's slash commands and skills, with their descriptions (↑↓ choose, Tab
  fills one in, Enter sends it). Clear, beside Terminal, starts afresh as `/clear` does (click it
  twice within 3 s; the conversation stays in `/resume`). Claude chats only.
- **Dictation.** Hold Space in the composer, speak, release (or click the mic beside Send, speak,
  click again): your words appear at the cursor, not sent, so you can edit them first. A short tap
  still types a space; Esc cancels. Speech is transcribed on this computer, with NVIDIA's Parakeet
  or OpenAI's Whisper; nothing goes to a server. `/voice` downloads and switches models (see
  "Dictation").
- **Fork and resume.** `/fork` continues a copy of the conversation in a new tab, and this one
  goes on as it was. `/resume` lists the folder's earlier conversations, terminal ones included,
  newest first, and opens the chosen one in a new tab with its history.
- **Remote Control.** `/remote-control` (or `/rc`) lets you continue the chat on your phone (the
  Claude app) or in a browser: a card shows the link, with Copy, Open and Turn off, and the composer
  shows "Remote" while it's on (a click turns it off). Messages and answers from either side show on both. It stays on
  until you turn it off or the chat's Claude Code restarts (Resume, or a switch to the terminal and
  back); then the card offers to turn it on again.
- **Shell commands.** Start a message with `!` to run it as a command in the chat's folder, as in
  Claude Code's terminal app: it shows as a row with its output (Stop ends it), and Claude reads
  the command and its output with your next message; no turn starts for it. Each command starts
  in the chat's folder (a `cd` doesn't carry over) and runs without input, with your shell's
  `-c`, so aliases from `.zshrc` aren't there.
- **Files.** Drop files on the chat, or paste them (files copied in Files or Finder, or an image on
  the clipboard): each shows as a chip with its name, and Claude Code reads it, text and images alike. A
  screenshot's preview, dragged in on macOS, is copied into the chat's folder first, since macOS
  deletes it soon after.
- **Logseq blocks.** Paste a block reference (Logseq's "Copy block ref", `((…))`) and it shows as
  a chip with the block's own text, as plain text (a long one ends in … in the composer), in the
  composer and where you wrote it in the sent message. Click a sent chip to see the block with its
  children and its page. Claude gets the reference as you pasted it. Needs Logseq running with its
  API server on, and its token in `$LOGSEQ_API_TOKEN` or, on macOS, the Keychain (service
  `logseq-api-token`); without them the reference shows as pasted, with the reason. The
  [inbox panel](https://github.com/CR0CKER/herdr-inbox)'s link icon on a TODO puts its reference
  straight into the composer of the chat shown beside it, as a chip.
- **Modes, model and effort.** The mode button (or Shift+Tab) switches between Ask first, Accept
  edits, Auto and Plan. The model button shows the model and effort in use ("Opus 5.5 · High") and
  changes either for this chat. New chats start with your last choices. The models are the ones
  Claude Code itself offers, asked for each time a chat starts or resumes, so new versions need no
  update of this mod; a chat left running while Claude Code updates shows them once it is resumed.
- **Usage.** The composer shows how much of your 5-hour and 7-day usage windows is used, as Claude
  Code reports it for the chat's account.
- **Since you left.** Back on a chat after five minutes or more, a card says how long you were
  away, what Claude wrote, which files it edited and how many commands it ran, and jumps to where
  you left.
- **Chat or terminal.** Switching to the terminal resumes the same session in Claude Code's own app
  in the same tab; switching back resumes it as a chat, with its history. Switching a plain Claude
  Code tab to a chat continues the session that tab runs (empty if nothing was sent yet).

<sub>[↑ Back to contents](#contents)</sub>

## Requirements

- Herdr with herdr-core (`hc`) on this computer.
- Claude Code (`claude`), logged in: with `/login`, or with `ANTHROPIC_API_KEY` set in your shell
  profile (`~/.zshrc` and the like). A chat signs in as your terminal does: with your claude.ai
  subscription (which shows the 5h / 7d usage line) unless you said yes to the key when the
  terminal app asked; a key you said no to is never used. With no subscription login (it lapsed,
  or you never had one) the chat uses the key from your shell, even when Herdr was opened from
  the Dock. The key goes into Claude Code's environment only, never onto a command line or into
  the chat's files.
- For Gemini chats only: Google's Antigravity CLI (`agy`) and a Gemini API key (see "Gemini chats").
- `python3` (the bridge uses the standard library only). On macOS it comes with the Xcode Command
  Line Tools (`xcode-select --install`).
- On Linux, `wl-paste` (wl-clipboard) for pasting files and images. On macOS, pasting uses
  `osascript`, which comes with the system.
- Local spaces only for now (not spaces on other machines).
- For dictation only: `ffmpeg`, and a model downloaded with `/voice` (Whisper also needs
  whisper.cpp's `whisper-cli`; see "Dictation").

<sub>[↑ Back to contents](#contents)</sub>

## Install

```sh
scripts/install.sh            # copies mods/herdr-chat into ~/.config/herdr-app/mods, adds its keys
scripts/install.sh --remove   # removes it (the chats' history stays)
```

Start a chat in the shown space, in the focused terminal's folder:

```sh
herdr-app do mod.open '{"name":"herdr-chat"}'
```

or press Shift+Cmd+T (Ctrl+Shift+T on Linux), which the installer binds to that in `keys.json`.
Inside a chat, `herdr-chat.terminal` continues it in the terminal app.

### Gemini chats

A Gemini chat is the same chat with Google's Antigravity CLI (`agy`) as its agent in place of
Claude Code: replies, thinking, tool rows, permission cards (Allow / Decline), Stop, the modes
(Ask first, Accept edits, Auto, Plan), its models and thinking levels, its slash commands, `!`
commands and files all work as in a Claude chat. Press Shift+Cmd+G (Ctrl+Shift+G on Linux), or:

```sh
herdr-app do mod.open '{"name":"herdr-chat-gemini"}'
```

Setup, once:

1. Install the Antigravity CLI: `brew install --cask antigravity-cli` (or Google's installer, which
   puts `agy` in `~/.local/bin`).
2. Put your Gemini API key in the Keychain, in a terminal (it asks for the key, so it stays out of
   your shell history; `!` in Claude Code can't take the input):

   ```sh
   security add-generic-password -a "$USER" -s gemini-api-key -U -w
   ```

   On Linux, set `GEMINI_API_KEY` in the environment Herdr starts with instead. The key goes to
   `agy` only, never into the chat's files or logs. Without a key, `agy` uses its own login
   (`agy acp --login`), which may land on Google's free tier.

A Gemini chat switches to Antigravity's terminal app and back, as a Claude chat does with Claude
Code's (a layout's chat/terminal button, or the chat's Terminal button): the terminal app opens the
chat's conversation (`agy --conversation <id>`) on the chat's model and mode, signed in with the
same Keychain key, for that run only (`--settings '{"modelProvider":"gemini"}'`; agy's saved
settings stay as they are). Back in the chat, it shows what was said in the terminal app too. An `agy`
started in a tab by hand switches to a chat on the conversation it runs, its history shown. That
one may be signed in with your own Google account instead: the chat goes on with the key, so a
model only your account has (Gemini 4, for one) isn't there.

Antigravity lists every Gemini model, but Google may refuse some for your key (on 2026-12-02 an org
key was refused every Gemini 4 model). When it refuses the chat's model, the chat says so, moves to
one that answers (Antigravity's own default for the key, else the next one) and sends your message
again; Gemini then sees that message twice, since the refused try stays in the conversation. The
refusal is remembered for a week (`~/.local/state/herdr-chat/antigravity-refused.json`): later
chats don't start on that model (the model menu still lists it). Picking it anyway tries again,
and a model that answers is no longer remembered as refused.

A Gemini chat remembers its own last mode, model and thinking level, apart from Claude chats'. A new chat starts with them where Antigravity allows it
and quietly keeps Antigravity's own otherwise (Auto, for one, needs Antigravity's terminal sandbox,
which Google hasn't rolled out to every account). Usage windows aren't shown (Antigravity reports none).

### Dictation

Type `/voice` in a chat and pick a model: Enter downloads it (with its progress in the list) and
then uses it; on a downloaded model, Enter switches to it. Then hold Space in the composer, wait
for the red dot and "Listening…" (the microphone takes a moment to open), speak, and release.
Or click the mic beside Send, speak, and click it again. "Transcribing…" shows while the model
works; then the words appear where the cursor was, with spaces around them as needed. You can
keep typing meanwhile: your text stays, and the words go in at the cursor. Esc cancels. If the
composer loses the keyboard while you hold Space (a click elsewhere, another tab), the recording
ends there as if you had released Space, and its words still land in this composer. The mic appears once a model works.

| Model in `/voice` | Size | Languages | Notes |
|---|---|---|---|
| Parakeet v3 (the default) | 487 MB | 25 European languages, found by itself | Most accurate here in English; about 1.5 s for a short clip on an Apple M4 |
| Whisper large-v3-turbo | 574 MB | 99 languages | For languages Parakeet lacks (Arabic, Asian languages, Turkish…); needs `brew install whisper-cpp`; about 2.2 s |
| Parakeet small (English) | 108 MB | English only | Quicker on slow computers |

Parakeet runs through [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx): `/voice` downloads
its prebuilt program (version 2.0.3, about 20 MB) with the first Parakeet model. Every download
is checked against a SHA-256 written in `bridge.py` and refused if it differs; nothing is unpacked
before that. Models and program go to `~/.local/share/herdr-chat/voice/`.

Everything stays on this computer: ffmpeg records the microphone into the chat's folder
(`~/.local/state/herdr-chat/<chat>/dictation-<n>.pcm`, readable by you only), the model
transcribes it, and the recording is deleted as soon as it's done, cancelled, or fails.

macOS: `brew install ffmpeg` (and `whisper-cpp` for Whisper). The first dictation asks macOS for
microphone access for Herdr: allow it.

Linux (tried on Fedora Asahi Remix 43, ARM64, with PipeWire and Parakeet v3; Whisper not yet tried on Linux):

- ffmpeg with PulseAudio or ALSA input (`ffmpeg -hide_banner -devices` lists `pulse` or `alsa`).
  PulseAudio is used when there (PipeWire provides it too), else ALSA, each with its default
  microphone. sherpa-onnx is downloaded for x86-64 and ARM64.
- For Whisper: whisper.cpp from your distribution if its package has `whisper-cli`, else built
  from source (`git clone https://github.com/ggml-org/whisper.cpp && cd whisper.cpp && cmake -B build && cmake --build build -j --config Release`,
  then put `build/bin/whisper-cli` on your PATH).
- A Flatpak or Snap Herdr needs microphone access granted to it.

Settings: `~/.config/herdr-chat/voice.json`, read at every dictation. `/voice` writes `model`;
the others you add by hand:

```json
{ "model": "parakeet-v3", "language": "auto", "mic": "pulse:alsa_input.usb-Mic-00.mono" }
```

| Key | What it does |
|---|---|
| `model` | `parakeet-v3`, `whisper-large-v3-turbo` or `parakeet-en-small`. Default: the first downloaded one in that order. |
| `language` | Whisper only: `auto` (the default) or a language code such as `de`, for short clips Whisper might otherwise take for another language. Parakeet always finds the language itself. |
| `mic` | Another microphone, as ffmpeg's `<format>:<device>`: `pulse:<source>` on Linux (`pactl list short sources`), `avfoundation::1` on macOS (`ffmpeg -f avfoundation -list_devices true -i ""`). Default: the system's input. |

A file rather than environment variables: Herdr started from the Dock doesn't see variables set
in a shell profile.

### With a layout

Herdr's own layouts show a chat as an ordinary tab. Two layouts do more:
[Adwaita for Herdr](https://github.com/CR0CKER/adwaita-for-herdr) and the
[macOS theme for Herdr](https://github.com/CR0CKER/herdr-macos-theme) add "Chat with Claude" to the
**+** menu, Claude's icon and the chat's status on chat tabs, a button that switches a Claude Code
or `agy` tab between chat and terminal (`agy` from the macOS theme's 2026-12-02 version), and chats in the Agents list and on the rail, with what a waiting
chat waits for.

<sub>[↑ Back to contents](#contents)</sub>

## How it works

A chat tab holds this mod as its only pane. A small bridge (`bridge.py`) runs Claude Code headless
in its stream-json mode, the mode Anthropic's Agent SDK uses, as a herdr-core terminal without a
pane. In a Gemini chat it runs `acp_shim.py` instead, which speaks the same stream-json to the
bridge and the Agent Client Protocol (ACP) to `agy acp`, so the bridge and the chat work the same. It writes what the chat shows to `~/.local/state/herdr-chat/<session>/` and reads your
messages from an inbox folder there. Since its terminal has no pane, Herdr's own agent lists don't
see it, so it also writes the chat's status to `status.json` there, for layouts to show: when a
turn ends, how Claude's reply opens, for a layout's "has finished" notification.
Everything the chat sends and receives is in [docs/protocol.md](docs/protocol.md).

The chats' folders are readable by you alone (`0700`), since they hold whole conversations. Each
chat keeps a raw log for debugging (`events.jsonl`), capped at 10 MB plus one older file, and
deleted 14 days after the chat ended; the chat's own history stays.

<sub>[↑ Back to contents](#contents)</sub>

## Limits

- The stream-json control messages are the Agent SDK's wire format, not a published API: a Claude
  Code update can change them. `docs/protocol.md` says what was checked, and with which version.
- One mode at a time per conversation: a session runs as a chat or in the terminal app, not both.
- Bypassing all permissions isn't offered: Claude Code allows it only for sessions started with
  `--dangerously-skip-permissions`.
- A closed chat comes back with `/resume` from a chat in the same folder. Chats in other folders
  need a chat there first.
- Long chats show their last 40 rows; "Show earlier messages" adds more.
- Gemini chats: Antigravity's ACP is checked against `agy` 1.5.21; an update can change it
  (`docs/protocol.md`). A Gemini chat has no usage line, and its
  permission cards have Allow and Decline only (no "Allow for this chat"). Its thinking levels are the ones its model
  reports when the chat starts.
- Dictation starts on Space's first auto-repeat, so after your keyboard's repeat delay, and the
  microphone takes a moment more to open: start speaking at "Listening…", or your first word may
  be lost. With key repeat turned off (System Settings → Keyboard), holding Space never starts it.
  A recording stops by itself after 5 minutes. Dictation is on macOS and Linux only, and on Linux
  untested so far: whether Herdr reports a held Space there (Wayland, X11) isn't known yet.
- macOS: written for it, not yet tried on a Mac (pasting files and images, and starting Claude Code
  when Herdr was opened from the Dock).

<sub>[↑ Back to contents](#contents)</sub>

## Troubleshooting

- **"This conversation is open in Claude Code's terminal app"**: another Claude Code has the
  session. Close it there (or end it), then press Resume in the chat.
- **"Couldn't start Claude Code"**: `claude` isn't on your login shell's PATH or in its usual
  places (`~/.local/bin`, `~/.claude/local`, Homebrew). Check `command -v claude` in a new terminal.
- **"Not logged in · Please run /login"**: the chat's Claude Code has neither a stored login nor
  an API key. Run `claude /login`, or export `ANTHROPIC_API_KEY` in your shell profile, then press
  Resume in the chat (a chat reads the key when its Claude Code starts). A key exported in
  `~/.zprofile` or `~/.zshenv` is found faster than one in `~/.zshrc` (0.03 s against about 0.6 s).
- **An MCP server or tool works in the terminal but not in a chat** (401, "Missing environment
  variables", an empty `${VAR}`): a chat's Claude Code gets only `PATH` and `ANTHROPIC_API_KEY`
  from your shell, not the other variables your profile exports. Have the server fetch its secret
  itself, e.g. an HTTP server's `headersHelper` in `~/.claude.json` instead of a `headers` entry
  with `${VAR}`: `"headersHelper": "printf '{\"Authorization\":\"Bearer %s\"}'
  \"$(/usr/bin/security find-generic-password -a \"$(/usr/bin/id -un)\" -s my-key -w)\""` reads
  it from the macOS Keychain however Claude Code was started. Check with `claude mcp list`, then
  press Resume in the chat.
- **No 5h / 7d usage line in the composer**: the chat signed in with an API key, which has no
  usage windows. It uses the key only when you approved it in the terminal app or have no
  subscription login (check with `env -u ANTHROPIC_API_KEY claude auth status`); after `/login`,
  press Resume in the chat.
- **"Claude Code didn't stop within 8 s, so it was ended"**: Stop got no answer; Resume goes on
  with the conversation.
- **"Antigravity's CLI (agy) isn't installed"**: install it (see "Gemini chats"); the chat looks on
  your login shell's PATH and in `~/.local/bin`.
- **"Antigravity refused the Gemini API key"** or a 403 in a Gemini chat: check the Keychain item
  (`security find-generic-password -s gemini-api-key` shows it without the key) and that the key is
  allowed to use the Gemini API (a key limited to other Google APIs is refused).
- **"Error 403 … Request rejected in accordance with our terms of use and policies"** in a Gemini
  chat's reply: Google refused the model for your key. On 2026-12-02 an org key got this for every
  Gemini 4 model (Neon, Carbon, Hydrogen, Argon) even for a one-word prompt, while Gemini 3.x
  answered; Antigravity lists the models either way. The chat moves to a model that answers and
  sends the message again (see "Gemini chats"); ask whoever manages the key to enable the model.
- **An `agy` tab switched to a chat starts a new conversation**: the chat found no conversation in
  the tab's `agy` (none yet before the first message, or its log in
  `~/.gemini/antigravity-cli/log` is gone). A Gemini chat an older version turned into a terminal
  tab ("No conversation found with session ID") goes back to its chat with the same switch.
- **"Couldn't reopen the Antigravity session"**: Antigravity no longer has the chat's session; the
  chat goes on in a new one (the history stays on screen, Gemini doesn't remember it).
- **No mic beside Send, and holding Space only types spaces**: no model works yet. `/voice`
  says why on each row (not downloaded, or Whisper without `whisper-cli`); `ffmpeg` must be
  installed too (the chat looks on your login shell's PATH as well).
- **"Couldn't start dictation"**: the notice says why. "ffmpeg couldn't record" means the
  microphone didn't open: on macOS allow Herdr in System Settings → Privacy & Security →
  Microphone; on Linux check the device (`mic` in `voice.json`), or a Flatpak/Snap's microphone
  permission.
- **"Couldn't download …"**: the notice says why; `checksum mismatch` means the file wasn't the
  one pinned in `bridge.py` and was thrown away. `~/.local/share/herdr-chat/voice/download.log`
  has the details. Choose the model again in `/voice` to retry.
- **The mic shows but holding Space types spaces and never says "Listening…"**: key repeat is
  off, or (Linux) Herdr doesn't report the held key. Hold-Space needs both; the mic works anyway.
- **Dictation inserts nothing**: the model heard only silence (Whisper's "Thank you." and similar
  on a quiet recording are dropped on purpose), or the wrong microphone recorded: on macOS the system's input
  device is used, so check which one is selected (Bluetooth headphones' microphones count).
- **"Transcribing…" takes long**: Parakeet is quicker than Whisper, and "Parakeet small" quicker
  still (`/voice`); the first dictation after a download also takes a few seconds longer once.
- **A chat tab shows nothing**: look at `~/.local/state/herdr-chat/<session>/events.jsonl` (the
  raw log) and the `bridge` records in its `view-*.jsonl` for the error.
- **Up, Down, Tab or Esc do nothing in the "/" or @ menu** (Option+Enter no new line): Herdr rebuilt
  its keymap and dropped the chat's keys. A chat binds them again when `keys.json` changes, so
  saving it unchanged brings them back (or restart Herdr). What else rebuilds the keymap isn't
  known yet (2026-12-01). If binding fails outright, a "Chat keys not bound" notice says why.

<sub>[↑ Back to contents](#contents)</sub>

## Tests

```sh
python3 -m unittest discover tests   # the bridge, the Antigravity translator (acp_shim.py), install.sh
node --test tests/view.test.mjs      # the chat view's logic (Herdr's modules stubbed)
uvx ruff check mods tests            # lint (ruff.toml)
uvx mypy==2.4.1 --strict mods/herdr-chat/bridge.py mods/herdr-chat/acp_shim.py   # types (the mods)
uvx mypy==2.4.1 --check-untyped-defs mods/herdr-chat/bridge.py mods/herdr-chat/acp_shim.py tests/test_*.py
```

CI runs all of these on every pull request (`.github/workflows/ci.yml`), plus shellcheck on
`scripts/install.sh` and `scripts/typecheck.sh`, actionlint and zizmor on the workflow files, and gitleaks over the whole git
history. GitHub's CodeQL scans the JavaScript and Python. The CI tools' versions are in
`requirements-ci.in`, hash-locked in `requirements-ci.txt`; actionlint and gitleaks are release
downloads checked against a pinned SHA-256.

`scripts/typecheck.sh` type-checks the chat view (`main.js`) with TypeScript 7 (pinned, hash-locked
in `package-lock.json`, installed with `npm ci`) against the `gpui-kit.d.ts` that Herdr writes beside
the installed mod. It runs only locally, since CI has no Herdr to write that file. `main.js` isn't
clean yet, so the script fails only when the error count rises above `scripts/typecheck-baseline`.
When the count falls, `scripts/typecheck.sh --update` lowers the baseline; commit it with the change.

<sub>[↑ Back to contents](#contents)</sub>

## License

Apache-2.0. See NOTICE.

<sub>[↑ Back to contents](#contents)</sub>
