#!/usr/bin/env python3
"""herdr-chat's Antigravity translator: Claude Code's stream-json on one side, ACP on the other.

The bridge (bridge.py) runs Claude Code headless and speaks its stream-json (docs/protocol.md). For
a Gemini chat it runs this program in Claude Code's place:

    acp_shim.py --state <dir> --session <chat uuid> --cwd <dir> [--resume] [--conversation id [--import]]
                [--mode m] [--model m] [--effort e]

It starts Google's Antigravity CLI as an ACP agent (`agy acp`: JSON-RPC 2.0 over stdio, the Agent
Client Protocol, version 1) and translates both ways, so the bridge and the chat work unchanged:

- In (stdin, from the bridge): user messages become session/prompt (one at a time: messages sent
  while a turn runs wait for it); a permission answer answers session/request_permission; interrupt
  becomes session/cancel; the mode, model and effort requests become session/set_mode and
  session/set_config_option; the bridge's initialize gets the commands and models.
- Out (stdout, to the bridge): session/update notifications become Claude Code's events (streamed
  text and thinking, assistant messages, tool calls and their results, permission requests, turn
  states and results).

Authentication: the Gemini API key from $GEMINI_API_KEY, else (macOS) the Keychain item named
`gemini-api-key`; it goes to agy's environment only, never to a log. Without one, agy's own login
is used. The ACP session id is kept in <state>/acp.json, so a resumed chat loads its session.

Standard library only. Checked against agy 1.5.21 (2026-12-02); see docs/protocol.md.
"""
import argparse
import json
import os
import re
import shutil
import subprocess  # nosec B404: argument lists only, never a shell
import sys
import threading
import time
from typing import IO, Any, Callable, Dict, List, Optional, Protocol, Tuple, TypedDict

KEYCHAIN_SERVICE = "gemini-api-key"
# The chat's permission modes (Claude Code's names) and agy's.
MODES = {"default": "default", "acceptEdits": "accept-edits", "auto": "auto", "plan": "plan", "dontAsk": "auto"}
CHAT_MODES = {"default": "default", "accept-edits": "acceptEdits", "auto": "auto", "plan": "plan"}
# The chat's effort levels and agy's thinking levels ("max" has no match; "auto" leaves agy's own).
EFFORTS = {"low": "low", "medium": "medium", "high": "high", "xhigh": "xhigh", "max": "xhigh"}
CLEAR = re.compile(r"^/(clear|reset|new)(\s|$)")
# Files the chat puts in a message: @path, or @"path" when it has spaces or quotes.
FILE_REF = re.compile(r'(?:^|(?<=\s))@(?:"((?:[^"\\]|\\.)+)"|(\S+))')
RESULT_TEXT = 20000  # characters of a tool's output passed on (the bridge cuts it further for the view)
COMMANDS_REQUEST = "herdr-chat-commands"
# agy lists every model, but Google may refuse one for the key: agy 1.5.21 then streams this as the
# reply and ends the prompt with end_turn (every Gemini 4 model with an org key, 2026-12-02).
REFUSED = re.compile(r"Error 403\b.*PERMISSION_DENIED", re.S)
REFUSED_FILE = "antigravity-refused.json"  # beside the chats' folders: {model: unix time refused}
REFUSED_FOR = 7 * 24 * 3600                # then tried again (access can be granted)  # the bridge's initialize request (bridge.py)

# Events and messages are JSON objects: Claude Code's stream-json and ACP's JSON-RPC, arbitrary shapes.
Event = Dict[str, Any]
# A JSON-RPC reply's handler: (result, error), either may be None.
OnReply = Callable[[Any, Any], None]


class AcpBlock(TypedDict, total=False):
    """An ACP content block of a prompt: text, image or resource_link (each has some of the keys)."""
    type: str
    text: str
    mimeType: Optional[str]
    data: Optional[str]
    uri: str
    name: str


class Model(TypedDict):
    """One of agy's models, as the chat lists it."""
    value: str
    label: str
    description: str


class Command(TypedDict):
    """One of agy's slash commands, as the chat lists it."""
    name: str
    description: str
    hint: str


class Turn(TypedDict):
    """The prompt running: when it started, the message's content, whether it was sent again."""
    started: float
    content: Any
    retried: bool


class Block(TypedDict):
    """A block of the message being streamed: its type ("text" or "thinking") and text so far."""
    type: str
    text: str


class Live(TypedDict):
    """The assistant message being streamed."""
    id: str
    blocks: List[Block]


class Reply(Protocol):
    """Answers one of the agent's requests: reply(id, result=None, error=None)."""
    def __call__(self, rid: Any, result: Any = None, error: Any = None) -> None: ...


def chat_mode(acp_mode: Optional[str]) -> str:
    return CHAT_MODES.get(acp_mode or "default", "default")


