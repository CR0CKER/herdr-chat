# Protocol notes

Confirmed on 2026-11-28 with Claude Code 2.1.332 (Agent SDK types from
`@anthropic-ai/claude-agent-sdk` 0.3.332, read, not installed) and herdr-core on Asahi Linux.
Re-check after Claude Code updates: this is the SDK's wire format, not a published API.

## Claude Code, headless

```
claude -p --input-format stream-json --output-format stream-json --verbose \
  --include-partial-messages --replay-user-messages --permission-prompt-tool stdio \
  --session-id <uuid>          # a new session; or --resume <uuid> to continue one
```

One JSON object per line in both directions.

**In (stdin)**
- A user message: `{"type":"user","message":{"role":"user","content":"…"},"parent_tool_use_id":null}`
  (content may also be a list of content blocks, e.g. text and images).
- Interrupt the running turn:
  `{"type":"control_request","request_id":"<id>","request":{"subtype":"interrupt"}}`
- Answer a permission request (echo its `request_id`):
  `{"type":"control_response","response":{"subtype":"success","request_id":"<id>","response":{"behavior":"allow","updatedInput":{…}}}}`
  or `{"behavior":"deny","message":"…"}`. `updatedPermissions` (from the request's
  `permission_suggestions`) makes an "allow for this session" answer.

**Out (stdout)**, as seen in the spike (one turn with a Write needing permission, an interrupted
turn, a resumed session):
- `system/init`: `session_id`, `model`, `cwd`, `tools`, `slash_commands`, `permissionMode`,
  `claude_code_version`, `capabilities`, … (also `system/status`, `system/hook_*`,
  `system/commands_changed`, `system/thinking_tokens`: ignorable for the view).
- `stream_event`: the API's streaming events: `message_start`, `content_block_start`
  (`text` | `thinking` | `tool_use`), `content_block_delta` (`text_delta` | `thinking_delta` |
  `input_json_delta` | `signature_delta`), `content_block_stop`, `message_delta`, `message_stop`.
- `assistant`: the finished message (`message.content`: `text`, `thinking`, `tool_use` blocks).
- `user`: the replayed user message (string content), and `tool_result` blocks after tools ran.
- `control_request` / `can_use_tool`: `request_id`, `request.tool_name`, `input`, `description`,
  `display_name`, `tool_use_id`, `permission_suggestions`. The CLI waits for the answer.
- `control_response`: acknowledgements of our requests (`subtype: success`, our `request_id`).
- `result`: one per turn: `subtype` (`success`; `error_during_execution` with
  `terminal_reason: aborted_streaming` after an interrupt), `is_error`, `result` (final text),
  `duration_ms`, `num_turns`, `total_cost_usd`, `usage`, `session_id`.
- `rate_limit_event`: ignorable.

## Herdr agent status (OSC 7501)

A program reports its status by printing `ESC ] 7501 ; state=<s> [:kind=<k>] [:app=<a>] [:msg=<m>] BEL`,
fields separated by `:` (`;` between fields is not accepted). States: `idle`, `working`, `done`,
`blocked`, `error`; kinds (blocked only): `permission`, `question`, `auth`. Confirmed with
`hc get <t> --json` → `"status": {"app": "herdr-chat", "kind": "permission", "state": "blocked"}`.
herdr-core notes a blocked terminal to the terminal that started it (`<hc>t1g is blocked`).

## Herdr side

- **A chat tab** is a tab whose only pane is the `herdr-chat` mod (`tab.new {mod, props}`). The
  bridge is a herdr-core terminal started with `hc run --bg --no-parent --label herdr-chat=<session>`
  and **no** `herdr.space` / `herdr.tab` labels: those adopt a terminal into a tab as a pane, and
  even parking it right after showed the tab split for a moment. Outside Herdr's spaces it is in
  neither `agents()` nor `terminals()`, so liveness is asked of herdr-core (`hc get <t> --json`).
- **Status for layouts**: the bridge writes `<state>/status.json` `{state, kind, title, pid, at}`
  on every change (state `ended` when it exits). Herdr's lists never see a pane-less terminal, so
  layouts that want chats in their agent lists read these files (Adwaita for Herdr's tab bar polls
  them once a second, checks the pid, and shares the result as shared `herdr-chat.chats`).
- **Mod → bridge**: one JSON line per file in `<state>/inbox/`, written with `writeTextFile` (it
  replaces an existing file only given its current text). Typing into a terminal (`hc send`)
  would hit the terminal's ~4 KB line limit.
- **Bridge → mod**: `<state>/view-NNNN.jsonl` (compact records, 256 KB chunks: `readTextFile`
  reads at most 1 MiB) and `<state>/live.json` (the reply being streamed), followed with
  `watchFolder`; `<state>/events.jsonl` is the raw log for debugging.
- **Switching chat ⇄ terminal** replaces the tab: a new tab in the old one's place (`tab.new`,
  `tab.move`, then `tab.close`), never a second pane in the same tab (that shows Herdr's split
  chrome). The work runs in this mod opened as an overlay `{switch: <tab>}`, so it outlives the
  tab it closes. The overlay is **2×2 px with `frame: "none"`**: Herdr reads a width or height up
  to 1 as a share of the window, so a "1×1" overlay is window-sized and its frame draws a grey
  line across the window.
- **Shift+Tab** (permission mode): the composer's text field (gpui-component's Input) binds
  Shift+Tab to outdent, so a key handler around it never hears it, and neither does `keys.json`.
  `cx.bind_keys` with context `HerdrChatComposer > <Input context>` catches it there (the
  context syntax is `Parent > Child`; a space between them doesn't parse, and the failure is
  silent unless the call's error is read). The chat root takes the keyboard on a click outside the
  composer (`track_focus`) and binds Shift+Tab in its own context `HerdrChat`. `keys.json`
  `mod:herdr-chat` binds it too, for when another element of the chat (the mode menu) has the
  keyboard. `bind_keys` installs app-wide: bind once per app (a flag on `globalThis`, which
  survives mod reloads: version it when the bindings change).
- **Permission modes**: `{"type":"control_request","request":{"subtype":"set_permission_mode","mode":…}}`;
  Claude Code answers and then reports `system/status` with `permissionMode`. Modes: default,
  acceptEdits, auto, plan, dontAsk; `bypassPermissions` is refused unless the session was started
  with `--dangerously-skip-permissions`.
- **Transcript import** (a terminal session opened as a chat): Claude Code keeps sessions in
  `~/.claude/projects/<cwd, non-alphanumerics as "-">/<session>.jsonl`; its user and assistant
  entries have the stream's shapes. Skipped: `isMeta`, `isSidechain`, command wrappers.
