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
- Ask for the session's commands (the Agent SDK's first request; sent by the bridge at start):
  `{"type":"control_request","request_id":"<id>","request":{"subtype":"initialize"}}`. The
  answer (`control_response`, our `request_id`) has `commands`: `{name, description,
  argumentHint, builtin?, aliases?}` for every slash command, skills included (86 on 2026-11-29;
  `system/init`'s `slash_commands` has the names only), plus models, agents, account.
- A slash command is sent as an ordinary user message (`"content":"/name args"`): Claude Code
  expands it (a skill loads) as in the terminal app.
- **Permission suggestions** (`permission_suggestions` on `can_use_tool`, seen 2026-11-30 for a
  Bash command): `addRules` with `destination: "localSettings"` (saved to the project for good),
  `addDirectories` (session), and `setMode acceptEdits` (session). "Allow for this chat" sends only
  the rules and folders, each with `destination: "session"`: Claude Code then allowed the same
  command again without asking, wrote no settings file and kept the mode. Not offered when the
  request has `suppress_always_allow_rule`. A decline's `message` reaches Claude word for word.
- **Plans** (`ExitPlanMode`, no suggestions): Approve sends `updatedPermissions: [{type: "setMode",
  mode: "auto" | "acceptEdits", destination: "session"}]` (checked: Claude Code switched to
  acceptEdits and did the work); a Gemini chat's Approve sends `default` instead (agy refused
  auto). Keep planning denies with the typed feedback.
- **Withdrawn requests**: `{"type":"control_cancel_request","request_id":…}` (ChmaraX/herdr-chat's
  finding, not provoked here) closes the card as withdrawn.
- **AskUserQuestion** (a question with options) arrives as a `can_use_tool` request like a
  permission (`tool_name: "AskUserQuestion"`, `requires_user_interaction: true`, `input.questions`:
  up to 4 of `{question, header, options: [{label, description}], multiSelect}`). Answer with
  `allow` and `updatedInput: {...input, answers: {<question>: <answer>}}`: several picks as
  labels joined with ", ", an own answer as plain text. Claude Code hands them to the model as
  the tool's result (checked 2026-11-29 for one pick, several picks and an own answer).
- **Model**: `{"type":"control_request","request_id":"<id>","request":{"subtype":"set_model","model":"sonnet"}}`;
  the answer names the resolved model (`"response":{"model":"claude-sonnet-5-5"}`), and each
  `assistant` message carries its model. The `initialize` answer lists the models (`value`,
  `resolvedModel`, `displayName`, `description`, `supportedEffortLevels`; absent where a model has
  no effort). The bridge writes them to `<state>/models.json`.
- **Effort**: `--effort <low|medium|high|xhigh|max|auto>` at start; mid-session
  `{"subtype":"apply_flag_settings","settings":{"effortLevel":"low"}}`, answered with a bare
  `success`. Nothing reports the effort in force (`system/init` has no field; `/effort` without a
  level prints its usage; the debug log doesn't show it); its effect was measured instead: the same
  reasoning prompt took 94/114 output tokens at low and 413/461 at max (2026-11-29). `/effort low`
  as a message also works ("Set effort level to low (this session only)") but would show as a turn.
  The bridge records `{"k":"model"}` / `{"k":"effort"}` when Claude Code accepts a change, and the
  effort it was started with.
- **Launch details** (found by ChmaraX/herdr-chat, checked here 2026-11-30): `--thinking-display
  summarized` (hidden flag; without it thinking blocks arrive empty); environment
  `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1` adds `system/session_state_changed {state: running |
  idle}`: `idle` comes after the turn's `result` and is the real end of a turn (a queued message
  can start another turn after a `result`); `NODE_OPTIONS` is removed (it breaks the CLI on Node).
  The bridge records states as `{"k":"state"}`; the chat's "working" follows them when present.
