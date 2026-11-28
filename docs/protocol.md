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

- A chat tab is a tab whose pane is the `herdr-chat` mod (`pane.split {mod, props}`), with the
  bridge running in the same tab without a pane (`terminal.park`), so the tab shows the agent's
  status like any other.
- Mod → bridge: the mod writes one JSON line per file into `<state>/inbox/` with `exec("sh", …)`
  (the text as an argument, never in the script); the bridge sends each to claude's stdin in
  order. Typing into the bridge's terminal (`hc send`) would hit the terminal's ~4 KB line limit.
- Bridge → mod: the bridge appends every stdout line to `<state>/events.jsonl`; the mod follows
  it with `watchFolder` + `readTextFile`.