def file_links(text: Optional[str], cwd: str) -> List[AcpBlock]:
    """ACP resource_link blocks for the files the text names with @ (only files that exist)."""
    links: List[AcpBlock] = []
    seen = set()
    for m in FILE_REF.finditer(text or ""):
        # A bare @path may end a sentence ("see @a.txt,"): without the punctuation if that's the file.
        cands = [m.group(1).replace('\\"', '"')] if m.group(1) else [m.group(2), m.group(2).rstrip(".,;:!?)]}'\"")]
        path = next((p for p in (os.path.realpath(c if os.path.isabs(c) else os.path.join(cwd, c)) for c in cands if c)
                     if os.path.isfile(p)), None)
        if path is None or path in seen:
            continue
        seen.add(path)
        links.append({"type": "resource_link", "uri": "file://" + path, "name": os.path.basename(path)})
    return links


def prompt_blocks(content: Any, cwd: str) -> List[AcpBlock]:
    """A chat message's content (a string, or Claude's content blocks) as ACP content blocks."""
    blocks: List[AcpBlock] = []
    text: List[str] = []
    if isinstance(content, str):
        text.append(content)
    else:
        for b in content or []:
            if not isinstance(b, dict):
                continue
            if b.get("type") == "text":
                text.append(b.get("text") or "")
            elif b.get("type") == "image" and (b.get("source") or {}).get("type") == "base64":
                s = b["source"]
                blocks.append({"type": "image", "mimeType": s.get("media_type"), "data": s.get("data")})
    joined = "\n".join(t for t in text if t)
    first: List[AcpBlock] = [{"type": "text", "text": joined}] if joined else []
    return first + blocks + file_links(joined, cwd)


def result_text(update: Event) -> str:
    """The text of a finished tool call: its content (text, diffs as the new text), else its raw output."""
    parts: List[str] = []
    for c in update.get("content") or []:
        if not isinstance(c, dict):
            continue
        if c.get("type") == "content" and (c.get("content") or {}).get("type") == "text":
            parts.append(c["content"].get("text") or "")
        elif c.get("type") == "diff":
            parts.append(f"{c.get('path')}\n{c.get('newText') or ''}")
    text = "\n".join(p for p in parts if p)
    if not text:
        raw = update.get("rawOutput")
        text = raw if isinstance(raw, str) else (json.dumps(raw) if raw else "")
    return text if len(text) <= RESULT_TEXT else text[:RESULT_TEXT]


def tool_use(update: Event) -> Tuple[str, Event]:
    """(name, input) for a tool call, named as the chat names Claude Code's tools where the kind
    says what it is; anything else keeps agy's title (the chat shows it with a wrench)."""
    raw: Event = update["rawInput"] if isinstance(update.get("rawInput"), dict) else {}
    locs = [x.get("path") for x in update.get("locations") or [] if isinstance(x, dict) and x.get("path")]
    kind, title = update.get("kind"), update.get("title") or update.get("name") or "Tool"
    if kind == "read" and locs:
        return "Read", {**raw, "file_path": locs[0]}
    if kind == "edit" and locs:
        return "Edit", {**raw, "file_path": locs[0]}
    if kind == "execute":
        command = next((v for k, v in raw.items() if isinstance(v, str) and "command" in k.lower()), None)
        return "Bash", {**raw, "command": command or title}
    if kind == "search":
        return "Grep", {**raw, "pattern": title}
    if kind == "fetch":
        return "WebFetch", {**raw, "url": title}
    return title, raw


