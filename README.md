# herdr-chat

Claude Code as a chat in [Herdr](https://herdr.dev), in place of its terminal: your messages in
bubbles, Claude's replies as rendered Markdown with code blocks, tool calls as compact rows you
can open, permission requests as cards with Allow and Decline, and Stop. Switch any time between
the chat and Claude Code's own terminal app: the conversation moves with you.

Built with Claude Code 2.1.332 and Herdr 0.1.18 (herdr-core 0.1.22) on Linux.

## How it works

A chat tab holds this mod as its only pane. A small bridge (`bridge.py`, Python standard library
only), run by herdr-core without a pane, runs Claude Code headless in its stream-json mode, the
same mode Anthropic's Agent SDK uses. The bridge writes what the chat shows to
`~/.local/state/herdr-chat/<session>/` and reads your messages from an inbox folder there. Since
its terminal has no pane, Herdr's own agent lists don't see it, so it also writes the chat's
status and name to `status.json` there; layouts can show chats from it (Adwaita for Herdr lists
them in the Agents list and the rail and puts a status dot on the tab). Details:
[docs/protocol.md](docs/protocol.md).

**Slash commands and skills**: type `/` in the composer for the session's commands with their
descriptions, skills included; ↑↓ choose, Tab fills one in (to add arguments), Enter sends it,
Esc closes the menu.

**Files**: drop files on the chat to add them to your message: the composer shows each as a chip
with its name, and the message carries an `@` reference to it (relative to the chat's folder when
inside it); Claude Code reads them itself, text files and images alike. Ctrl+V does the same for
files copied in Files and for an image on the clipboard (saved to the chat's state folder first;
Linux, needs `wl-paste`). Sent messages show the files as chips above the text.

**Long chats** draw their last 40 rows; "Show earlier messages" at the top adds more.

**Questions and permissions**: when Claude asks a question with options (AskUserQuestion), the
chat shows it as a card: numbered options (several can be picked where Claude allows), your own
answer, Back / Next / Send. Permission requests and plans show as cards too. The newest card
takes the keyboard while the composer is empty: digits pick or answer (permission: 1 allow,
2 allow for this chat, 3 decline), Enter goes on or sends.

**Replies**: code shows in boxes with a Copy button, tables as grids; each message has a Copy
button while the pointer is over it. Coming back to a chat after five minutes or more, a card says
what happened meanwhile (messages, files edited, commands run) and jumps to where you left.

**Usage**: the composer shows how much of your 5-hour and 7-day usage windows is used, as Claude
Code reports it for this chat's account (the tooltip says when each resets).

**Model and effort**: the button next to the mode button shows the model and effort in use
("Opus 5.5 · High"); its menu switches either for this chat. New chats start with the last
choice.

**Permission modes**: the composer's mode button (or Shift+Tab) switches between Ask first,
Accept edits, Auto and Plan, as Claude Code's terminal app does; new chats start in the mode chosen
last. In Plan mode, Claude's plan arrives as a card to approve or send back. Bypassing all
permissions isn't offered: Claude Code allows it only for sessions started with
`--dangerously-skip-permissions`.

Switching to the terminal ends the bridge and replaces the tab by one running
`claude --resume <session>` in the same place; switching back (between turns) replaces it by a chat
that resumes the session headless, with its transcript as the chat's history. One mode at a time
per conversation.

## Requirements

- Herdr with herdr-core (`hc`) on this computer, `python3`, and Claude Code (`claude`) logged in.
- Local spaces only for now (not spaces on other machines).

## Install

```sh
scripts/install.sh            # copies mods/herdr-chat into ~/.config/herdr-app/mods
scripts/install.sh --remove
```

Start a chat in the shown space, in the focused terminal's folder:

```sh
herdr-app do mod.open '{"name":"herdr-chat"}'
```

or bind it in `keys.json`, e.g. `"ctrl-shift-j": "mod.open:herdr-chat"`. Inside a chat,
`herdr-chat.terminal` continues it in the terminal app. Layouts can offer more: Adwaita for Herdr
adds "Chat with Claude" to the tab bar's + menu, Claude's icon on chat tabs, and a chat/terminal
toggle for Claude Code tabs (`adwaita-tabs.chat`).

## Tests

```sh
python3 -m unittest discover tests   # the bridge; standard library only
node --test tests/view.test.mjs      # the chat view's logic (Herdr's modules stubbed)
```

## Limits

- Claude Code's stream-json control messages are the SDK's wire format, not a published API;
  a Claude Code update can change them (the protocol notes say what was checked, and when).
- Switching a terminal to a chat picks the folder's most recently used Claude Code session when
  the tab wasn't a chat before.
- A chat's bridge has no pane, so Herdr's built-in layouts don't list chats as agents; layouts that
  read `status.json` do (Adwaita for Herdr).
- Closing a chat's tab doesn't end its bridge by itself; Adwaita for Herdr stops bridges whose tab
  is gone. There is no list of past chats yet: their history stays in `~/.local/state/herdr-chat`
  and in Claude Code's own sessions (`claude --resume`).

## License

Apache-2.0. See NOTICE.