- **One writer per session**: two Claude Code processes on one session both write its transcript,
  and Claude Code doesn't stop it. Its registry `~/.claude/sessions/<pid>.json` (`pid`,
  `sessionId`, `kind`, `entrypoint`: `cli` for the terminal app, `sdk-cli` headless; both `kind:
  "interactive"`) says who has a session open. Before resuming, the bridge waits up to 8 s for
  other live holders (pid alive and named claude) to go, then refuses with the holder's pid; the
  chat offers Resume (checked 2026-11-30 with a headless holder). The registry can't stop two
  bridges that start together (neither Claude Code has registered yet: a double-clicked Resume,
  2026-12-21), so each bridge first takes an exclusive `flock` on `<state>/bridge.lock` and holds
  it while it runs; a second bridge of the chat writes `already-running` to the raw log and exits.
- **Messages while Claude works** (ChmaraX/herdr-chat's finding, checked 2026-11-30): a `user`
  record with `"priority": "next"` folds into the running turn at its next tool step (steering);
  `"priority": "later"` runs as its own turn afterwards (the session stays `running` between).
  With a `"uuid"`, `{"subtype":"cancel_async_message","message_uuid":…}` takes it back; the
  answer says `{"cancelled": true}` if it was in time. Claude Code's echo carries its own uuid, so
  the chat matches pending messages to echoes by text (recorded at most a second before sending).
  The bridge records take-back answers as `{"k":"unqueued","uuid","ok"}`.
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
  A slash command comes back wrapped: `<command-message>name</command-message>\n<command-name>/name</command-name>`
  plus `\n<command-args>…</command-args>` when it had arguments (the terminal app's transcripts put
  `<command-name>` first). The bridge shows it as typed (`/name args`).
- `conversation_reset` (checked 2026-11-30): what a `/clear` gets instead of an echo:
  `{trigger: "clear", new_conversation_id, user_message_uuid, session_id}` (the old session).
  Claude Code then goes on under a **new session id**: the next `system/init`'s `session_id` (not
  `new_conversation_id`), with its own transcript file from the start, which `--resume` takes
  even when nothing was sent after the clear. The bridge records `{"k":"reset"}`; the chat drops
  the rows before it, counts it as the echo of a pending `/clear` (or its aliases `/reset`, `/new`), and puts the new session
  in `meta.json` (`session`; `chat` keeps the session the chat started with, which names its
  folder), so Resume and the terminal app go on after the clear.
- `control_request` / `can_use_tool`: `request_id`, `request.tool_name`, `input`, `description`,
  `display_name`, `tool_use_id`, `permission_suggestions`. The CLI waits for the answer.
- `control_response`: acknowledgements of our requests (`subtype: success`, our `request_id`).
- `result`: one per turn: `subtype` (`success`; `error_during_execution` with
  `terminal_reason: aborted_streaming` after an interrupt), `is_error`, `result` (final text),
  `duration_ms`, `num_turns`, `total_cost_usd`, `usage`, `session_id`.
- `rate_limit_event`: the account's usage windows, after each request:
  `rate_limit_info.unifiedWindows.five_hour` and `.seven_day`, each `{utilization: 0–1, resetsAt:
  <seconds>, status: allowed | allowed_warning | rejected, surpassedThreshold?}` (the top-level
  `utilization` is missing on plain `allowed` events; the windows always had it, 120 events
  checked 2026-11-30). The bridge writes them to `<state>/usage.json`; the composer shows
  "5h 81% · 7d 53%" (warning colour at 90% or when not `allowed`; a window past its reset counts
  as 0%; the tooltip says when each resets).
- Live output of a running Bash command (checked 2026-12-01, 2.1.333; found by ChmaraX/herdr-chat):
  no output streams, but a foreground command that runs past ~3 s becomes a task:
  `system/task_started {task_id, tool_use_id, task_type: "local_bash"}`. `control_request
  {subtype: "get_task_output", task_id}` then answers `{output, total_bytes, truncated}` with
  everything so far (cumulative, not a delta); `system/task_notification {task_id, status}` ends it,
  just before the tool's `tool_result`. The bridge polls once a second (request ids
  `herdr-chat-task-<n>`, whose errors make no error card) and writes the last 8 lines (colour codes
  dropped, a line redrawn with `\r` as its last state) to `<state>/tasks.json`,
  `{tool_use_id: {text, lines}}`, replaced whole and emptied when the task ends or a bridge starts.
  The tool row shows them under its title while it runs, with "… N earlier lines". Commands under
  ~3 s show only the spinner.