class Translator:
    """Translates between the bridge (stream-json) and an ACP agent. `emit(event)` writes an event
    to the bridge; `request(method, params, on_reply)` and `notify(method, params)` and
    `reply(id, result=None, error=None)` speak to the agent. Thread-safe: calls hold `lock`."""

    def __init__(self, session: str, cwd: str, state: Optional[str], emit: Callable[[Event], None],
                 request: Callable[[str, Event, OnReply], None], notify: Callable[[str, Event], None], reply: Reply) -> None:
        self.session, self.cwd, self.state = session, cwd, state
        self.emit, self.request, self.notify, self.reply = emit, request, notify, reply
        self.lock = threading.RLock()
        self.acp: Optional[str] = None  # the agent's session id
        self.ready = False        # the session is open (messages wait until then)
        self.loading = False      # session/load replays the history: not shown again,
        self.importing = False    # unless it is new to the chat (a conversation of agy's terminal app)
        self.said = ""            # a replayed user message, in chunks
        self.replaying = False    # the import began (the chat's view was told to start over)
        self.waiting: List[Event] = []  # chat messages that came before the session was ready
        self.queue: List[Event] = []    # user messages waiting for the turn to end
        self.turn: Optional[Turn] = None  # while a prompt runs
        self.live: Optional[Live] = None  # the assistant message being streamed
        self.n = 0                # message counter, for ids
        self.tools: Dict[str, bool] = {}  # toolCallId -> True once its result went out
        self.permissions: Dict[str, Tuple[Any, List[Event]]] = {}  # chat request id -> (agent request id, options)
        self.mode = "default"     # agy's mode id
        self.model: Optional[str] = None   # agy's model value
        self.effort: Optional[str] = None  # agy's thinking level
        self.models: List[Model] = []
        self.efforts: List[str] = []       # agy's thinking levels
        self.commands: List[Command] = []
        self.init_request: Any = None      # the bridge's initialize request id, answered once ready
        self.default_model: Optional[str] = None  # agy's own model for the key (session/new's), the fallback
        self.refused = self.load_refused()  # models Google refused for the key: {model: time}

    # ---- the session ---------------------------------------------------------------------------

    def opened(self, result: Event, loaded: bool = False, announce: bool = True) -> None:
        """The agent's answer to session/new or session/load: its id, modes, models and levels.
        Then the chat hears of the session (announce), unless start settings come first."""
        with self.lock:
            if not loaded:
                self.acp = result.get("sessionId") or self.acp
            if self.loading and self.importing:
                self.replayed_user()
                self.flush()
            self.loading = self.importing = False
            self.mode = ((result.get("modes") or {}).get("currentModeId")) or self.mode
            for opt in result.get("configOptions") or []:
                if not isinstance(opt, dict):
                    continue
                values = [o for o in opt.get("options") or [] if isinstance(o, dict) and o.get("value")]
                if opt.get("id") == "model":
                    self.model = opt.get("currentValue") or self.model
                    self.default_model = self.default_model or opt.get("currentValue")
                    self.models = [{"value": o["value"], "label": o.get("name") or o["value"],
                                    "description": o.get("description") or ""} for o in values]
                elif opt.get("id") == "thought_level":
                    self.effort = opt.get("currentValue") or self.effort
                    self.efforts = [o["value"] for o in values]
            self.save()
            if announce:
                self.announce()

    def announce(self) -> None:
        """The session is ready: init (with the mode and model in use), idle, the commands and
        models, and the messages that waited."""
        with self.lock:
            self.ready = True
            self.save()  # with the start settings in
            self.emit({"type": "system", "subtype": "init", "session_id": self.session, "model": self.model,
                       "cwd": self.cwd, "permissionMode": chat_mode(self.mode), "backend": "antigravity",
                       "slash_commands": [c["name"] for c in self.commands]})
            self.emit({"type": "system", "subtype": "session_state_changed", "state": "idle"})
            if self.init_request:
                self.answer_init()
            waiting, self.waiting = self.waiting, []
            for msg in waiting:
                self.from_chat(msg)

    # ---- models Google refuses for the key ----------------------------------------------------------

    def refused_path(self) -> Optional[str]:
        return os.path.join(os.path.dirname(os.path.abspath(self.state)), REFUSED_FILE) if self.state else None

    def load_refused(self) -> Dict[str, float]:
        try:
            with open(self.refused_path() or "", encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, ValueError):
            return {}
        now = time.time()
        return {m: t for m, t in data.items() if isinstance(t, (int, float)) and now - t < REFUSED_FOR} \
            if isinstance(data, dict) else {}

    def save_refused(self) -> None:
        path = self.refused_path()
        if not path:
            return
        try:
            tmp = path + f".{os.getpid()}.tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(self.refused, f)
            os.replace(tmp, path)
        except OSError as e:
            sys.stderr.write(f"acp_shim: couldn't save {path}: {e}\n")

    def usable(self, model: Optional[str]) -> Optional[str]:
        """`model` unless Google refused it for the key; then agy's own, else the first not refused."""
        offered = [m["value"] for m in self.models]
        if model and model not in self.refused:
            return model
        for cand in [self.default_model] + offered:
            if cand and cand not in self.refused:
                return cand
        return None

    def label(self, model: Optional[str]) -> Optional[str]:
        return next((m["label"] for m in self.models if m["value"] == model), model)

    def save(self) -> None:
        if not self.state or not self.acp:
            return
        tmp = os.path.join(self.state, "acp.json.tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            # The model and mode too: the switch to agy's terminal app starts it on them.
            json.dump({"sessionId": self.acp, "model": self.model, "mode": self.mode}, f)
        os.replace(tmp, os.path.join(self.state, "acp.json"))

    def answer_init(self) -> None:
        """The bridge's initialize: the commands and models (with thinking levels), as Claude Code
        answers it (bridge.py's save_commands and save_models read this)."""
        efforts = [e for e in ("low", "medium", "high", "xhigh") if e in self.efforts]
        models = [{"value": m["value"], "resolvedModel": m["value"], "displayName": m["label"],
                   "description": m["description"], "supportedEffortLevels": efforts} for m in self.models]
        self.emit({"type": "control_response", "response": {"subtype": "success", "request_id": self.init_request,
                                                             "response": {"commands": self.commands, "models": models}}})

    # ---- from the chat ---------------------------------------------------------------------------

    def from_chat(self, msg: Event) -> None:
        with self.lock:
            if not self.ready:
                if msg.get("type") == "control_request" and (msg.get("request") or {}).get("subtype") == "initialize":
                    self.init_request = msg.get("request_id")
                else:
                    self.waiting.append(msg)
                return
            t = msg.get("type")
            if t == "user":
                self.queue.append(msg)
                if not self.turn:
                    self.next_prompt()
            elif t == "control_response":
                self.answered(msg.get("response") or {})
            elif t == "control_request":
                self.control(msg.get("request_id"), msg.get("request") or {})

    def control(self, rid: Any, req: Event) -> None:
        sub = req.get("subtype")
        if sub == "initialize":
            self.init_request = rid
            self.answer_init()
        elif sub == "interrupt":
            if self.turn and self.acp:
                self.notify("session/cancel", {"sessionId": self.acp})
                for chat_id in list(self.permissions):
                    self.withdraw(chat_id)
            self.ok(rid)
        elif sub == "set_permission_mode":
            mode = MODES.get(req.get("mode") or "", "default")

            def done(result: Any, error: Any) -> None:
                if error:
                    return self.refuse(rid, error)
                self.mode = mode
                self.save()
                self.emit({"type": "system", "subtype": "status", "permissionMode": chat_mode(mode)})
                self.ok(rid)
            self.request("session/set_mode", {"sessionId": self.acp, "modeId": mode}, done)
        elif sub == "set_model":
            self.set_option(rid, "model", req.get("model"), {"model": req.get("model")})
        elif sub == "apply_flag_settings" and (req.get("settings") or {}).get("effortLevel"):
            level = EFFORTS.get(req["settings"]["effortLevel"])
            if level:
                self.set_option(rid, "thought_level", level, {})
            else:
                self.ok(rid)  # "auto": agy keeps its own
        elif sub == "cancel_async_message":
            uid = req.get("message_uuid")
            gone = [m for m in self.queue if m.get("uuid") == uid]
            self.queue = [m for m in self.queue if m.get("uuid") != uid]
            self.ok(rid, {"cancelled": bool(gone)})
        else:
            self.refuse(rid, {"message": f"Not available with Antigravity: {sub}"})

    def start_settings(self, mode: Optional[str], model: Optional[str], effort: Optional[str],
                       done: Optional[Callable[[], None]] = None) -> None:
        """A new chat's mode, model and level (the chat's last choices), then `done` (announce:
        the chat's init then shows what is in use). One that agy refuses is skipped quietly (agy
        1.5.21 refuses "auto" where its terminal sandbox isn't rolled out, 2026-12-02); only a
        change the person makes reports a refusal."""
        steps: List[Tuple[str, Event, str, str]] = []
        acp_mode = MODES.get(mode or "default", "default")
        if acp_mode != self.mode:
            steps.append(("session/set_mode", {"sessionId": self.acp, "modeId": acp_mode}, "mode", acp_mode))
        level = EFFORTS.get(effort or "")
        model = self.usable(model or self.model)  # never one Google refused for the key
        for config, value, offered, current in (("model", model, [m["value"] for m in self.models], self.model),
                                                ("thought_level", level, self.efforts, self.effort)):
            if value and value != current and value in offered:
                steps.append(("session/set_config_option", {"sessionId": self.acp, "configId": config, "value": value}, config, value))
        left = {"n": len(steps)}

        def settled(result: Any, error: Any, what: str, value: str) -> None:
            if error:
                sys.stderr.write(f"acp_shim: start {what} {value} refused: {error}\n")
            elif what == "mode":
                self.mode = value
            elif what == "model":
                self.model = value
            else:
                self.effort = value
            left["n"] -= 1
            if left["n"] == 0 and done:
                done()

        def settled_as(what: str, value: str) -> OnReply:  # binds the step's values (a lambda's defaults can't be typed)
            return lambda r, e: settled(r, e, what, value)
        for method, params, what, value in steps:
            self.request(method, params, settled_as(what, value))
        if not steps and done:
            done()

    def set_option(self, rid: Any, config: str, value: Optional[str], response: Event) -> None:
        def done(result: Any, error: Any) -> None:
            if error:
                return self.refuse(rid, error)
            if config == "model":
                self.model = value
                self.save()
            else:
                self.effort = value
            self.ok(rid, response)
        self.request("session/set_config_option", {"sessionId": self.acp, "configId": config, "value": value}, done)

    def ok(self, rid: Any, response: Optional[Event] = None) -> None:
        self.emit({"type": "control_response", "response": {"subtype": "success", "request_id": rid, "response": response or {}}})

    def refuse(self, rid: Any, error: Any) -> None:
        message = error.get("message") if isinstance(error, dict) else str(error)
        self.emit({"type": "control_response", "response": {"subtype": "error", "request_id": rid, "error": message or "Antigravity refused"}})

    def next_prompt(self) -> None:
        """Sends the next waiting message as a prompt (a /clear starts a new session instead)."""
        if not self.queue:
            return
        msg = self.queue.pop(0)
        content = (msg.get("message") or {}).get("content")
        if isinstance(content, str) and CLEAR.match(content.strip()):
            return self.clear()
        self.emit({"type": "user", "message": {"role": "user", "content": content}, "uuid": msg.get("uuid")})
        self.turn = {"started": time.time(), "content": content, "retried": False}
        self.live = None
        self.emit({"type": "system", "subtype": "session_state_changed", "state": "running"})
        self.send_prompt()

    def send_prompt(self) -> None:
        if self.turn is None:  # only ever called with a turn running
            return
        self.request("session/prompt", {"sessionId": self.acp, "prompt": prompt_blocks(self.turn["content"], self.cwd)},
                     self.prompt_done)

    def prompt_done(self, result: Any, error: Any) -> None:
        with self.lock:
            said = "".join(b["text"] for b in (self.live["blocks"] if self.live else []) if b["type"] == "text")
            self.flush()
            if not error and self.turn and self.model and (result or {}).get("stopReason") == "end_turn":
                if REFUSED.search(said):
                    if self.model_refused():
                        return  # sent again on another model: the turn goes on
                elif self.refused.pop(self.model, None):
                    self.save_refused()  # it answers now: no longer marked
            started = self.turn["started"] if self.turn else time.time()
            self.turn = None
            for chat_id in list(self.permissions):
                self.withdraw(chat_id)
            reason = (result or {}).get("stopReason")
            failed = bool(error) or reason in ("refusal", "max_tokens", "max_turn_requests")
            if error:
                message = error.get("message") if isinstance(error, dict) else str(error)
                self.emit({"type": "control_response", "response": {"subtype": "error", "request_id": "acp-prompt",
                                                                     "error": f"Antigravity: {message}"}})
            self.emit({"type": "result", "subtype": "success" if not failed else (reason or "error_during_execution"),
                       "is_error": failed, "terminal_reason": "aborted_streaming" if reason == "cancelled" else reason,
                       "duration_ms": int((time.time() - started) * 1000), "total_cost_usd": None})
            self.emit({"type": "system", "subtype": "session_state_changed", "state": "idle"})
            self.next_prompt()

    def model_refused(self) -> bool:
        """Google refused the turn's model for the key: marked (for this and later chats), and the
        message sent again once on a model not refused. Returns whether it was."""
        refused = self.model
        if self.turn is None or refused is None:  # no turn (or no model): nothing to send again
            return False
        self.refused[refused] = time.time()
        self.save_refused()
        alt = self.usable(None)
        if self.turn.get("retried") or not alt:
            self.emit({"type": "control_response", "response": {"subtype": "error", "request_id": "acp-model", "error":
                       f"Google refused {self.label(refused)} for your Gemini API key (403), and no other model "
                       "is left to try: check which models the key may use."}})
            return False
        self.turn["retried"] = True
        self.emit({"type": "control_response", "response": {"subtype": "error", "request_id": "acp-model", "error":
                   f"Google refused {self.label(refused)} for your Gemini API key (403), though Antigravity lists "
                   f"it. Switched to {self.label(alt)} and sent your message again."}})

        def switched(_result: Any, error: Any) -> None:
            with self.lock:
                if error:
                    self.refuse("acp-model", error)
                    return self.prompt_done({"stopReason": "end_turn"}, None)
                self.model = alt
                self.save()
                self.emit({"type": "system", "subtype": "status", "model": alt})
                self.send_prompt()
        self.request("session/set_config_option", {"sessionId": self.acp, "configId": "model", "value": alt}, switched)
        return True

    def clear(self) -> None:
        """/clear: a new agy session in the same folder; the chat starts its view over."""
        def done(result: Any, error: Any) -> None:
            if error:
                return self.refuse("acp-clear", error)
            self.emit({"type": "conversation_reset", "trigger": "clear"})
            self.opened(result)
            self.restore()
            if not self.turn:
                self.next_prompt()
        self.ready = False
        self.request("session/new", {"cwd": self.cwd, "mcpServers": []}, done)

    def restore(self) -> None:
        """After a /clear: the mode, model and level the chat had (a new session starts with agy's)."""
        mode, model, effort = self.mode, self.model, self.effort
        if mode and mode != "default":
            self.request("session/set_mode", {"sessionId": self.acp, "modeId": mode}, lambda r, e: None)
        for config, value in (("model", model), ("thought_level", effort)):
            if value:
                self.request("session/set_config_option", {"sessionId": self.acp, "configId": config, "value": value}, lambda r, e: None)

    def answered(self, resp: Event) -> None:
        """The person answered a permission card: the chosen option goes back to the agent."""
        chat_id = resp.get("request_id")
        if chat_id not in self.permissions:
            return
        agent_id, options = self.permissions.pop(chat_id)
        behavior = (resp.get("response") or {}).get("behavior")
        always = bool((resp.get("response") or {}).get("updatedPermissions"))
        if behavior == "allow":
            kinds = ("allow_always", "allow_once") if always else ("allow_once", "allow_always")
        else:
            kinds = ("reject_once", "reject_always")
        option = next((o for k in kinds for o in options if o.get("kind") == k), None)
        if option is None:
            self.reply(agent_id, {"outcome": {"outcome": "cancelled"}})
        else:
            self.reply(agent_id, {"outcome": {"outcome": "selected", "optionId": option.get("optionId")}})

    def withdraw(self, chat_id: str) -> None:
        """A permission card the turn no longer waits for (a stop, or the turn ended)."""
        agent_id, _ = self.permissions.pop(chat_id)
        self.reply(agent_id, {"outcome": {"outcome": "cancelled"}})
        self.emit({"type": "control_cancel_request", "request_id": chat_id})

    # ---- from the agent ------------------------------------------------------------------------

    def from_agent_request(self, agent_id: Any, method: str, params: Event) -> None:
        with self.lock:
            if method == "session/request_permission":
                call = params.get("toolCall") or {}
                name, inp = tool_use(call)
                chat_id = f"acp-permission-{agent_id}"
                options = [o for o in params.get("options") or [] if isinstance(o, dict)]
                self.permissions[chat_id] = (agent_id, options)
                self.flush()
                self.emit({"type": "control_request", "request_id": chat_id, "request": {
                    "subtype": "can_use_tool", "tool_name": name, "display_name": call.get("title") or name,
                    "input": inp, "tool_use_id": call.get("toolCallId"), "permission_suggestions": []}})
            else:
                self.reply(agent_id, None, {"code": -32601, "message": f"Method not supported: {method}"})

    def from_agent_update(self, update: Event) -> None:
        with self.lock:
            if self.loading and not self.importing:
                return  # the history of a loaded session: the chat already shows it
            kind = update.get("sessionUpdate")
            if self.loading:  # importing: the history becomes the chat's messages
                if not self.replaying:  # the chat's view starts over (bridge.py start_over)
                    self.replaying = True
                    self.emit({"type": "system", "subtype": "history_replay"})
                if kind == "user_message_chunk":
                    c = update.get("content") or {}
                    if c.get("type") == "text" and c.get("text"):
                        self.flush()
                        self.said += c["text"]
                    return
                self.replayed_user()
            if kind in ("agent_message_chunk", "agent_thought_chunk"):
                c = update.get("content") or {}
                if c.get("type") == "text" and c.get("text"):
                    self.stream("text" if kind == "agent_message_chunk" else "thinking", c["text"])
            elif kind == "tool_call":
                self.flush()
                cid = update.get("toolCallId")
                name, inp = tool_use(update)
                self.n += 1
                self.emit({"type": "assistant", "message": {"id": f"acp-{self.n}", "role": "assistant", "content": [
                    {"type": "tool_use", "id": cid, "name": name, "input": inp}]}, "parent_tool_use_id": None})
                self.tool_update(update)
            elif kind == "tool_call_update":
                self.tool_update(update)
            elif kind == "available_commands_update":
                self.commands = [{"name": c["name"], "description": c.get("description") or "",
                                  "hint": ((c.get("input") or {}).get("hint")) or ""}
                                 for c in update.get("availableCommands") or [] if isinstance(c, dict) and c.get("name")]
                if self.init_request and self.ready:
                    self.answer_init()
            elif kind == "current_mode_update" and update.get("currentModeId"):
                self.mode = update["currentModeId"]
                self.save()
                self.emit({"type": "system", "subtype": "status", "permissionMode": chat_mode(self.mode)})

    def tool_update(self, update: Event) -> None:
        cid = update.get("toolCallId")
        if update.get("status") not in ("completed", "failed") or not cid or self.tools.get(cid):
            return
        self.tools[cid] = True
        self.flush()
        self.emit({"type": "user", "message": {"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": cid, "content": result_text(update),
             "is_error": update.get("status") == "failed"}]}, "parent_tool_use_id": None})

    def replayed_user(self) -> None:
        """A replayed user message, whole, once something else follows it."""
        if self.said:
            self.emit({"type": "user", "message": {"role": "user", "content": self.said}})
            self.said = ""

    def stream(self, block_type: str, text: str) -> None:
        """A chunk of text or thinking: streamed to the chat's live message as Claude Code does
        (replayed history is only gathered: it shows whole, see flush)."""
        quiet = self.loading
        if self.live is None:
            self.n += 1
            self.live = {"id": f"acp-{self.n}", "blocks": []}
            if not quiet:
                self.emit({"type": "stream_event", "event": {"type": "message_start", "message": {"id": self.live["id"]}}})
        blocks = self.live["blocks"]
        if not blocks or blocks[-1]["type"] != block_type:
            blocks.append({"type": block_type, "text": ""})
            if not quiet:
                self.emit({"type": "stream_event", "event": {"type": "content_block_start", "index": len(blocks) - 1,
                                                             "content_block": {"type": block_type}}})
        blocks[-1]["text"] += text
        if quiet:
            return
        delta = {"type": "text_delta", "text": text} if block_type == "text" else {"type": "thinking_delta", "thinking": text}
        self.emit({"type": "stream_event", "event": {"type": "content_block_delta", "index": len(blocks) - 1, "delta": delta}})

    def flush(self) -> None:
        """The streamed message, whole, as an assistant message (it replaces the live one)."""
        if not self.live:
            return
        content = [{"type": "text", "text": b["text"]} if b["type"] == "text" else {"type": "thinking", "thinking": b["text"]}
                   for b in self.live["blocks"]]
        self.emit({"type": "assistant", "message": {"id": self.live["id"], "role": "assistant", "content": content},
                   "parent_tool_use_id": None})
        self.live = None


# ---- the process ---------------------------------------------------------------------------------

def api_key(env: Dict[str, str], security: str = "/usr/bin/security") -> Optional[str]:
    """The Gemini API key: $GEMINI_API_KEY, else the Keychain item (macOS), else None."""
    if env.get("GEMINI_API_KEY"):
        return env["GEMINI_API_KEY"]
    if not os.path.exists(security):
        return None
    try:
        r = subprocess.run([security, "find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"],
                           capture_output=True, text=True, timeout=10, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.TimeoutExpired):
        return None
    key = r.stdout.strip()
    return key if r.returncode == 0 and key else None


def find_agy(path: Optional[str], home: str) -> Optional[str]:
    for d in [p for p in (path or "").split(os.pathsep) if p] + [os.path.join(home, ".local", "bin")]:
        cand = os.path.join(d, "agy")
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    return shutil.which("agy")


def saved_session(state: str) -> Optional[str]:
    try:
        with open(os.path.join(state, "acp.json"), encoding="utf-8") as f:
            sid: Optional[str] = json.load(f).get("sessionId")
            return sid
    except (OSError, ValueError, AttributeError):
        return None


def session_to_load(state: str, resume: bool, conversation: Optional[str]) -> Optional[str]:
    """The session to reopen: a conversation of agy's terminal app the chat takes over, else on
    --resume the chat's own (acp.json), else none (a new one)."""
    return conversation or (saved_session(state) if resume else None)