- `/fork` and `/resume` (checked 2026-12-02, 2.1.333) are the chat's own, not sent. A fork is
  `--resume <old> --fork-session --session-id <new>`: Claude Code accepts our id, keeps the
  context and leaves the original alone, but writes the copy's transcript only with its first
  message. So the chat's record keeps `forkFrom`, and the bridge (`--fork-from`) starts it as a copy,
  showing the original's history, until `<new>.jsonl` exists; the terminal switch does the same.
  `/resume` lists `~/.claude/projects/<cwd as a key>/*.jsonl` (`bridge.py --sessions <cwd>
  [<exclude>]`: newest first, named by the first message as the import reads it, empty ones left
  out) in the "/" menu's place, and opens the chosen one in a new tab (`--resume --import`).
- Remote Control (recorded 2026-12-02 with Claude Code 2.1.334 and the Claude app; the recording is
  `tests/fixtures/remote-control.jsonl`, ids and links replaced). `control_request remote_control
  {enabled: true, name}` answers `{session_url, connect_url, environment_id, bridge_epoch,
  bridge_session_id}`; `system/bridge_state` reports `ready`, then `connected` (also `failed`,
  `policy_disabled`, with `detail`). Asked again while on: the same link. `{enabled: false}`
  answers a plain success and no `bridge_state`; on again gives a new link (`bridge_epoch` 2).
  Refusals come as an error answer ("cannot be enabled from inside a remote session", "isn't
  available in <mode> yet"). Nothing is reported when the process ends: a restarted Claude Code
  has it off. A message from the phone arrives as an ordinary `user` record (`isReplay: true`,
  `origin: {kind: "human"}`) inside the usual running/idle turn. A permission request answered on
  the phone reaches the chat as `control_cancel_request` (the chat says "Answered on another
  device" while Remote Control is on); one answered in the chat closes the phone's prompt. The chat's
  requests use ids `herdr-chat-remote-<n>` (no generic error card); the bridge records `{k:
  "remote", on, url | error}` and `{k: "remote_state", state, detail}`.

## Antigravity (Gemini chats), ACP

Checked on 2026-12-02 with Antigravity CLI (`agy`) 1.5.21 on macOS, using a Gemini API key.
`agy acp` speaks the Agent Client Protocol (JSON-RPC 2.0 over stdio, protocolVersion 1).
`acp_shim.py` is the client; the bridge runs it in Claude Code's place (`--backend antigravity`),
and it speaks Claude Code's stream-json back (the subset above that the bridge reads).

Start: `agy acp --disable-telemetry`, with `GEMINI_API_KEY` in its environment, then
`initialize` (we declare no `fs` or `terminal` capabilities: agy reads and writes files itself),
`authenticate {methodId: "gemini-api-key"}`, and `session/new {cwd, mcpServers: []}` or, for a
resumed chat, `session/load {sessionId, cwd, mcpServers: []}`. `initialize` reports
`loadSession: true`; `session/load` replays the history as `session/update`s before it answers,
which the shim drops (the chat shows its own history) unless it imports them (see below). The session id is saved in `<state>/acp.json`;
the chat keeps its own session id (the init event carries it), so `/clear` needs no new chat record.

`session/new`'s answer: `modes` (`default`, `accept-edits`, `auto`, `plan`), `models`
(model × level ids), and `configOptions` with `model` and `thought_level` (low/medium/high/xhigh
offered per model). The shim uses the config options: `session/set_config_option {configId, value}`
for the chat's model and effort, `session/set_mode {modeId}` for its mode. With an API key the
answer's `_meta.antigravity.tier` is absent; with agy's own Google login it was
`{"name": "Antigravity Starter Quota", "id": "free-tier"}` (2026-12-01).

| ACP | stream-json the shim writes |
|---|---|
| `agent_message_chunk` / `agent_thought_chunk` | `stream_event` (message_start, content_block_start, text/thinking deltas), then one `assistant` message when a tool call, permission or the turn's end comes |
| `tool_call` (`kind` read/edit/execute/search/fetch, `title`, `locations`, `rawInput`) | `assistant` with a `tool_use` named Read/Edit/Bash/Grep/WebFetch (else agy's title) |
| `tool_call_update` with status completed/failed | `user` with a `tool_result` (its `content` text, a diff's path and new text, else `rawOutput`) |
| `session/request_permission` (`toolCall`, `options` with kind allow_once/allow_always/reject_once) | `control_request` `can_use_tool`; the answer picks the option of the matching kind |
| `available_commands_update` | the answer to the bridge's `initialize` (commands.json), sent again on each update |
| `session/prompt`'s answer (`stopReason`) | `result` (`cancelled` → `terminal_reason: aborted_streaming`), then `session_state_changed: idle` |

Messages sent while a prompt runs wait for its end (ACP has no steering); a waiting one can be taken
back (`cancel_async_message`). Stop sends `session/cancel` and answers any waiting permission
request with `cancelled`; agy then ends the prompt with `stopReason: cancelled` (0.3 s in the check).
agy 1.5.21 sends no `rate_limit_event` equivalent; its `usage_update` (context used/size) and
`session_info_update` (a title) aren't used.

**Models refused for the key.** agy lists every model whatever the key may use. A refused one
answers a prompt with the text "⚠ agent executor error: … Error 403, … PERMISSION_DENIED" and
`stopReason: end_turn`. The shim marks it (`antigravity-refused.json` beside the chats' folders,
for 7 days), sets the model to agy's default for the key (the `currentValue` of `session/new`)
or the next not refused, says so (a `control_response` error, request id `acp-model`), tells the
bridge the model (`system`/`status` with `model`, which the bridge maps to a `model` record) and
sends the prompt again, once.

**The terminal app and back.** ACP session ids are agy's conversation ids
(`~/.gemini/antigravity-cli/conversations/<id>.db`), so the two share conversations both ways:

- Chat → terminal: `agy --conversation <acp.json's id> --model <its model> [--mode <its mode>]`
  (without `--model` the terminal app takes its own model, which the key may be refused).
  `--model` takes a bare model id or one with a level (`gemini-3.1-pro`, `gemini-3.1-pro-low`). The terminal app signs in with agy's own
  login (keyring OAuth) unless told otherwise; `--settings '{"modelProvider":"gemini"}'` with
  `GEMINI_API_KEY` in its environment makes it use the key (its log: `authMethod=gemini_api_key`),
  and `--settings` applies to that run only (`~/.gemini/settings.json` stays as it was). Checked
  2026-12-02, agy 1.5.22.
- Terminal → chat: agy keeps no record per process. Each run writes
  `~/.gemini/antigravity-cli/log/cli-<start time>.log`, whose first line is "Starting language
  server process with pid <pid>" (the agy process itself) and which names the conversation as it
  goes ("Created conversation <id>", "Sending user message to conversation <id>"); the last one
  named is the one it runs. None before its first message. Fallback: `--conversation` in its argv.
  The chat then sends `session/load` with that id; with `--import` the shim first emits
  `{"type": "system", "subtype": "history_replay"}` (once the replay begins: a failed load leaves
  the view alone), on which the bridge starts the view over (new generation in `view.json`, its own
  start record first), then turns the replay into the chat's records: `user_message_chunk`s (gathered) → `user`, the rest as in the table above,
  without stream events. A conversation agy's terminal app holds open can be loaded over ACP (it
  answered and replayed, 2026-12-02); the switch closes the tab first anyway.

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
- **Status for layouts**: the bridge writes `<state>/status.json` `{state, kind, title, msg, pid, at}`
  on every change (state `ended` when it exits). `title` is the chat's first message; `msg` is
  what a `blocked` chat waits for, and, when a turn ends (`done`), how Claude's reply opens: its
  first line with words, without markdown, at most 140 characters (none when the reply has no
  text). That summary is in `status.json` only, not in the OSC 7501 status Herdr reads. Herdr's lists never see a pane-less terminal, so
  layouts that want chats in their agent lists read these files (Adwaita for Herdr's tab bar polls
  them once a second, checks the pid, and shares the result as shared `herdr-chat.chats`).
- **Dictation** (hold Space in the composer, or the mic button): the mod runs the bridge one-shot,
  `bridge.py --dictate start|stop|cancel <chat folder> <n>` (`n` counts the chat's dictations, so a
  late `stop` or `cancel` can't touch the next recording). `start` checks that the chosen model and
  its program (sherpa-onnx or `whisper-cli`) and `ffmpeg` are there, stops and deletes leftovers of
  a crash (only a pid whose command line is ffmpeg writing that recording is signalled), then starts
  `ffmpeg -f avfoundation -i :default` (macOS) or `-f pulse|alsa -i default` (Linux), or
  `voice.json`'s `mic`, writing raw 16 kHz mono s16le with `-flush_packets 1 -t 300` to
  `dictation-<n>.pcm`, detached, and exits. `stop` ends ffmpeg (SIGTERM, then SIGKILL: ffmpeg 8.0
  ignored SIGINT and SIGTERM while recording from avfoundation, 2026-12-03, and the raw PCM needs no
  finishing), skips recordings under 0.3 s, wraps the PCM as a WAV and runs the model:
  `sherpa-onnx-offline --encoder=… --decoder=… --joiner=… --tokens=… --model-type=nemo_transducer <wav>`
  (Parakeet; its result is the JSON line on stdout, `text`; checked with sherpa-onnx 2.0.3) or
  `whisper-cli -m <model> -f <wav> -l <language> -nt -np -sns`. It prints the words without
  Whisper's non-speech tags and its stock lines over silence ("Thank you."). Every step deletes the
  recording's files when done, failed or not. Exit codes: 0 done, 1 failed (stderr says why), 2 bad
  arguments (the folder must be a chat folder directly in `~/.local/state/herdr-chat`). The mod
  shows "Listening…" once the PCM file grows (`wc -c`), and cancels on Esc, on the composer losing
  the keyboard (hold-Space only), and in `close` when the chat closes.
- **Voice models** (`/voice`): `bridge.py --voice status` prints JSON
  `{ready, active, problem, models: [{id, name, languages, size, installed, active, needs, downloading}], language, download, failed}`;
  the mod shows the mic button and lets hold-Space start only while `ready`. `--voice use <id>`
  writes `model` to `~/.config/herdr-chat/voice.json` (a downloaded model only). `--voice download
  <id>` starts `--voice fetch <id>` detached and returns; `fetch` downloads with `curl --proto =https`
  (sherpa-onnx's prebuilt program first, for a Parakeet model, if missing; then the model), checks
  each file's SHA-256 against the one pinned in `bridge.py` before unpacking (plain files and
  folders only; a link, an absolute path or `..` refuses the archive), installs into
  `~/.local/share/herdr-chat/voice/{runtime,models}/`, and then uses the model. Its progress is
  `voice/download.json` `{id, phase: starting|runtime|model|unpacking|done|error, done, total, pid, error, at}`,
  which the mod reads every 0.5 s while /voice is open or a download runs.
- **Another mod → the composer**: shared state `herdr-chat.insert` = `{text, tab, at}` (herdr-inbox's
  link icon on a TODO). `setShared` re-renders every mod; the chat whose `meta.tab` is `tab` takes
  it once (`at` newer than the last taken, at most 15 s old), clears it, and inserts it at the
  cursor, where it becomes a chip. Only a single `((uuid))` is taken: any mod can set shared state.
- **Mod → bridge**: one JSON line per file in `<state>/inbox/`, written with `writeTextFile` (it
  replaces an existing file only given its current text). The write can hang, neither done nor
  failed (2026-12-10, Herdr 0.1.21: one message never reached the inbox while the chat showed it as
  sent): the chat gives a message or `!` command up after 5 s and puts it back in the composer
  with "Message not sent". Typing into a terminal (`hc send`)
  would hit the terminal's ~4 KB line limit. Each file ends in a newline: the bridge leaves a file
  without one (possibly half-written) for up to 5 s, and the files after it wait too, so the
  order holds. Each line must be a JSON object; any other line (not JSON, or a list, string or
  number) is dropped with an error in the chat.
- **Another program → bridge, quietly**: a user message in the inbox may carry `"herdr_quiet": true`
  (txtbench's nudges after a comment or an Ask do). The bridge takes the field off before Claude
  Code sees the message. A turn whose every message had it ends as `idle` instead of `done`, with
  no summary in `status.json`: Herdr treats `done` as "finished while you weren't looking" and
  announces it (notification, sound, tab dot), `idle` it doesn't. A message of the person's in the
  same turn, before or after, makes it end `done` as usual. The reply still shows in the chat.
- **! commands**: the mod sends `{"type": "herdr_shell", "id", "command"}` and, for Stop,
  `{"type": "herdr_shell_stop", "id"}`; the bridge keeps both from Claude Code. It runs the
  command with `$SHELL -c` in the chat's folder, stdin closed, in its own process group (Stop
  sends SIGTERM to the group, SIGKILL 3 s later), keeping the first 30,000 characters of stdout
  and of stderr. Records: `shell {id, command}` when it starts, `shell_done {id, code, stopped,
  stdout, stderr}` when it ends (6,000 characters each). Claude gets them the way the terminal app
  saves them, `<bash-input>…</bash-input>` then `<bash-stdout>…</bash-stdout><bash-stderr>…
  </bash-stderr>`, put before the text of the person's next message (not before a slash command,
  which must stay first: they wait for the message after it; a `/clear` drops them). The chat
  shows that message without them. Headless Claude Code has no `!` of its own: a `!` message
  reaches the model as text, which runs it with its Bash tool in a turn (checked 2026-12-01). An
  imported transcript's terminal `!` commands become the same rows.
- **Scrolling to the end**: a plain `ScrollHandle` has no `scroll_to_bottom` (only
  `VirtualListScrollHandle` does; calling it on the plain one did nothing visible, and Herdr listed
  no error). The chat puts an empty marker after the conversation and asks for it with
  `scroll_to_item(1)`, again on every `on_size_change` of the conversation while it follows (long
  histories lay out over several frames). A wheel turn away from the end stops following; a button
  jumps back.
- **Drawing cost**: Herdr redraws a mod on every change, typing included, and cuts off a redraw
  that takes too long (a yellow bar: "This view could not be re-rendered; showing the last version
  that worked · interrupted"). The chat parses each view record once, as it arrives, rebuilds its
  rows only when records arrived, and draws the last 40 rows ("Show earlier messages" adds 40),
  like Orca's older-history row. Herdr's measured `list()` would draw only what's on screen, but it
  keeps its own scroll position (no jump to the end) and allows no click handlers in rows.
  (1.7 MB, 1,944 records: re-parsing took 6.5 ms per frame in Node before; 0.002 ms after.)
  The limit is about 50 ms (Herdr 0.1.20, measured with a throwaway mod under `herdr-app check`:
  a render that busy-waits 50 ms passes, 60 ms is "interrupted"), and `check` applies it to
  `init` as well. Tables were the next cost (2026-12-05): every redraw parsed each visible reply's
  Markdown (`splitBlocks`) and every table cell (`tableCell`, twice: for the cell and for Copy
  table) again, 20 to 53 ms in a real chat with a few tables, and the chat redraws about once a
  second even when idle. Both now keep their results by text (`memo`, bounded); building the
  cells' elements was cheap (a table of plain cells cost no more than an empty box). Measured in
  Herdr's QuickJS by rendering the view from a throwaway mod under `herdr-app check`: 11 ms per
  redraw of a synthetic table-heavy chat before, 3 to 4 ms after.
- **Dropped files**: `on_drop` on the chat gives absolute paths; they go into the composer at the
  cursor as `@path`, or `@"path"` when it has whitespace, relative to the chat's folder inside it.
  Claude Code reads the quoted form up to the next quote, with no escapes (`@"([^"]+)"`, checked
  in 2.1.335), so a path with both whitespace and a quote goes in as plain text, without the `@`. Headless Claude Code expands these like the terminal app: it read a text file and saw an
  image (a colour swatch) without a tool call, also for quoted absolute paths outside the folder
  (2026-11-29). Orca sends images as base64 `image` blocks instead; not needed here. Each
  reference is an inline token (`replace_with_token({id, text, label})`, undocumented; probed with
  a throwaway mod under `herdr-app check`): the field's `value()` and `content().text` hold the
  token's `text` (the reference, so sending needs nothing special), the token survives typing
  around it and goes with `set_value("")`; `Textarea.new(state).token(render)` draws it (the chat
  draws a chip with the file name). Restoring tokens through `set_value({text, tokens})` threw.
  **With a token renderer the field takes file drops over itself**: the chat's own `on_drop` no
  longer hears them. What works (tested by hand, 2026-11-29): a handler on the field itself **and** one
  on its immediate wrapper; the wrapper's runs. With the wrapper's alone, drops stopped again, so
  the field's handler matters though it never ran. One drop may reach both: the chat ignores the
  same files dropped again within 500 ms. Sent messages show their `@` references as the same chips (`splitFileRefs`).
- **PATH**: Herdr started from macOS's Dock passes on a minimal PATH (`/usr/bin:/bin:/usr/sbin:/sbin`),
  so the bridge asks the login shell for its PATH (`$SHELL -lc 'printf "%s" "$PATH"'`, 5 s at most,
  last line of its output), puts it first, runs Claude Code (and so its tools) with it, and finds
  `claude` on it or in `~/.local/bin`, `~/.claude/local`, `/opt/homebrew/bin`, `/usr/local/bin`.
  Checked on Linux with `env -i` and the minimal PATH: Claude Code started and ran a command.
- **Pasting on macOS** (Cmd+V, `window().platform === "macos"`): `osascript -l JavaScript` runs a
  JavaScript-for-Automation script (`MAC_CLIPBOARD` in main.js) against `NSPasteboard`: file URLs
  (Finder) come back as paths; else PNG data (or TIFF converted to PNG) is written to
  `<state>/pasted/<ms>.png`. Its output is `{files}`, `{image}` or `{}`. Not yet run on a Mac.
- **Pasting files** (Ctrl+V): Herdr's clipboard reads text only (`cx.read_from_clipboard`); when
  the clipboard has none, the field fires `paste_other` and the chat asks `wl-paste`: a
  `text/uri-list` (files copied in Files) gives paths, an image type alone is saved to
  `<state>/pasted/<ms>.<ext>` first. Linux (Wayland) only.
- **Waiting cards and keys**: the newest unanswered card (permission, question, plan) takes the
  keyboard when it appears, the composer is empty, the chat already has the keyboard (its
  composer, the chat root or a card) and no dictation runs in it (a `FocusHandle` on the card, `track_focus`
  plus `on_key_down`): digits answer or pick, Enter goes on or sends. The handler acts only while
  the card itself has the keyboard (`is_focused()`), not its own-answer field. A question's
  status for layouts is `blocked` with kind `question` (OSC 7501 and `status.json`).
- **Replies in blocks**: `TextView.markdown` takes no style and draws code and tables plainly (no
  box, no grid; Flockbook found the same), so replies are split (`splitBlocks`) into prose (TextView),
  fenced code (a box in the terminal font with Copy; an unclosed fence while streaming runs to the
  end) and pipe tables (a grid). A TextView in a flexible cell keeps its one-line width and spills
  out, so table columns get fixed widths. Herdr has no group hover: a message's Copy row shows
  while `on_hover` marks it.
- **Since you left**: every 2 s the chat checks whether its tab is shown; back after 5 min or more
  with new rows, a card above the composer says how long, Claude's messages, files edited and
  commands run, with "Jump to where you left" (the window grows to that row and the scroll area
  goes to its top: `scroll_to_item(0)`, as a plain `ScrollHandle` reaches only direct children).
- **Fading in**: `.opacity(0)` on the first frame, then `.opacity(1)` with
  `.transition("opacity", ms)` a frame later (`cx.timer.after(16, …)`), as Flockbook's cards.
- **Other Herdr notes** (from Flockbook's RECIPE): `stop_propagation` on a press in an ancestor
  can make TextView text unselectable (0.1.13–0.1.16); popups size to their content and ignore a
  height (use `kind: "window"` with `frame: "none"`); "a `mod:<name>` section in keys.json stopped
  every key" for them (ours works; watch for it).
- **Keys after a keymap rebuild**: Herdr rebuilds its keymap whenever `keys.json` is written and
  drops every binding mods made with `cx.bind_keys` (ChmaraX/herdr-chat, their issue #6; our own
  install.sh writes keys.json). The chat watches the app home and binds again a second after
  `keys.json`'s text or modification time changes; one chat claims each rebind (module state is
  shared by every chat).
- **Stop that doesn't stop**: if Claude Code hasn't ended a running turn 8 s after an interrupt,
  the bridge ends it and says so; the chat offers Resume.
- **Composer contexts**: the composer's key context follows its state: `HerdrChatSlash` ("/"
  menu), `HerdrChatFiles` (the `@` picker: the word after an `@` at the cursor; files from
  `git ls-files` in a repository, else a capped `find`, kept 30 s), `HerdrChatRecall` (empty, or
  an untouched recalled message: Up/Down walk the sent messages), else `HerdrChatComposer`. Each
  has its keys bound as `<context> > <Input context>`; Shift+Tab is bound in all of them. Enter
  in the picker picks instead of sending.
- **Edits as diffs**: Edit, MultiEdit and Write rows show removed/added lines (Write capped at 200)
  and "+N −M" on the closed row; a permission card for an edit shows the diff before it's allowed.
- **Slash commands**: the bridge writes the `initialize` answer to `<state>/commands.json`
  (`[{name, description, hint}]`, replaced whole) for the composer's "/" menu; the menu falls
  back to `system/init`'s names when it's missing (a bridge started by an older version). Up,
  Down, Tab and Esc reach the menu the way Shift+Tab does: the composer's key context is
  `HerdrChatSlash` while it is open, with bindings `HerdrChatSlash > <Input context>`.
- **Esc stops Claude** (2026-12-06), as in the terminal app: `herdr-chat-escape`, bound in
  `HerdrChat` and in `HerdrChatComposer > <Input context>` / `HerdrChatRecall > <Input context>`
  (a bare `HerdrChat` binding never reached the focused text field, which keeps Esc). It closes an
  open "/" menu or dictation first, else sends the Stop button's `interrupt` while Claude works,
  else propagates. The "/" menu and the @ picker keep their own Esc bindings.
- **Bridge → mod**: `<state>/view-NNNN.jsonl` (compact records, 256 KB chunks: `readTextFile`
  reads at most 1 MiB) and `<state>/live.json` (the reply being streamed), followed with
  `watchFolder`; `<state>/events.jsonl` is the raw log for debugging: every line Claude Code
  prints except `stream_event` deltas, up to 10 MB, then moved to `events.jsonl.1` (one kept).
  An ended chat's raw logs are deleted once its `status.json` is 14 days old; its view stays.
  The chats' folders are `0700` and their files `0600`: they hold whole conversations.
- **One writer per session**: before resuming, the bridge looks for a live Claude Code on the
  session in `~/.claude/sessions/<pid>.json`. A reused pid is told apart by the entry's
  `procStart`, which is `ps -o lstart` in UTC (checked against 11 live sessions, 2.1.332), so
  it works whatever the process is called (an npm install runs as `node`).
- **A tab's session** (2.1.332): Herdr's terminal runs a login shell (`hc get <t> --json` gives
  its `pid`); Claude Code runs under it and keeps `~/.claude/sessions/<pid>.json` with
  `sessionId` and the `cwd` it started in. Switching a tab to a chat continues that session in
  that folder: resumed when `~/.claude/projects/<cwd>/<sessionId>.jsonl` exists, else started
  empty with `--session-id` under the same id.
- **Logseq** (checked 2026-11-30 against Logseq's API server, `127.0.0.1:12315`): `POST /api` with
  `{method, args}` and `Authorization: Bearer <token>`. A block reference is resolved with
  `logseq.Editor.getBlock(uuid, {includeChildren: true})` (null when unknown) and its page with
  `logseq.Editor.getPage(block.page.id)` (`originalName`). The token goes to curl on stdin
  (`-H @-`), never on a command line. curl exits 7 when nothing listens and 22 on a 401.
- **Background copies** (2.1.332): a Claude Code session whose terminal closes keeps running in the
  background, and `claude --resume` of it fails with "That session is running in the
  background". `claude stop` wants the background session's short id, not the session id (it
  answers "No session matching '<uuid>'"). So before a resume the bridge looks the session up
  in `claude agents --json` (`kind: "background"`, `sessionId` → `id`), runs `claude stop <id>`
  if it is there, and logs the outcome as `stopped-background` or `stop-background-failed`, with
  `id`, `code` and Claude Code's `text`. A session not running in the background logs nothing.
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
  entries have the stream's shapes. Skipped: `isMeta` (a skill's expanded text, say), `isSidechain`, command output
  (`<local-command-…>`) and caveats; slash commands are kept, as typed.