def pipe(stream: Optional[IO[str]]) -> IO[str]:
    """One of a process's pipes, started with stdin/stdout/stderr=PIPE: never None then, but typed
    as maybe None, so this says it (and fails clearly if a change ever breaks that)."""
    if stream is None:
        raise RuntimeError("the process was started without this pipe")
    return stream


class Agent:
    """The ACP agent process and its JSON-RPC: requests with replies, notifications, its requests."""

    def __init__(self, argv: List[str], cwd: str, env: Dict[str, str]) -> None:
        self.proc = subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE, text=True, bufsize=1, encoding="utf-8")
        self.lock = threading.Lock()
        self.pending: Dict[int, OnReply] = {}
        self.next_id = 0
        self.translator: Any = None  # the Translator, set once it exists (it needs this Agent's methods)

    def write(self, obj: Event) -> None:
        with self.lock:
            try:
                pipe(self.proc.stdin).write(json.dumps(obj) + "\n")
                pipe(self.proc.stdin).flush()
            except (BrokenPipeError, ValueError):
                pass

    def request(self, method: str, params: Event, on_reply: OnReply) -> None:
        with self.lock:
            self.next_id += 1
            rid = self.next_id
            self.pending[rid] = on_reply
        self.write({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})

    def notify(self, method: str, params: Event) -> None:
        self.write({"jsonrpc": "2.0", "method": method, "params": params})

    def reply(self, rid: Any, result: Any = None, error: Any = None) -> None:
        msg: Event = {"jsonrpc": "2.0", "id": rid}
        if error is not None:
            msg["error"] = error
        else:
            msg["result"] = result
        self.write(msg)

    def read(self) -> None:
        for line in pipe(self.proc.stdout):
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            if "method" in msg and "id" in msg:
                self.translator.from_agent_request(msg["id"], msg["method"], msg.get("params") or {})
            elif msg.get("method") == "session/update":
                self.translator.from_agent_update((msg.get("params") or {}).get("update") or {})
            elif "id" in msg:
                with self.lock:
                    cb = self.pending.pop(msg["id"], None)
                if cb:
                    try:
                        with self.translator.lock:
                            cb(msg.get("result"), msg.get("error"))
                    except Exception as e:  # one odd answer mustn't end the chat
                        sys.stderr.write(f"acp_shim: {e}\n")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--state", required=True)
    ap.add_argument("--session", required=True)
    ap.add_argument("--cwd", required=True)
    ap.add_argument("--resume", action="store_true")
    ap.add_argument("--conversation")  # agy's conversation id (its terminal app's) to continue
    ap.add_argument("--import", dest="import_", action="store_true")  # and show its history
    ap.add_argument("--model")
    ap.add_argument("--effort")
    ap.add_argument("--mode")
    ap.add_argument("--agy", default=None)
    a = ap.parse_args()

    out_lock = threading.Lock()

    def emit(ev: Event) -> None:
        with out_lock:
            sys.stdout.write(json.dumps(ev, ensure_ascii=False) + "\n")
            sys.stdout.flush()

    def fail(message: str) -> int:
        emit({"type": "control_response", "response": {"subtype": "error", "request_id": "acp-start", "error": message}})
        return 1

    env = dict(os.environ)
    # HERDR_CHAT_AGY: an agy of the tests' own (bridge.py runs the shim without --agy).
    agy = a.agy or env.get("HERDR_CHAT_AGY") or find_agy(env.get("PATH"), os.path.expanduser("~"))
    if not agy:
        return fail("Antigravity's CLI (agy) isn't installed: see the README, \"Gemini chats\".")
    key = api_key(env)
    if key:
        env["GEMINI_API_KEY"] = key
    try:
        agent = Agent([agy, "acp", "--disable-telemetry"], a.cwd, env)
    except OSError as e:
        return fail(f"Couldn't start Antigravity: {e}")
    t = Translator(a.session, a.cwd, a.state, emit, agent.request, agent.notify, agent.reply)
    agent.translator = t
    threading.Thread(target=agent.read, daemon=True).start()

    def errors() -> None:
        for line in pipe(agent.proc.stderr):
            sys.stderr.write(line)
            sys.stderr.flush()
    threading.Thread(target=errors, daemon=True).start()

    def after_open(result: Any, error: Any, loaded: bool = False) -> None:
        if error:
            message = error.get("message") if isinstance(error, dict) else str(error)
            if loaded:  # the saved session is gone: a new one, and the chat says so
                emit({"type": "control_response", "response": {"subtype": "error", "request_id": "acp-load",
                                                               "error": f"Couldn't reopen the Antigravity session ({message}); started a new one."}})
                t.loading = t.importing = False
                return agent.request("session/new", {"cwd": a.cwd, "mcpServers": []}, lambda r, e: after_open(r, e))
            fail(f"Antigravity couldn't start a session: {message}")
            agent.proc.terminate()
            return
        t.opened(result, loaded=loaded, announce=False)
        t.start_settings(a.mode, a.model, a.effort, done=t.announce)

    def authenticated(_result: Any, error: Any) -> None:
        if error:
            fail(f"Antigravity refused the Gemini API key: {error.get('message') if isinstance(error, dict) else error}")
            agent.proc.terminate()
            return
        saved = session_to_load(a.state, a.resume, a.conversation)
        if saved:
            t.acp, t.loading, t.importing = saved, True, a.import_
            agent.request("session/load", {"sessionId": saved, "cwd": a.cwd, "mcpServers": []},
                          lambda r, e: after_open(r, e, loaded=True))
        else:
            agent.request("session/new", {"cwd": a.cwd, "mcpServers": []}, after_open)

    def initialized(_result: Any, error: Any) -> None:
        if error:
            fail(f"Antigravity didn't start: {error.get('message') if isinstance(error, dict) else error}")
            agent.proc.terminate()
            return
        if key:
            agent.request("authenticate", {"methodId": "gemini-api-key"}, authenticated)
        else:
            authenticated({}, None)

    agent.request("initialize", {"protocolVersion": 1, "clientCapabilities": {
        "fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False}}, initialized)

    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        t.from_chat(msg)
        if agent.proc.poll() is not None:
            break
    # The bridge closed our input: end the agent (it saves its session).
    try:
        pipe(agent.proc.stdin).close()
    except OSError:
        pass
    try:
        agent.proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        agent.proc.terminate()
    return agent.proc.wait()


if __name__ == "__main__":
    sys.exit(main())
