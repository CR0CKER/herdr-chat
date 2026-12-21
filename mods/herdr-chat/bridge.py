#!/usr/bin/env python3
"""herdr-chat bridge: runs Claude Code headless for one chat and relays it.

Started by the herdr-chat mod as a herdr-core terminal without a pane (outside Herdr's tabs):

    bridge.py --state <dir> --session <uuid> --cwd <dir> [--resume [--import]] [--mode <m>] [--model <m>]
              [--backend claude|antigravity]

--import rebuilds the chat's history from Claude Code's own transcript first (a conversation that
ran in the terminal app is opened as a chat).

- Runs `claude -p` in stream-json mode (see docs/protocol.md) in --cwd. With --backend antigravity
  it runs acp_shim.py instead, which speaks the same stream-json and drives Google's Antigravity
  CLI (a Gemini chat); the Claude-only steps (background copies, the session registry, transcript
  import) are skipped.
- Out: every line claude prints goes to <state>/events.jsonl (the raw log, for debugging); what the
  mod shows goes to a compact view: <state>/view-NNNN.jsonl (finished messages, tool results,
  permission requests, turn results; a new file every 256 KB, since mods read at most 1 MiB) and
  <state>/live.json (the reply being streamed, rewritten at most every 60 ms).
- In: sends each JSON file the mod drops into <state>/inbox/ to claude's stdin, oldest first.
- Reports the chat's status as OSC 7501 (what herdr-core records for `hc get`) and in
  <state>/status.json, which layouts read for their agent lists and tab dots.
- Asks Claude Code for its slash commands at start (an "initialize" control request) and writes
  them to <state>/commands.json for the mod's "/" menu.
- Prints a short status line on its own screen (what the tab's terminal shows).

Also one-shot subcommands, called by the mod: --sessions <cwd> (/resume's list) and
--dictate start|stop|cancel <dir> <id> (hold-Space dictation, with ffmpeg and Parakeet or Whisper) and
--voice status|use|download <model> (the chat's /voice: the models, downloaded and checked here).

Standard library only. Ends when claude ends, or on SIGTERM/SIGHUP (it ends claude first).
"""
import argparse
import fcntl
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess  # nosec B404: argument lists only, never a shell
import sys
import tarfile
import threading
import time
import wave
from types import FrameType
from typing import IO, Any, Callable, Dict, List, Mapping, Optional, Set, Tuple, TypedDict, cast

# Claude Code's stream-json events (and the chat's messages to it): arbitrary JSON objects.
Event = Dict[str, Any]
# A record of the view ({"k": kind, ...}, docs/protocol.md): many kinds, each its own keys. View.add
# stamps it with "at" in place, so records are plain dicts.
Record = Dict[str, Any]

APP = "herdr-chat"
STATUS = {"path": None, "state": "idle", "kind": None, "title": "Chat", "msg": None}
# The request id of the "initialize" control request the bridge sends at start: its answer lists
# the session's slash commands (skills included) with descriptions, for the chat's "/" menu.
COMMANDS_REQUEST = "herdr-chat-commands"
REMOTE_REQUEST = "herdr-chat-remote-"  # the chat's Remote Control requests (/remote-control)
TASK_REQUEST = "herdr-chat-task-"  # get_task_output polls (live output of a running Bash command)
TASK_EVERY = 1.0                   # seconds between polls
TASK_LINES = 8                     # last lines of a running command the chat shows
TASK_CHARS = 2000                  # at most this many characters of them
ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
COMMAND_NAME = re.compile(r"<command-name>(.*?)</command-name>", re.S)
COMMAND_ARGS = re.compile(r"<command-args>(.*?)</command-args>", re.S)


def write_status(**changes: Any) -> None:
    """<state>/status.json: the chat's status and name, for layouts' agent lists and tab dots (the
    bridge's terminal is parked, so Herdr's own lists don't see it)."""
    STATUS.update(changes)
    if not STATUS["path"]:
        return
    tmp = STATUS["path"] + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump({"state": STATUS["state"], "kind": STATUS["kind"], "title": STATUS["title"], "msg": STATUS["msg"],
                   "pid": os.getpid(), "at": int(time.time() * 1000)}, f, ensure_ascii=False)
    os.replace(tmp, STATUS["path"])
CHUNK = 256 * 1024       # bytes per view file
LIVE_EVERY = 0.06        # seconds between live.json writes
TOOL_TEXT = 6000         # characters of a tool result kept for the view
RAW_LIMIT = 10 * 1024 * 1024  # bytes of events.jsonl before it moves to events.jsonl.1 (one kept)
RAW_KEEP_DAYS = 14       # an ended chat's raw log is deleted after this many days untouched
INBOX_WAIT = 5.0         # seconds an inbox file without its final newline waits to be finished


def secure_dirs(state: str) -> None:
    """The chats' folders (`state` and the folder holding every chat's) readable by their owner
    only: they hold whole conversations, tool output included (audit M2). Files the bridge makes
    from here on are private too (the umask, set in main). The folder above is changed only when it
    is the chats' own (named herdr-chat), never a --state's arbitrary parent."""
    root = os.path.dirname(os.path.abspath(state))
    for d in ([root] if os.path.basename(root) == APP else []) + [state]:
        try:
            os.chmod(d, 0o700)
        except OSError:
            pass


class RawLog:
    """<state>/events.jsonl: every line Claude Code prints, for debugging, but streaming deltas
    (stream_event, half its size and all in the view's records once whole) and at most RAW_LIMIT
    bytes: past that it moves to events.jsonl.1, replacing the one before (audit M1)."""

    def __init__(self, path: str, limit: int = RAW_LIMIT) -> None:
        self.path, self.limit = path, limit
        self.lock = threading.Lock()
        self.f = open(path, "a", encoding="utf-8")

    def write(self, line: str, ev: Any = None) -> None:
        if isinstance(ev, dict) and ev.get("type") == "stream_event":
            return
        with self.lock:
            if self.f.tell() > self.limit:
                self.f.close()
                os.replace(self.path, self.path + ".1")
                self.f = open(self.path, "a", encoding="utf-8")
            self.f.write(line if line.endswith("\n") else line + "\n")
            self.f.flush()

    def close(self) -> None:
        with self.lock:
            self.f.close()


def prune_raw_logs(root: str, keep_days: float = RAW_KEEP_DAYS, now: Optional[float] = None) -> List[str]:
    """Deletes the raw logs (events.jsonl and .1) of ended chats in `root` whose status hasn't
    changed for `keep_days`. The view, meta and status stay: the chat keeps its history. Returns
    the folders it pruned."""
    now = time.time() if now is None else now
    pruned: List[str] = []
    try:
        names = sorted(os.listdir(root))
    except OSError:
        return pruned
    for name in names:
        d = os.path.join(root, name)
        status = os.path.join(d, "status.json")
        try:
            with open(status, encoding="utf-8") as f:
                ended = json.load(f).get("state") == "ended"
            old = now - os.path.getmtime(status) > keep_days * 86400
        except (OSError, ValueError, AttributeError):
            continue
        if not (ended and old):
            continue
        gone = False
        for log in ("events.jsonl", "events.jsonl.1"):
            try:
                os.unlink(os.path.join(d, log))
                gone = True
            except OSError:
                pass
        if gone:
            pruned.append(name)
    return pruned


def inbox_ready(text: str, age: float) -> bool:
    """Whether an inbox file is whole: the mod ends each with a newline, so one without it may be
    half-written; it gets INBOX_WAIT seconds to be finished before it is taken anyway (audit M3)."""
    return text.endswith("\n") or age >= INBOX_WAIT


def inbox_messages(text: str) -> Tuple[List[Dict[str, Any]], int]:
    """An inbox file's messages (one JSON object per line, blank lines skipped) and how many lines
    weren't JSON objects: those are left out, since a list or a string would end the bridge."""
    msgs: List[Dict[str, Any]] = []
    bad = 0
    for line in text.splitlines():
        if not line.strip():
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            msg = None
        if isinstance(msg, dict):
            msgs.append(msg)
        else:
            bad += 1
    return msgs, bad


class View:
    """The compact record the mod reads: view-NNNN.jsonl chunks plus live.json."""

    def __init__(self, state: str) -> None:
        self.state = state
        names = sorted(n for n in os.listdir(state) if n.startswith("view-") and n.endswith(".jsonl"))
        self.n = int(names[-1][5:9]) if names else 1
        self.live: Dict[str, Any] = {}  # the message being streamed: {"id", "blocks"}
        self.live_at = 0.0
        self.mode: Optional[str] = None
        self.shell_n = 0  # ! commands of an imported transcript, for their ids
        self.lock = threading.Lock()

    def add(self, record: Record) -> None:
        with self.lock:
            path = os.path.join(self.state, f"view-{self.n:04d}.jsonl")
            if os.path.exists(path) and os.path.getsize(path) > CHUNK:
                self.n += 1
                path = os.path.join(self.state, f"view-{self.n:04d}.jsonl")
            record["at"] = int(time.time() * 1000)
            with open(path, "a", encoding="utf-8") as f:
                f.write(json.dumps(record, ensure_ascii=False) + "\n")

    def reset(self) -> None:
        """Starts the view over: no chunks, and a new generation in view.json, which tells the chat
        to read it anew (a rebuilt view can end up longer than the old one, 2026-12-02)."""
        with self.lock:
            for name in os.listdir(self.state):
                if name.startswith("view-") and name.endswith(".jsonl"):
                    os.unlink(os.path.join(self.state, name))
            self.n = 1
            tmp = os.path.join(self.state, "view.json.tmp")
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump({"generation": time.time_ns()}, f)
            os.replace(tmp, os.path.join(self.state, "view.json"))

    def write_live(self, force: bool = False) -> None:
        now = time.time()
        if not force and now - self.live_at < LIVE_EVERY:
            return
        self.live_at = now
        tmp = os.path.join(self.state, "live.json.tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(self.live, f, ensure_ascii=False)
        os.replace(tmp, os.path.join(self.state, "live.json"))

    def stream(self, ev: Event) -> None:
        """Folds a stream_event into the live message."""
        e = ev.get("event", {})
        t = e.get("type")
        if t == "message_start":
            self.live = {"id": e.get("message", {}).get("id"), "blocks": []}
        elif t == "content_block_start":
            b = e.get("content_block", {})
            block = {"type": b.get("type")}
            if b.get("type") == "tool_use":
                block.update(id=b.get("id"), name=b.get("name"), input="")
            else:
                block["text"] = ""
            self.live.setdefault("blocks", []).append(block)
        elif t == "content_block_delta" and self.live.get("blocks"):
            d, block = e.get("delta", {}), self.live["blocks"][-1]
            if d.get("type") == "text_delta":
                block["text"] = block.get("text", "") + d.get("text", "")
            elif d.get("type") == "thinking_delta":
                block["text"] = block.get("text", "") + d.get("thinking", "")
            elif d.get("type") == "input_json_delta":
                block["input"] = block.get("input", "") + d.get("partial_json", "")
        else:
            return
        self.write_live(force=t in ("message_start", "content_block_start"))

    def clear_live(self) -> None:
        self.live = {}
        self.write_live(force=True)


def task_tail(output: str) -> Tuple[str, int]:
    """The end of a running command's output, as a terminal shows it: colour codes dropped, a line
    redrawn with carriage returns (a progress bar) as its last state, the last TASK_LINES lines."""
    lines = [ln.rsplit("\r", 1)[-1] for ln in ANSI.sub("", output).rstrip("\n").split("\n")]
    text = "\n".join(lines[-TASK_LINES:])
    return text[-TASK_CHARS:], (len(lines) if output.strip() else 0)


class TaskShown(TypedDict):
    """The last lines of a running command, as tasks.json has them."""
    text: str
    lines: int


class TaskOutput:
    """Live output of running Bash commands. Claude Code streams none: a foreground command that
    runs past ~3 s becomes a task (system/task_started, local_bash), and get_task_output answers
    with everything so far. Polled every TASK_EVERY s until the task or the tool's result ends it;
    the last lines go to tasks.json ({tool_use_id: {text, lines}}), replaced whole each time."""

    def __init__(self, state: str, send: Callable[[str], None], interval: float = TASK_EVERY) -> None:
        self.state, self.send, self.interval = state, send, interval
        self.running: Dict[str, str] = {}      # task_id: tool_use_id
        self.pending: Dict[str, str] = {}      # request_id: task_id
        self.shown: Dict[str, TaskShown] = {}  # tool_use_id: {text, lines}
        self.n = 0
        self.lock = threading.Lock()
        self.thread: Optional[threading.Thread] = None
        self.write()  # what a bridge that died left is gone: nothing runs yet

    def poll(self) -> None:
        with self.lock:
            asks: List[Event] = []
            for task in self.running:
                self.n += 1
                rid = f"{TASK_REQUEST}{self.n}"
                self.pending[rid] = task
                asks.append({"type": "control_request", "request_id": rid,
                             "request": {"subtype": "get_task_output", "task_id": task}})
        for msg in asks:
            self.send(json.dumps(msg))

    def loop(self) -> None:
        while True:
            time.sleep(self.interval)
            with self.lock:
                if not self.running:
                    self.thread = None
                    return
            self.poll()

    def write(self) -> None:
        tmp = os.path.join(self.state, "tasks.json.tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(self.shown, f, ensure_ascii=False)
        os.replace(tmp, os.path.join(self.state, "tasks.json"))

    def end(self, task: Optional[str] = None, tool: Optional[str] = None) -> None:
        with self.lock:
            for t, u in list(self.running.items()):
                if t == task or u == tool:
                    del self.running[t]
                    self.shown.pop(u, None)
            self.write()

    def event(self, ev: Event) -> bool:
        """Takes what concerns it from one claude event; True when the event was its own."""
        t, sub = ev.get("type"), ev.get("subtype")
        if t == "system" and sub == "task_started":
            if ev.get("task_type") == "local_bash" and ev.get("task_id") and ev.get("tool_use_id"):
                with self.lock:
                    self.running[ev["task_id"]] = ev["tool_use_id"]
                    if self.interval and not self.thread:
                        self.thread = threading.Thread(target=self.loop, daemon=True)
                        self.thread.start()
            return True
        if t == "system" and (sub == "task_notification" or (sub == "task_updated" and
                (ev.get("patch") or {}).get("status") in ("completed", "failed", "stopped", "killed"))):
            self.end(task=ev.get("task_id"))
            return True
        if t == "user" and isinstance(ev.get("message", {}).get("content"), list):
            for c in ev["message"]["content"]:
                if isinstance(c, dict) and c.get("type") == "tool_result" and c.get("tool_use_id") in self.running.values():
                    self.end(tool=c["tool_use_id"])
            return False
        r = ev.get("response") or {}
        if t == "control_response" and str(r.get("request_id", "")).startswith(TASK_REQUEST):
            with self.lock:
                task = self.pending.pop(r["request_id"], None)
                out = (r.get("response") or {}).get("output")
                if task in self.running and r.get("subtype") == "success" and isinstance(out, str):
                    text, lines = task_tail(out)
                    self.shown[self.running[task]] = {"text": text, "lines": lines}
                    self.write()
            return True
        return False


def tool_text(content: Any) -> str:
    if isinstance(content, str):
        text = content
    else:
        text = "\n".join(c.get("text", "") for c in content or [] if isinstance(c, dict) and c.get("type") == "text")
    return text if len(text) <= TOOL_TEXT else text[:TOOL_TEXT] + f"\n… ({len(text) - TOOL_TEXT} more characters)"


SHELL_CONTEXT = 30000    # characters of a ! command's output Claude gets (Claude Code's own cap)
SHELL_INPUT = re.compile(r"^<bash-input>(.*)</bash-input>$", re.S)
SHELL_OUTPUT = re.compile(r"^<bash-stdout>(.*?)</bash-stdout><bash-stderr>(.*)</bash-stderr>$", re.S)
SHELL_BLOCK = re.compile(r"<bash-input>.*?</bash-input>\n<bash-stdout>.*?</bash-stdout><bash-stderr>.*?</bash-stderr>\n\n", re.S)


def capped(text: str, limit: int) -> str:
    """`text` cut at `limit` characters, saying how many more there were."""
    return text if len(text) <= limit else text[:limit] + f"\n… ({len(text) - limit} more characters)"


def shell_context(command: str, stdout: str, stderr: str) -> str:
    """A ! command and its output as Claude Code's terminal app saves them in a conversation
    (<bash-input>, then <bash-stdout> and <bash-stderr>), for Claude to read with the next message."""
    return (f"<bash-input>{command}</bash-input>\n"
            f"<bash-stdout>{capped(stdout, SHELL_CONTEXT)}</bash-stdout><bash-stderr>{capped(stderr, SHELL_CONTEXT)}</bash-stderr>\n\n")


def without_shell_context(text: Any) -> Any:
    """A message's own text without the ! commands sent ahead of it (the chat shows those as rows)."""
    if not isinstance(text, str):
        return text
    while True:
        m = SHELL_BLOCK.match(text)
        if not m:
            return text
        text = text[m.end():]


def with_shell_context(msg: Event, context: str) -> Tuple[Event, bool]:
    """The person's message with `context` (pending ! commands) put before its text; unchanged for
    a slash command, which must stay first (the commands wait for the next message), or no context."""
    content = (msg.get("message") or {}).get("content")
    if not context or not isinstance(content, str) or content.lstrip().startswith("/"):
        return msg, False
    return {**msg, "message": {**msg["message"], "content": context + content}}, True


def pipe(stream: Optional[IO[str]]) -> IO[str]:
    """One of a process's pipes, started with stdin/stdout/stderr=PIPE: never None then, but typed
    as maybe None, so this says it (and fails clearly if a change ever breaks that)."""
    if stream is None:
        raise RuntimeError("the process was started without this pipe")
    return stream


def read_capped(stream: IO[str], limit: int, out: Dict[str, Any]) -> None:
    """Reads `stream` to its end, keeping its first `limit` characters in out["text"] and counting
    the rest in out["more"] (a command that prints without end can't fill the memory)."""
    kept: List[str] = []
    more = 0
    size = 0
    for chunk in iter(lambda: stream.read(8192), ""):
        room = limit - size
        if room > 0:
            kept.append(chunk[:room])
            size += min(room, len(chunk))
        more += max(0, len(chunk) - max(room, 0))
    out["text"] = "".join(kept) + (f"\n… ({more} more characters)" if more else "")


class Shells:
    """The person's ! commands: each runs in the chat's folder with the shell's -c, without input,
    in its own process group (Stop ends what it started too). Records "shell" when it starts and
    "shell_done" when it ends; what Claude should see waits in `pending` for the next message."""

    def __init__(self, view: View, cwd: str, env: Mapping[str, str], program: Optional[str] = None) -> None:
        self.view, self.cwd, self.env = view, cwd, env
        self.shell = program or env.get("SHELL") or "/bin/sh"
        self.lock = threading.Lock()
        self.procs: Dict[str, "subprocess.Popen[str]"] = {}
        self.stopped: Set[str] = set()
        self.pending: List[str] = []

    def start(self, sid: str, command: str) -> threading.Thread:
        self.view.add({"k": "shell", "id": sid, "command": command})
        t = threading.Thread(target=self.run, args=(sid, command), daemon=True)
        t.start()
        return t

    def run(self, sid: str, command: str) -> None:
        try:
            p = subprocess.Popen([self.shell, "-c", command], cwd=self.cwd, env=self.env, stdin=subprocess.DEVNULL,
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, errors="replace",
                                 start_new_session=True)
        except OSError as e:
            self.view.add({"k": "shell_done", "id": sid, "code": None, "stopped": False, "stdout": "", "stderr": str(e)})
            return
        with self.lock:
            self.procs[sid] = p
        out: Dict[str, Any] = {}
        err: Dict[str, Any] = {}
        readers = [threading.Thread(target=read_capped, args=(p.stdout, SHELL_CONTEXT, out), daemon=True),
                   threading.Thread(target=read_capped, args=(p.stderr, SHELL_CONTEXT, err), daemon=True)]
        for r in readers:
            r.start()
        code = p.wait()
        for r in readers:
            r.join()
        with self.lock:
            self.procs.pop(sid, None)
            stopped = sid in self.stopped
            self.pending.append(shell_context(command, out.get("text", ""), err.get("text", "")))
        self.view.add({"k": "shell_done", "id": sid, "code": code, "stopped": stopped,
                       "stdout": tool_text(out.get("text", "")), "stderr": tool_text(err.get("text", ""))})

    def stop(self, sid: str) -> bool:
        with self.lock:
            p = self.procs.get(sid)
            if p is None:
                return False
            self.stopped.add(sid)
        try:
            os.killpg(p.pid, signal.SIGTERM)
        except OSError:
            return False

        def kill_later() -> None:
            time.sleep(3)
            if p.poll() is None:
                try:
                    os.killpg(p.pid, signal.SIGKILL)
                except OSError:
                    pass
        threading.Thread(target=kill_later, daemon=True).start()
        return True

    def stop_all(self) -> None:
        with self.lock:
            ids = list(self.procs)
        for sid in ids:
            self.stop(sid)

    def take(self) -> str:
        """The ! commands Claude hasn't seen, as one text, and none pending after."""
        with self.lock:
            text, self.pending = "".join(self.pending), []
        return text

    def drop(self) -> None:
        """After a /clear: what was waiting belongs to the cleared conversation."""
        with self.lock:
            self.pending = []


def command_text(text: Any) -> Optional[str]:
    """The slash command as typed ("/name args") from Claude Code's wrapper around it, or None.
    Claude Code echoes and saves a typed command as <command-message>, <command-name> and
    <command-args> tags (in either order: the terminal app puts the name first)."""
    if not isinstance(text, str) or not text.lstrip().startswith("<command-"):
        return None
    m = COMMAND_NAME.search(text)
    if not m or not m.group(1).strip():
        return None
    name = m.group(1).strip()
    name = name if name.startswith("/") else "/" + name
    a = COMMAND_ARGS.search(text)
    args = a.group(1).strip() if a else ""
    return f"{name} {args}" if args else name


def save_commands(ev: Event, state: str) -> bool:
    """Writes <state>/commands.json from the answer to our initialize request (True), else False."""
    r = ev.get("response") or {}
    if ev.get("type") != "control_response" or r.get("request_id") != COMMANDS_REQUEST or r.get("subtype") != "success":
        return False
    cmds = [{"name": c["name"], "description": c.get("description") or "", "hint": c.get("argumentHint") or "",
             # Other names it answers to (/cost and /stats for /usage): the "/" menu finds it by them.
             **({"aliases": [a for a in c["aliases"] if isinstance(a, str)]} if isinstance(c.get("aliases"), list) and c["aliases"] else {})}
            for c in (r.get("response") or {}).get("commands") or [] if isinstance(c, dict) and c.get("name")]
    tmp = os.path.join(state, "commands.json.tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(cmds, f, ensure_ascii=False)
    os.replace(tmp, os.path.join(state, "commands.json"))  # whole, never half-written for the mod
    return True


# Marks where the login shell's answer starts: a profile may print a greeting before it.
LOGIN_MARK = "\n<herdr-chat-login>\n"


def parse_login_env(out: str) -> Tuple[Optional[str], Optional[str]]:
    """(PATH, ANTHROPIC_API_KEY) from the login shell's answer (see login_env); None for either
    that is empty or missing."""
    at = out.rfind(LOGIN_MARK)
    if at < 0:
        return None, None
    parts = out[at + len(LOGIN_MARK):].split("\0")
    path = parts[0].strip() if parts else ""
    key = parts[1].strip() if len(parts) > 1 else ""
    return path or None, key or None


def ask_login_shell(flags: str, timeout: float) -> Tuple[Optional[str], Optional[str]]:
    """(PATH, ANTHROPIC_API_KEY) as the person's shell started with `flags` sets them."""
    shell = os.environ.get("SHELL") or "/bin/sh"
    script = 'printf "%s%s\\0%s\\0" "$1" "$PATH" "${ANTHROPIC_API_KEY-}"'
    try:
        r = subprocess.run([shell, flags, script, "sh", LOGIN_MARK], capture_output=True, text=True,
                           timeout=timeout, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.TimeoutExpired):
        return None, None
    return parse_login_env(r.stdout) if r.returncode == 0 else (None, None)


def login_env(timeout: float = 5) -> Tuple[Optional[str], Optional[str]]:
    """The PATH and ANTHROPIC_API_KEY the person's login shell sets up (None for either it can't
    give). Herdr started from macOS's Dock passes on a minimal PATH, without Homebrew or
    ~/.local/bin, and none of the profile's variables: a chat's Claude Code had no API key and no
    stored login either ("Not logged in", 2026-12-04), while the terminal app signed in with the
    key. zsh reads ~/.zshrc, where the key is usually exported, only when interactive: without a
    key from the login shell (0.03 s), an interactive one is asked for it (0.6 s, 2026-12-04). The
    key comes back on a pipe, never in argv, and is not written anywhere."""
    path, key = ask_login_shell("-lc", timeout)
    if not key:
        key = ask_login_shell("-ilc", timeout)[1]
    return path, key


def login_path(timeout: float = 5) -> Optional[str]:
    """The PATH the person's login shell sets up (None if it can't be had); see login_env."""
    return login_env(timeout)[0]


def merged_path(old: Optional[str], new: Optional[str]) -> str:
    """The login shell's PATH first, then what the old one has besides."""
    parts = [p for p in (new or "").split(os.pathsep) if p]
    return os.pathsep.join(parts + [p for p in (old or "").split(os.pathsep) if p and p not in parts])


def find_claude(name: str, path: Optional[str], home: str) -> str:
    """claude's full path: on `path`, else where its installers put it; the bare name if nowhere
    (then starting it fails with a clear message). A path given in full comes back as it is
    (joining a folder with an absolute path gives the absolute path)."""
    usual = [os.path.join(home, ".local", "bin", name), os.path.join(home, ".claude", "local", name),
             f"/opt/homebrew/bin/{name}", f"/usr/local/bin/{name}"]
    for cand in [os.path.join(d, name) for d in (path or "").split(os.pathsep) if d] + usual:
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    return name


def claude_env(base: Mapping[str, str], login: Optional[str], api_key: Optional[str] = None) -> Dict[str, str]:
    """Claude Code's environment: the login shell's PATH first and its ANTHROPIC_API_KEY when Herdr
    has none (see login_env; with_api_key then keeps it only where the terminal app would use it); session state events on
    (system/session_state_changed: running / idle, the real end of a turn); NODE_OPTIONS left out
    (it breaks the CLI when it runs on Node). The last two from ChmaraX/herdr-chat."""
    env = dict(base)
    env["PATH"] = merged_path(env.get("PATH", ""), login)
    if api_key and not env.get("ANTHROPIC_API_KEY"):
        env["ANTHROPIC_API_KEY"] = api_key
    env["CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS"] = "1"
    env.pop("NODE_OPTIONS", None)
    return env


def claude_config_path() -> str:
    """Claude Code's settings file (.claude.json): in $CLAUDE_CONFIG_DIR when set, else in home."""
    folder = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~")
    return os.path.join(folder, ".claude.json")


def key_choice(key: Optional[str], config: str) -> Optional[str]:
    """What the person answered when the terminal app asked about this API key: "approved",
    "rejected", or None (never asked, or unreadable). Claude Code keeps the key's last 20
    characters in customApiKeyResponses (checked 2026-12-04, 2.1.335)."""
    if not key:
        return None
    try:
        with open(config, encoding="utf-8") as f:
            answers = json.load(f).get("customApiKeyResponses") or {}
    except (OSError, ValueError, AttributeError):
        return None
    for choice in ("rejected", "approved"):
        seen = answers.get(choice) if isinstance(answers, dict) else None
        if isinstance(seen, list) and key[-20:] in seen:
            return choice
    return None


def subscription_login(claude: str, env: Mapping[str, str], timeout: float = 10) -> bool:
    """Whether Claude Code has a working login of its own (claude.ai), asked without the API key
    (`claude auth status`, 0.1 s). False when it says no or can't answer: the key is then used."""
    bare = {k: v for k, v in env.items() if k != "ANTHROPIC_API_KEY"}
    try:
        r = subprocess.run([claude, "auth", "status"], capture_output=True, text=True, env=bare,
                           timeout=timeout, stdin=subprocess.DEVNULL)
        status = json.loads(r.stdout)
    except (OSError, subprocess.TimeoutExpired, ValueError):
        return False
    return (r.returncode == 0 and isinstance(status, dict) and status.get("loggedIn") is True
            and status.get("authMethod") not in (None, "api_key"))


def with_api_key(env: Mapping[str, str], choice: Optional[str], subscribed: Callable[[], bool]) -> Dict[str, str]:
    """Claude Code's environment with ANTHROPIC_API_KEY only where the terminal app would use it:
    the person approved it, or (never asked) there is no subscription login to use instead. Run
    headless, Claude Code takes the key without asking, so a chat billed a key refused in the
    terminal and got no 5h / 7d usage windows (2026-12-04)."""
    out = dict(env)
    if out.get("ANTHROPIC_API_KEY") and (choice == "rejected" or (choice != "approved" and subscribed())):
        out.pop("ANTHROPIC_API_KEY")
    return out


def is_notice(text: Any) -> bool:
    """A notice Claude Code writes into the conversation as a user message (a background task's end,
    <task-notification>…, seen 2026-12-02): bookkeeping, never shown as something the person wrote."""
    return isinstance(text, str) and text.lstrip().startswith("<task-notification>")


def transcript_path(session: str, cwd: str) -> str:
    """Claude Code's transcript of a session: ~/.claude/projects/<cwd as a key>/<session>.jsonl."""
    key = re.sub(r"[^A-Za-z0-9]", "-", cwd)
    return os.path.join(os.path.expanduser("~/.claude/projects"), key, f"{session}.jsonl")


def session_title(path: str, scan: int = 400) -> Optional[str]:
    """A transcript's first message as people typed it (its first line, at most 80 characters),
    skipping Claude Code's bookkeeping as the import does; None when nobody said anything."""
    try:
        with open(path, encoding="utf-8") as f:
            for n, line in enumerate(f):
                if n >= scan:
                    return None
                try:
                    e = json.loads(line)
                except ValueError:
                    continue
                if e.get("type") != "user" or e.get("isMeta") or e.get("isSidechain"):
                    continue
                content = e.get("message", {}).get("content")
                if isinstance(content, list):
                    content = next((c.get("text") for c in content if isinstance(c, dict) and c.get("type") == "text"), None)
                if not isinstance(content, str) or not content.strip():
                    continue
                text = command_text(content)
                if not text and (is_notice(content) or content.lstrip().startswith(("<command-", "<local-command", "Caveat:", "<bash-"))):
                    continue
                text = without_shell_context(text or content).strip().split("\n")[0]
                return re.sub(r"\s+", " ", text)[:80] or None
    except OSError:
        return None
    return None


class SessionEntry(TypedDict):
    """One of /resume's conversations."""
    session: str
    title: str
    at: int    # ms


def list_sessions(cwd: str, exclude: Optional[str] = None, limit: int = 40) -> List[SessionEntry]:
    """/resume's list: the conversations Claude Code keeps for this folder, newest first, each
    {session, title, at (ms)}; those where nothing was said yet are left out."""
    folder = os.path.dirname(transcript_path("x", cwd))
    try:
        names = [n for n in os.listdir(folder) if n.endswith(".jsonl") and n[:-6] != exclude]
    except OSError:
        return []
    found: List[Tuple[float, str, str]] = []
    for name in names:
        path = os.path.join(folder, name)
        try:
            found.append((os.path.getmtime(path), name[:-6], path))
        except OSError:
            continue
    out: List[SessionEntry] = []
    for mtime, session, path in sorted(found, reverse=True):
        title = session_title(path)
        if title:
            out.append({"session": session, "title": title, "at": int(mtime * 1000)})
        if len(out) >= limit:
            break
    return out


def fork_pending(a: argparse.Namespace) -> Optional[str]:
    """The conversation a forked chat copies, while the copy has no transcript yet (Claude Code
    writes it with the copy's first message, checked 2026-12-02): then it is started as a copy
    again, with the original's history. None once the copy exists, or for a chat no fork."""
    source: Optional[str] = getattr(a, "fork_from", None)
    return source if source and not os.path.exists(transcript_path(a.session, a.cwd)) else None


def claude_args(a: argparse.Namespace, claude_bin: str) -> List[str]:
    """Claude Code's command line for a chat. --thinking-display summarized: without it thinking
    blocks arrive empty (checked 2026-11-30)."""
    args = [claude_bin, "-p", "--input-format", "stream-json", "--output-format", "stream-json",
            "--verbose", "--include-partial-messages", "--replay-user-messages",
            "--permission-prompt-tool", "stdio", "--thinking-display", "summarized"]
    source = fork_pending(a)
    if source:  # /fork: a copy of the conversation, under the chat's own id
        args += ["--resume", source, "--fork-session", "--session-id", a.session]
    else:
        args += ["--resume", a.session] if a.resume else ["--session-id", a.session]
    if a.model:
        args += ["--model", a.model]
    if a.effort:
        args += ["--effort", a.effort]
    if a.mode and a.mode != "default":  # the CLI calls the default "manual"; leaving it out is the same
        args += ["--permission-mode", a.mode]
    return args


AGENT_NAMES = {"claude": "Claude Code", "antigravity": "Antigravity"}
SHIM = os.path.join(os.path.dirname(os.path.abspath(__file__)), "acp_shim.py")


def backend_args(a: argparse.Namespace, claude_bin: str) -> List[str]:
    """The command line of the chat's agent: Claude Code's, or for --backend antigravity the
    translator's (acp_shim.py, run with this Python), which takes the same settings."""
    if getattr(a, "backend", "claude") != "antigravity":
        return claude_args(a, claude_bin)
    args = [sys.executable, SHIM, "--state", a.state, "--session", a.session, "--cwd", a.cwd]
    if a.resume:
        args.append("--resume")
    # A conversation of Antigravity's terminal app taken over by the chat, its history shown.
    if getattr(a, "conversation", None):
        args += ["--conversation", a.conversation]
    if getattr(a, "import_", False):
        args.append("--import")
    for flag, value in (("--model", a.model), ("--effort", a.effort), ("--mode", a.mode)):
        if value:
            args += [flag, value]
    return args


INTERRUPT_GRACE = 8.0  # seconds Claude Code gets to stop a turn before the bridge ends it


def interrupt_overdue(sent: float, ended: Optional[float], now: float) -> bool:
    """Whether a stop sent at `sent` has gone unanswered too long: no turn ended since."""
    return (ended is None or ended < sent) and now - sent >= INTERRUPT_GRACE


def blocked_status(req: Event) -> Tuple[str, str]:
    """(kind, message) for the status a waiting request reports: a question (AskUserQuestion)
    waits on an answer, anything else on a permission."""
    if req.get("tool_name") == "AskUserQuestion":
        qs = (req.get("input") or {}).get("questions") or []
        return "question", (qs[0].get("question") if qs and isinstance(qs[0], dict) else None) or "Claude asks a question"
    return "permission", f"Allow {req.get('display_name') or req.get('tool_name')}?"


def answer_record(msg: Event) -> Record:
    """The view record for the person's answer to a request; a question's answers are kept, so the
    chat can show what was chosen."""
    r = msg.get("response", {})
    rec = {"k": "answer", "request": r.get("request_id"), "behavior": (r.get("response") or {}).get("behavior")}
    answers = ((r.get("response") or {}).get("updatedInput") or {}).get("answers")
    if isinstance(answers, dict) and answers:
        rec["answers"] = answers
    return rec


def save_models(ev: Event, state: str) -> bool:
    """Writes <state>/models.json from the answer to our initialize request: each model the
    person can pick, with its effort levels (True), else False."""
    r = ev.get("response") or {}
    if ev.get("type") != "control_response" or r.get("request_id") != COMMANDS_REQUEST or r.get("subtype") != "success":
        return False
    models = [{"value": m["value"], "resolved": m.get("resolvedModel") or m["value"],
               "label": m.get("displayName") or m["value"], "description": m.get("description") or "",
               "efforts": list(m.get("supportedEffortLevels") or [])}  # absent where a model has none
              for m in (r.get("response") or {}).get("models") or [] if isinstance(m, dict) and m.get("value")]
    tmp = os.path.join(state, "models.json.tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(models, f, ensure_ascii=False)
    os.replace(tmp, os.path.join(state, "models.json"))
    return True


def remote_change(msg: Event) -> Optional[Tuple[Any, bool]]:
    """(request id, on or off) for the chat's request to turn Remote Control on or off
    (control_request remote_control {enabled}), else None."""
    req = msg.get("request") or {}
    if msg.get("type") == "control_request" and req.get("subtype") == "remote_control":
        return msg.get("request_id"), bool(req.get("enabled"))
    return None


def remote_record(pending: Dict[str, bool], ev: Event) -> Optional[Record]:
    """The view record for Claude Code's answer to a Remote Control request in `pending` ({id: on}):
    on with its link (session_url), off, or off with why it refused (checked 2026-12-02, 2.1.334)."""
    r = ev.get("response") or {}
    if ev.get("type") != "control_response" or r.get("request_id") not in pending:
        return None
    if r.get("subtype") != "success":
        return {"k": "remote", "on": False, "error": r.get("error") or "Claude Code refused Remote Control"}
    if not pending[r["request_id"]]:
        return {"k": "remote", "on": False}
    return {"k": "remote", "on": True, "url": (r.get("response") or {}).get("session_url")}


def take_back(msg: Event) -> Optional[Tuple[Any, Any]]:
    """(request id, message uuid) for the chat's request to take back a queued message
    (cancel_async_message), else None."""
    req = msg.get("request") or {}
    if msg.get("type") == "control_request" and req.get("subtype") == "cancel_async_message" and req.get("message_uuid"):
        return msg.get("request_id"), req["message_uuid"]
    return None


def unqueued_record(pending: Dict[str, Any], ev: Event) -> Optional[Record]:
    """The view record for Claude Code's answer to a take-back in `pending` ({id: uuid}):
    whether it was in time (cancelled) or the message had already gone in."""
    r = ev.get("response") or {}
    if ev.get("type") != "control_response" or r.get("request_id") not in pending:
        return None
    return {"k": "unqueued", "uuid": pending[r["request_id"]], "ok": bool((r.get("response") or {}).get("cancelled"))}


def settings_change(msg: Event) -> Optional[Tuple[Any, str, Any]]:
    """(request id, "model" | "effort", value) for the chat's request to change the model
    (set_model) or the effort (apply_flag_settings with effortLevel), else None."""
    if msg.get("type") != "control_request":
        return None
    req = msg.get("request") or {}
    if req.get("subtype") == "set_model" and req.get("model"):
        return msg.get("request_id"), "model", req["model"]
    level = (req.get("settings") or {}).get("effortLevel") if req.get("subtype") == "apply_flag_settings" else None
    return (msg.get("request_id"), "effort", level) if level else None


def settings_record(pending: Dict[str, Tuple[str, Any]], ev: Event) -> Optional[Record]:
    """The view record once Claude Code accepted a change in `pending` ({id: (kind, value)}): the
    model it resolved, or the effort level. None for anything else, a refusal included."""
    r = ev.get("response") or {}
    if ev.get("type") != "control_response" or r.get("subtype") != "success" or r.get("request_id") not in pending:
        return None
    kind, value = pending[r["request_id"]]
    if kind == "model":
        return {"k": "model", "model": (r.get("response") or {}).get("model") or value}
    return {"k": "effort", "effort": value}


class UsageWindow(TypedDict):
    """One usage window of a rate_limit_event, as usage.json has it."""
    used: float          # the share used (utilization)
    resets: Any          # resetsAt, as Claude Code gives it
    status: Any


def usage_info(ev: Event) -> Optional[Dict[str, UsageWindow]]:
    """The usage windows from a rate_limit_event ({"five_hour": {used, resets, status}, ...}), for
    the chat's usage line; None for other events or without any window's share."""
    if ev.get("type") != "rate_limit_event":
        return None
    windows = (ev.get("rate_limit_info") or {}).get("unifiedWindows") or {}
    out: Dict[str, UsageWindow]
    out = {name: {"used": w["utilization"], "resets": w.get("resetsAt"), "status": w.get("status")}
           for name, w in windows.items() if isinstance(w, dict) and isinstance(w.get("utilization"), (int, float))}
    return out or None


def view_generation(state: str) -> Optional[int]:
    """The view's generation (view.json), or None before its first rebuild."""
    try:
        with open(os.path.join(state, "view.json"), encoding="utf-8") as f:
            generation: Optional[int] = json.load(f).get("generation")
            return generation
    except (OSError, ValueError, AttributeError):
        return None


def start_over(view: View, records: List[Record]) -> None:
    """Rebuilds the view from nothing but `records` (the bridge's start, say); the history follows."""
    view.reset()
    for rec in records:
        view.add(dict(rec))


def compact(ev: Event, view: View) -> None:
    """Adds what the chat shows from one claude event to the view."""
    t = ev.get("type")
    usage = usage_info(ev)
    if usage:
        # Replaced whole each time, beside the view (not a record: only the latest matters).
        tmp = os.path.join(view.state, "usage.json.tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({**usage, "at": int(time.time() * 1000)}, f)
        os.replace(tmp, os.path.join(view.state, "usage.json"))
    if t == "system" and ev.get("subtype") == "bridge_state":
        # Remote Control's connection: ready, connected, failed, ... (none when it's turned off).
        view.add({"k": "remote_state", "state": ev.get("state"), "detail": ev.get("detail")})
    if t == "system" and ev.get("subtype") == "session_state_changed" and ev.get("state"):
        view.add({"k": "state", "state": ev["state"]})  # running / idle: the turn's real start and end
    if t == "system" and ev.get("subtype") == "status" and ev.get("model"):
        view.add({"k": "model", "model": ev["model"]})  # a model the agent moved to (acp_shim)
    if t == "system" and ev.get("subtype") == "init":
        view.add({"k": "init", "session": ev.get("session_id"), "model": ev.get("model"), "cwd": ev.get("cwd"),
                  "mode": ev.get("permissionMode"), "commands": ev.get("slash_commands") or [],
                  "version": ev.get("claude_code_version"), "backend": ev.get("backend") or "claude"})
    elif t == "system" and ev.get("subtype") == "status" and ev.get("permissionMode"):
        # The permission mode, after a set_permission_mode (and at start).
        if ev["permissionMode"] != view.mode:
            view.mode = ev["permissionMode"]
            view.add({"k": "mode", "mode": ev["permissionMode"]})
    elif t == "control_response" and ev.get("response", {}).get("subtype") == "error" \
            and ev["response"].get("request_id") != COMMANDS_REQUEST \
            and not str(ev["response"].get("request_id", "")).startswith((TASK_REQUEST, REMOTE_REQUEST)):  # no "/" menu, live output or Remote Control error card
        view.add({"k": "bridge", "event": "error", "message": ev["response"].get("error") or "Claude Code refused a request"})
    elif t == "stream_event":
        view.stream(ev)
    elif t == "assistant":
        m = ev.get("message", {})
        blocks: List[Dict[str, Any]] = []
        for b in m.get("content", []):
            if b.get("type") == "text":
                blocks.append({"type": "text", "text": b.get("text", "")})
            elif b.get("type") == "thinking":
                blocks.append({"type": "thinking", "text": b.get("thinking", "")})
            elif b.get("type") == "tool_use":
                blocks.append({"type": "tool_use", "id": b.get("id"), "name": b.get("name"), "input": b.get("input")})
        view.add({"k": "assistant", "id": m.get("id"), "blocks": blocks, "parent": ev.get("parent_tool_use_id")})
        if not ev.get("parent_tool_use_id"):
            view.clear_live()
    elif t == "user":
        content = ev.get("message", {}).get("content")
        if ev.get("parent_tool_use_id"):
            # A sub-agent's side of its own conversation: its prompt (which its Agent row already
            # shows) is not the user's message; only its tool results are kept, tagged like its steps.
            for c in content if isinstance(content, list) else []:
                if c.get("type") == "tool_result":
                    view.add({"k": "tool_result", "id": c.get("tool_use_id"), "text": tool_text(c.get("content")),
                              "error": bool(c.get("is_error")), "parent": ev["parent_tool_use_id"]})
            return
        if is_notice(content):
            return
        if isinstance(content, str):
            # A ! command the terminal app ran (an imported transcript): its input, then its output.
            m = SHELL_INPUT.match(content)
            if m:
                view.shell_n += 1
                view.add({"k": "shell", "id": f"imported-{view.shell_n}", "command": m.group(1)})
                return
            m = SHELL_OUTPUT.match(content)
            if m and view.shell_n:
                view.add({"k": "shell_done", "id": f"imported-{view.shell_n}", "code": None, "stopped": False,
                          "stdout": tool_text(m.group(1)), "stderr": tool_text(m.group(2))})
                return
            content = without_shell_context(content)
            view.add({"k": "user", "text": command_text(content) or content})
            return
        for c in content or []:
            if c.get("type") == "tool_result":
                view.add({"k": "tool_result", "id": c.get("tool_use_id"), "text": tool_text(c.get("content")),
                          "error": bool(c.get("is_error")), "parent": ev.get("parent_tool_use_id")})
            elif c.get("type") == "text" and not ev.get("isSynthetic") and not is_notice(c.get("text")):
                text = without_shell_context(c.get("text", ""))
                view.add({"k": "user", "text": command_text(text) or text})
    elif t == "control_request" and ev.get("request", {}).get("subtype") == "can_use_tool":
        r = ev["request"]
        view.add({"k": "permission", "request": ev.get("request_id"), "tool": r.get("tool_name"),
                  "title": r.get("title") or r.get("display_name"), "description": r.get("description"),
                  "input": r.get("input"), "tool_use": r.get("tool_use_id"),
                  "suggestions": r.get("permission_suggestions") or [],
                  # Claude Code asks that no "always" rule be offered for this one (ChmaraX/herdr-chat).
                  "suppress": bool(r.get("suppress_always_allow_rule"))})
    elif t == "conversation_reset":
        # /clear: headless Claude Code doesn't echo the command, it says this, then goes on under a
        # new session id (the next system/init's). The chat starts its view over from here.
        view.add({"k": "reset", "trigger": ev.get("trigger")})
    elif t == "control_cancel_request":
        # Claude Code took a request back (the turn moved on): its card closes as withdrawn.
        view.add({"k": "answer", "request": ev.get("request_id"), "behavior": "cancelled"})
    elif t == "result":
        view.clear_live()
        view.add({"k": "result", "subtype": ev.get("subtype"), "error": bool(ev.get("is_error")),
                  "reason": ev.get("terminal_reason"), "ms": ev.get("duration_ms"), "cost": ev.get("total_cost_usd")})


SUMMARY_CHARS = 140  # characters of a finished turn's reply kept for its notification
MD_LINK = re.compile(r"\[([^\]]*)\]\([^)]*\)")
MD_LEAD = re.compile(r"^(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)+")
MD_RULE = re.compile(r"^(?:[-*_]\s*){3,}$|^```")


def turn_reply(ev: Dict[str, Any]) -> Optional[str]:
    """The text of Claude's own reply in an assistant event (not a sub-agent's), else None."""
    if ev.get("type") != "assistant" or ev.get("parent_tool_use_id"):
        return None
    texts = [b.get("text", "") for b in ev.get("message", {}).get("content", []) if b.get("type") == "text"]
    joined = "\n".join(t for t in texts if t.strip())
    return joined or None


def reply_summary(text: Optional[str]) -> Optional[str]:
    """A finished turn's notification text: the reply's first line with words, without markdown
    (heading marks, quotes, list bullets, links, emphasis, code ticks), cut at a word to
    SUMMARY_CHARS with an ellipsis. None when there is nothing to say."""
    for raw in (text or "").splitlines():
        line = raw.strip()
        if not line or MD_RULE.match(line):
            continue
        line = MD_LINK.sub(r"\1", MD_LEAD.sub("", line))
        line = " ".join(line.replace("**", "").replace("__", "").replace("`", "").split())
        if not any(c.isalnum() for c in line):
            continue
        if len(line) > SUMMARY_CHARS:
            line = line[:SUMMARY_CHARS - 1].rsplit(" ", 1)[0].rstrip(" ,;:") + "…"
        return line
    return None


def report(state: str, kind: Optional[str] = None, msg: Optional[str] = None) -> None:
    """Herdr agent status: ESC ] 7501 ; state=… [:kind=…] :app=… [:msg=…] BEL."""
    fields = [f"state={state}"]
    if kind:
        fields.append(f"kind={kind}")
    fields.append(f"app={APP}")
    clean = "".join(c for c in msg if c.isprintable() and c not in ":\x07\x1b")[:120] if msg else ""
    if clean:
        fields.append(f"msg={clean}")
    sys.stdout.write("\x1b]7501;" + ":".join(fields) + "\x07")
    sys.stdout.flush()
    # status.json also says what a waiting chat waits for (layouts show it under the chat's row).
    write_status(state=state, kind=kind, msg=(msg or "")[:200] or None)


def take_quiet(msg: Event, turn: Dict[str, Any]) -> Event:
    """A user message without its `herdr_quiet` mark (Claude Code never sees it), noting in
    turn["quiet"] whether every message of the turn so far had it. Another program's nudge (such
    as txtbench's) sets it, so a turn made only of those doesn't announce itself as finished."""
    quiet = msg.pop("herdr_quiet", None) is True
    turn["quiet"] = quiet if turn.get("quiet") is None else (turn["quiet"] and quiet)
    return msg


def finish_turn(turn: Dict[str, Any]) -> None:
    """A turn ended: "done" for Herdr, and status.json's msg says how the reply opens, for the
    layouts' "has finished" notification (Herdr's status line stays without it). A quiet turn
    (only herdr_quiet messages) ends "idle" without a summary: Herdr then shows no "finished"
    notification, sound or dot. The next turn starts unmarked."""
    quiet = turn.get("quiet") is True
    turn["quiet"] = None
    if quiet:
        report("idle")
        return
    report("done")
    summary = reply_summary(turn.get("reply"))
    if summary:
        write_status(msg=summary)


def title(text: str) -> None:
    """The terminal's title: what Herdr's agent lists name the chat by."""
    clean = " ".join("".join(c for c in text if c.isprintable() and c not in "\x07\x1b").split())[:60]
    sys.stdout.write(f"\x1b]2;{clean or 'Chat'}\x07")
    sys.stdout.flush()
    write_status(title=clean or "Chat")


def say(text: str) -> None:
    sys.stdout.write(f"\r\x1b[2K{text}")
    sys.stdout.flush()


def view_records(state: str) -> List[Record]:
    out: List[Record] = []
    for name in sorted(n for n in os.listdir(state) if n.startswith("view-") and n.endswith(".jsonl")):
        with open(os.path.join(state, name), encoding="utf-8") as f:
            for line in f:
                try:
                    out.append(json.loads(line))
                except ValueError:
                    pass
    return out


def import_transcript(session: str, cwd: str, state: str, view: View) -> int:
    """Rebuilds the view from ~/.claude/projects/<cwd as a key>/<session>.jsonl. Returns how many
    messages it took. Slash commands show as typed; the transcript's own bookkeeping (meta,
    sub-agents, command output, caveats) is skipped."""
    path = transcript_path(session, cwd)
    taken = 0
    try:
        lines = open(path, encoding="utf-8")
    except OSError:
        return 0  # no transcript: the chat's own history stays (audit L1)
    view.reset()
    with lines:
        for line in lines:
            try:
                e = json.loads(line)
            except ValueError:
                continue
            if e.get("type") not in ("user", "assistant") or e.get("isMeta") or e.get("isSidechain"):
                continue
            content = e.get("message", {}).get("content")
            if e["type"] == "user" and isinstance(content, str) and not command_text(content) \
                    and content.lstrip().startswith(("<command-", "<local-command", "Caveat:")):
                continue
            try:
                compact(e, view)
            except Exception:  # noqa: S112 one odd line mustn't stop the chat from opening (audit L2)
                continue
            taken += 1
    return taken


LSTART = re.compile(r"^[A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d\d:\d\d:\d\d \d{4}$")


def ps_info(pid: int) -> Optional[Tuple[str, str]]:
    """(start time as `ps -o lstart` gives it in UTC, command name) of `pid`, or None."""
    try:
        r = subprocess.run(["ps", "-o", "lstart=,comm=", "-p", str(pid)], capture_output=True, text=True, timeout=5,
                           env={**os.environ, "TZ": "UTC", "LC_ALL": "C"})
    except (OSError, subprocess.TimeoutExpired):
        return None
    parts = r.stdout.split()
    return (" ".join(parts[:5]), " ".join(parts[5:])) if r.returncode == 0 and len(parts) > 5 else None


def claude_alive(pid: int, proc_start: Any = None, ps: Callable[[int], Optional[Tuple[str, str]]] = ps_info) -> bool:
    """Whether `pid` runs and is the Claude Code its registry entry describes. Its procStart (the
    start time as `ps -o lstart` gives it in UTC, Claude Code 2.1.332) tells a reused pid apart
    whatever the program is called; without one, the name must say claude or node (an npm install
    runs as node; audit L3). When it can't be told, it counts, so two writers never meet."""
    try:
        os.kill(pid, 0)
    except (OSError, ValueError):
        return False
    info = ps(pid)
    if info is None:
        return True
    start, comm = info
    if isinstance(proc_start, str) and LSTART.match(" ".join(proc_start.split())):
        return " ".join(proc_start.split()) == start
    return any(n in comm.lower() for n in ("claude", "node"))


def chat_lock(state: str) -> Optional[IO[str]]:
    """The chat's lock (<state>/bridge.lock), held while its bridge runs; None when another bridge
    of the chat holds it. Two bridges started at once both passed the session registry check before
    either Claude Code registered, and both ran the session (2026-12-21). Keep the file open: closing
    it, or the bridge ending, frees the chat. Not inherited by Claude Code (Python's default)."""
    f = open(os.path.join(state, "bridge.lock"), "a", encoding="utf-8")
    try:
        fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        f.close()
        return None
    return f


def own_claude(state: str, pid: int) -> bool:
    """Whether `pid` is the Claude Code this chat's own bridge started (its bridge.json's
    claude_pid): then a second bridge on the chat must leave it be."""
    try:
        with open(os.path.join(state, "bridge.json"), encoding="utf-8") as f:
            claude_pid: Optional[int] = json.load(f).get("claude_pid")
            return claude_pid == pid
    except (OSError, ValueError, AttributeError):
        return False


class SessionHolder(TypedDict):
    """A live Claude Code process registered on a session."""
    pid: int
    entrypoint: Optional[str]   # "cli" (the terminal app) or "sdk-cli" (headless)


def session_holders(session: str, sessions_dir: str, alive: Callable[[int, Any], bool] = claude_alive) -> List[SessionHolder]:
    """The live Claude Code processes registered on `session` in its registry
    (~/.claude/sessions/<pid>.json), as [{pid, entrypoint}] ("cli": the terminal app; "sdk-cli":
    headless, a chat; both register with kind "interactive"). Two processes on one session both write its
    transcript, and Claude Code doesn't stop that (ChmaraX/herdr-chat's finding)."""
    out: List[SessionHolder] = []
    try:
        names = os.listdir(sessions_dir)
    except OSError:
        return out
    for name in sorted(names):
        if not name.endswith(".json"):
            continue
        try:
            with open(os.path.join(sessions_dir, name), encoding="utf-8") as f:
                e = json.load(f)
        except (OSError, ValueError):
            continue
        if isinstance(e, dict) and e.get("sessionId") == session and isinstance(e.get("pid"), int) \
                and alive(e["pid"], e.get("procStart")):
            out.append({"pid": e["pid"], "entrypoint": e.get("entrypoint")})
    return out


class BackgroundNote(TypedDict):
    """stop_background's note record (k "bridge" once in the view)."""
    event: str           # "stopped-background" or "stop-background-failed"
    session: str
    id: Optional[str]    # the background session's short id
    code: Optional[int]  # `claude`'s exit code
    text: str            # what it said


def stop_background(claude_bin: str, session: str, cwd: str, env: Mapping[str, str]) -> Optional[BackgroundNote]:
    """Stop a background copy of `session` with `claude stop`, and say what came of it.

    Claude Code keeps a session running in the background once its terminal tab closes (as it does
    when a tab is switched to a chat), and then refuses to resume it elsewhere: "That session is
    running in the background". Stopping it keeps the conversation.

    `claude stop` takes the background session's own short id, not the session id ("No session
    matching '<uuid>'", 2.1.332), so the id comes from `claude agents --json`, which lists it as
    `id` next to the `sessionId`.

    Returns None when the session isn't running in the background, else a note record: event
    "stopped-background" or "stop-background-failed", with the short `id` (None when the listing
    failed), Claude Code's exit code (None when it couldn't run or took too long) and its message.
    """
    def run(*args: str) -> Tuple[Optional[int], str, str]:
        try:
            r = subprocess.run([claude_bin, *args], cwd=cwd, env=env, capture_output=True, text=True,
                               timeout=15, stdin=subprocess.DEVNULL)
        except (OSError, subprocess.TimeoutExpired) as e:
            return None, "", str(e)
        return r.returncode, r.stdout, "\n".join(s.strip() for s in (r.stdout, r.stderr) if s.strip())[-1000:]

    def failed(short: Optional[str], code: Optional[int], text: str) -> BackgroundNote:
        return {"event": "stop-background-failed", "session": session, "id": short, "code": code, "text": text}

    code, out, text = run("agents", "--json")
    if code != 0:
        return failed(None, code, text)
    try:
        listed = json.loads(out)
    except ValueError:
        return failed(None, code, f"unreadable `claude agents --json`: {out[:200]}")
    short = next((x.get("id") for x in listed if isinstance(x, dict) and x.get("sessionId") == session
                  and x.get("kind") == "background" and x.get("id")), None)
    if short is None:
        return None
    code, _, text = run("stop", short)
    if code != 0:
        return failed(short, code, text)
    return {"event": "stopped-background", "session": session, "id": short, "code": code, "text": text}


# --- Dictation and voice models ----------------------------------------------------------------------
# Hold Space in the composer (or click the mic): main.js runs `--dictate start` (ffmpeg records the
# microphone as raw 16 kHz mono PCM in the chat's folder), then `--dictate stop` (the chosen model
# transcribes it on this computer; the words go to stdout) or `--dictate cancel`. One-shot, like
# --sessions. Each recording has its own id and files, so a late stop or cancel can't touch the
# next one. Every exit path deletes that recording's files: no voice audio stays on disk.
# ffmpeg is killed, not asked to finish: ffmpeg 8.0 (seen 2026-12-03 with a static build) ignored
# SIGINT/SIGTERM while recording and wrote nothing to disk until it ended. So it writes raw PCM,
# flushed per packet (on disk as it records, nothing to finalize), with a time limit in case stop
# never comes, and the bridge wraps the PCM in a WAV header itself.
#
# Models (`--voice status|use|download`, the chat's /voice): NVIDIA Parakeet through sherpa-onnx
# (its runtime and the model downloaded by /voice, pinned and checksum-checked), or Whisper through
# whisper.cpp (whisper-cli from Homebrew or the distribution; the model downloaded by /voice).
# The choice, Whisper's language and the microphone are in ~/.config/herdr-chat/voice.json: a file,
# because Herdr started from the Dock doesn't see environment variables set in a shell profile.
# See README "Dictation" and docs/protocol.md.

DICTATE_ACTIONS = ("start", "stop", "cancel")
DICTATE_ID = re.compile(r"[0-9]{1,16}")
DICTATE_MIN_SECONDS = 0.3   # shorter clips (a tap that just crossed the repeat delay) aren't transcribed
DICTATE_MAX_SECONDS = 300   # ffmpeg stops by itself after this: the microphone is never left on
DICTATE_RATE = 16000        # Hz, mono, 16-bit: what both recognizers want
DICTATE_RECOGNIZE_TIMEOUT = 60
# Non-speech in Whisper's output: [BLANK_AUDIO], (music), [Applause], ...
WHISPER_TAG = re.compile(r"\[[^\]\n]*\]|\([^)\n]*\)")
# What Whisper says over silence or noise, when that is all it says (its training subtitles' sign-offs).
WHISPER_SILENCE = {"thank you.", "thank you", "thanks for watching!", "thanks for watching.", "you", "bye.",
                   "thank you for watching.", "thank you for watching!", "subtitles by the amara.org community"}
MIC_FORMAT = re.compile(r"[a-z0-9_]+")
MIC_DEVICE = re.compile(r"[A-Za-z0-9_.:,@=/+-]{1,200}")
LANGUAGE = re.compile(r"auto|[a-z]{2,3}")
NO_MODEL_HINT = "no voice model is installed: type /voice in a chat to download one"

SHERPA_VERSION = "v2.0.3"
SHERPA_RELEASES = "https://github.com/k2-fsa/sherpa-onnx/releases/download"


class VoiceModel(TypedDict):
    id: str
    name: str
    engine: str          # "sherpa" (Parakeet) or "whisper"
    languages: str
    url: str
    sha256: str          # of the download, checked before anything is unpacked
    size: int            # bytes, for the progress shown in /voice
    files: List[str]     # what must be in the model's folder for it to count as installed


class Runtime(TypedDict):
    name: str            # the archive's name and top folder
    sha256: str
    size: int


# What /voice offers, in its order. Checksums as GitHub and Hugging Face publish them (2026-12-03).
VOICE_MODELS: List[VoiceModel] = [
    {"id": "parakeet-v3", "name": "Parakeet v3", "engine": "sherpa",
     "languages": "25 European languages, found by itself",
     "url": f"{SHERPA_RELEASES}/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2",
     "sha256": "1495e91b59d7fc53ddca91f3431758ec99f8fa253fdb0e1e851be0f72b14b0f9", "size": 487211443,
     "files": ["encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"]},
    {"id": "whisper-large-v3-turbo", "name": "Whisper large-v3-turbo", "engine": "whisper",
     "languages": "99 languages",
     "url": "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin",
     "sha256": "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2", "size": 574041195,
     "files": ["ggml-large-v3-turbo-q5_0.bin"]},
    {"id": "parakeet-en-small", "name": "Parakeet small (English)", "engine": "sherpa",
     "languages": "English only; quicker on slow computers",
     "url": f"{SHERPA_RELEASES}/asr-models/sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8.tar.bz2",
     "sha256": "f628312e9fdf8686374cb01a69425c41732529d540860311f16f37cbc32cfe9b", "size": 108035095,
     "files": ["encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"]},
]

# sherpa-onnx's prebuilt command-line tools, per (sys.platform, machine).
SHERPA_RUNTIMES: Dict[Tuple[str, str], Runtime] = {
    ("darwin", "arm64"): {"name": f"sherpa-onnx-{SHERPA_VERSION}-osx-arm64-shared-no-tts", "size": 20241643,
                          "sha256": "611aee84500fbc8a1295c05c15afeefa74380602ddc1a212e8a703cfe76981fd"},
    ("darwin", "x86_64"): {"name": f"sherpa-onnx-{SHERPA_VERSION}-osx-x64-shared-no-tts", "size": 22792603,
                           "sha256": "d44a9a15dfd318e4db403676056fd89a4984b363dd466a74f130928eb62a325d"},
    ("linux", "x86_64"): {"name": f"sherpa-onnx-{SHERPA_VERSION}-linux-x64-shared-no-tts", "size": 27264882,
                          "sha256": "c16987540bc90cd10bab271023b2dcfb0864892b5af74cb1c9a9c7f1c4efe3af"},
    ("linux", "aarch64"): {"name": f"sherpa-onnx-{SHERPA_VERSION}-linux-aarch64-shared-cpu", "size": 29516176,
                           "sha256": "c42748225180235bdd4ba10f8c4575b54beb8d5b26a5303bb3051026a0fe4e53"},
}


class DictationError(Exception):
    """A dictation or /voice step that can't go on; its message goes to stderr for the chat to show."""


class DictationFiles(TypedDict):
    pcm: str  # what ffmpeg records
    wav: str  # the same with a header, made for the recognizer at stop
    pid: str
    log: str


class VoiceSettings(TypedDict, total=False):
    model: str
    language: str        # Whisper only: "auto" or a code such as "de"; Parakeet finds the language itself
    mic: str             # ffmpeg's <format>:<device>


class Download(TypedDict, total=False):
    id: str
    phase: str           # "runtime", "model", "unpacking", "done" or "error"
    done: int
    total: int
    pid: int
    error: str
    at: float


# --- Paths and settings

def voice_dir(home: str) -> str:
    return os.path.join(home, ".local", "share", APP, "voice")


def model_dir(home: str, m: VoiceModel) -> str:
    return os.path.join(voice_dir(home), "models", m["id"])


def sherpa_runtime(platform: Optional[str] = None, machine: Optional[str] = None) -> Optional[Runtime]:
    """This computer's sherpa-onnx build, or None where there is none."""
    plat = "linux" if (platform or sys.platform).startswith("linux") else (platform or sys.platform)
    arch = {"aarch64": "aarch64", "arm64": "arm64" if plat == "darwin" else "aarch64", "x86_64": "x86_64",
            "amd64": "x86_64"}.get((machine or os.uname().machine).lower(), "")
    return SHERPA_RUNTIMES.get((plat, arch))


def runtime_bin(home: str, rt: Runtime) -> str:
    return os.path.join(voice_dir(home), "runtime", rt["name"], "bin", "sherpa-onnx-offline")


def voice_settings_path(home: str) -> str:
    return os.path.join(home, ".config", APP, "voice.json")


def voice_model(model_id: str) -> Optional[VoiceModel]:
    return next((m for m in VOICE_MODELS if m["id"] == model_id), None)


def read_voice_settings(home: str) -> VoiceSettings:
    """voice.json's valid settings; anything malformed is left out (and so falls back to the default)."""
    try:
        with open(voice_settings_path(home), encoding="utf-8") as f:
            raw = json.load(f)
    except (OSError, ValueError):
        return {}
    out: VoiceSettings = {}
    if not isinstance(raw, dict):
        return out
    if isinstance(raw.get("model"), str) and voice_model(raw["model"]):
        out["model"] = raw["model"]
    if isinstance(raw.get("language"), str) and LANGUAGE.fullmatch(raw["language"]):
        out["language"] = raw["language"]
    if isinstance(raw.get("mic"), str):
        out["mic"] = raw["mic"]  # checked by mic_input, which says what's wrong with it
    return out


def write_voice_settings(home: str, settings: VoiceSettings) -> None:
    path = voice_settings_path(home)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(settings, f, indent=2)
        f.write("\n")
    os.replace(tmp, path)


# --- Which model, and whether it works

def model_installed(home: str, m: VoiceModel) -> bool:
    return all(os.path.isfile(os.path.join(model_dir(home, m), n)) for n in m["files"])


def engine_problem(home: str, m: VoiceModel) -> Optional[str]:
    """Why an installed model's program can't run here, or None."""
    if m["engine"] == "whisper":
        return None if find_tool("whisper-cli") else "needs whisper.cpp: brew install whisper-cpp"
    rt = sherpa_runtime()
    if rt is None:
        return "not available for this computer (sherpa-onnx has no build for it)"
    return None if os.access(runtime_bin(home, rt), os.X_OK) else "its program (sherpa-onnx) is missing: download it again"


def active_model(home: str, settings: VoiceSettings) -> VoiceModel:
    """The chosen model; else the first installed one; else the first on offer."""
    chosen = voice_model(settings.get("model", ""))
    if chosen:
        return chosen
    return next((m for m in VOICE_MODELS if model_installed(home, m)), VOICE_MODELS[0])


def read_download(home: str) -> Optional[Download]:
    try:
        with open(os.path.join(voice_dir(home), "download.json"), encoding="utf-8") as f:
            d = json.load(f)
    except (OSError, ValueError):
        return None
    return cast(Download, d) if isinstance(d, dict) else None


def write_download(home: str, d: Download) -> None:
    path = os.path.join(voice_dir(home), "download.json")
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump({**d, "at": time.time()}, f)
    os.replace(tmp, path)  # whole, never half-written for the chat polling it


def download_running(home: str) -> Optional[Download]:
    """The download in progress, if its process is still the fetch it says it is."""
    d = read_download(home)
    if not d or d.get("phase") in ("done", "error") or not isinstance(d.get("pid"), int):
        return None
    return d if "--voice fetch" in process_command(d["pid"]) else None


def voice_status(home: str) -> Dict[str, Any]:
    """What /voice and the mic button show: the models, which is used, whether dictation works."""
    settings = read_voice_settings(home)
    active = active_model(home, settings)
    running = download_running(home)
    models = []
    for m in VOICE_MODELS:
        installed = model_installed(home, m)
        models.append({"id": m["id"], "name": m["name"], "languages": m["languages"], "size": m["size"],
                       "engine": m["engine"], "installed": installed, "active": m["id"] == active["id"],
                       "needs": engine_problem(home, m) if (installed or m["engine"] == "whisper") else None,
                       "downloading": ({"done": running.get("done", 0), "total": running.get("total", m["size"])}
                                       if running and running.get("id") == m["id"] else None)})
    problem: Optional[str] = None
    if not model_installed(home, active):
        problem = NO_MODEL_HINT
    elif engine_problem(home, active):
        problem = f"{active['name']} {engine_problem(home, active)}"
    elif not find_tool("ffmpeg"):
        problem = "ffmpeg not found: install it (macOS: brew install ffmpeg)"
    last = read_download(home)
    return {"ready": problem is None, "active": active["id"], "problem": problem, "models": models,
            "language": settings.get("language", "auto"), "download": running,
            "failed": last.get("error") if last and last.get("phase") == "error" else None}


def voice_use(home: str, model_id: str) -> None:
    m = voice_model(model_id)
    if m is None:
        raise DictationError(f"no voice model named {model_id!r}")
    if not model_installed(home, m):
        raise DictationError(f"{m['name']} isn't downloaded yet")
    settings = read_voice_settings(home)
    settings["model"] = m["id"]
    write_voice_settings(home, settings)


# --- Downloading (/voice): `download` starts `fetch` detached and returns; the chat polls
# download.json. Every file is checked against its pinned SHA-256 before it's unpacked or used.

def voice_download(home: str, model_id: str) -> None:
    m = voice_model(model_id)
    if m is None:
        raise DictationError(f"no voice model named {model_id!r}")
    running = download_running(home)
    if running:
        raise DictationError(f"already downloading {running.get('id')}; wait for it to finish")
    os.makedirs(voice_dir(home), exist_ok=True)
    write_download(home, {"id": m["id"], "phase": "starting", "done": 0, "total": m["size"]})
    with open(os.path.join(voice_dir(home), "download.log"), "w", encoding="utf-8") as log:
        p = subprocess.Popen([sys.executable, os.path.abspath(__file__), "--voice", "fetch", m["id"]],
                             stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)
    write_download(home, {"id": m["id"], "phase": "starting", "done": 0, "total": m["size"], "pid": p.pid})


def fetch_file(home: str, url: str, sha256: str, size: int, dest: str, progress: Download) -> None:
    """Download `url` to `dest` with curl (the system's certificates, on every Python), reporting
    progress as it grows; `dest` exists afterwards only if its SHA-256 is `sha256`."""
    curl = find_tool("curl")
    if not curl:
        raise DictationError("curl not found: it downloads the models")
    part = dest + ".part"
    try:
        p = subprocess.Popen([curl, "-fsSL", "--retry", "3", "--proto", "=https", "-o", part, url],
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
        while p.poll() is None:
            try:
                write_download(home, {**progress, "done": os.path.getsize(part), "total": size})
            except OSError:
                pass
            time.sleep(0.5)
        if p.returncode != 0:
            err = (p.stderr.read() if p.stderr else "").strip()
            raise DictationError(f"download failed ({url.rsplit('/', 1)[-1]}): {err[-300:] or f'curl exit {p.returncode}'}")
        digest = hashlib.sha256()
        with open(part, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                digest.update(chunk)
        if digest.hexdigest() != sha256:
            raise DictationError(f"checksum mismatch for {url.rsplit('/', 1)[-1]}: the download was refused")
        os.replace(part, dest)
    finally:
        if os.path.exists(part):
            os.unlink(part)


def _safe_member(member: tarfile.TarInfo) -> str:
    """A member's normalized path, refusing anything that isn't a plain file or folder inside the archive."""
    name = os.path.normpath(member.name)
    if not (member.isfile() or member.isdir()) or os.path.isabs(member.name) or name == ".." or name.startswith(".." + os.sep):
        raise DictationError(f"unsafe entry in the download: {member.name!r}")
    return "" if name == "." else name


def extract_tree(archive: str, top: str, dest: str) -> None:
    """Unpack the folder `top` of a .tar.bz2 to `dest` (plain files and folders only)."""
    tmp = dest + ".tmp"
    shutil.rmtree(tmp, ignore_errors=True)
    try:
        with tarfile.open(archive, "r:bz2") as tar:
            members = [(m, _safe_member(m)) for m in tar.getmembers()]
            for m, name in members:
                if m.isfile() and (name == top or name.startswith(top + os.sep)):
                    out = os.path.join(tmp, os.path.relpath(name, top))
                    os.makedirs(os.path.dirname(out), exist_ok=True)
                    src = tar.extractfile(m)
                    if src is None:
                        continue
                    with src, open(out, "wb") as f:
                        shutil.copyfileobj(src, f)
                    os.chmod(out, 0o700 if m.mode & 0o111 else 0o600)
        shutil.rmtree(dest, ignore_errors=True)
        os.replace(tmp, dest)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def extract_files(archive: str, names: List[str], dest: str) -> None:
    """Unpack the files named `names` (wherever they are in the archive) flat into `dest`."""
    tmp = dest + ".tmp"
    shutil.rmtree(tmp, ignore_errors=True)
    os.makedirs(tmp)
    try:
        with tarfile.open(archive, "r:bz2") as tar:
            for m in tar.getmembers():
                name = _safe_member(m)
                if m.isfile() and os.path.basename(name) in names and os.sep + "test_wavs" + os.sep not in os.sep + name:
                    src = tar.extractfile(m)
                    if src is None:
                        continue
                    with src, open(os.path.join(tmp, os.path.basename(name)), "wb") as f:
                        shutil.copyfileobj(src, f)
        missing = [n for n in names if not os.path.isfile(os.path.join(tmp, n))]
        if missing:
            raise DictationError(f"the download lacks {', '.join(missing)}")
        shutil.rmtree(dest, ignore_errors=True)
        os.replace(tmp, dest)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def voice_fetch(home: str, model_id: str) -> None:
    """The detached download: sherpa-onnx's runtime first if a Parakeet model needs it, then the
    model, each checked; then the model is the one used."""
    m = voice_model(model_id)
    if m is None:
        raise DictationError(f"no voice model named {model_id!r}")
    folder = voice_dir(home)
    os.makedirs(os.path.join(folder, "models"), exist_ok=True)
    progress: Download = {"id": m["id"], "pid": os.getpid()}
    try:
        if m["engine"] == "sherpa":
            rt = sherpa_runtime()
            if rt is None:
                raise DictationError("sherpa-onnx has no build for this computer")
            if not os.access(runtime_bin(home, rt), os.X_OK):
                archive = os.path.join(folder, rt["name"] + ".tar.bz2")
                progress["phase"] = "runtime"
                fetch_file(home, f"{SHERPA_RELEASES}/{SHERPA_VERSION}/{rt['name']}.tar.bz2", rt["sha256"], rt["size"], archive, progress)
                try:
                    os.makedirs(os.path.join(folder, "runtime"), exist_ok=True)
                    extract_tree(archive, rt["name"], os.path.join(folder, "runtime", rt["name"]))
                finally:
                    os.unlink(archive)
        progress["phase"] = "model"
        if m["url"].endswith(".tar.bz2"):
            archive = os.path.join(folder, m["id"] + ".tar.bz2")
            fetch_file(home, m["url"], m["sha256"], m["size"], archive, progress)
            try:
                write_download(home, {**progress, "phase": "unpacking", "done": m["size"], "total": m["size"]})
                extract_files(archive, m["files"], model_dir(home, m))
            finally:
                os.unlink(archive)
        else:
            os.makedirs(model_dir(home, m), exist_ok=True)
            fetch_file(home, m["url"], m["sha256"], m["size"], os.path.join(model_dir(home, m), m["files"][0]), progress)
        voice_use(home, m["id"])
        write_download(home, {**progress, "phase": "done", "done": m["size"], "total": m["size"]})
    except BaseException as e:
        write_download(home, {**progress, "phase": "error", "error": str(e) if isinstance(e, DictationError) else f"{type(e).__name__}: {e}"})
        raise


def voice(argv: List[str], home: str) -> int:
    """`--voice status` (JSON), `use <id>`, `download <id>` (starts it, detached), `fetch <id>` (the
    download itself): 0 done, 1 failed (stderr says why), 2 bad arguments."""
    if argv == ["status"]:
        print(json.dumps(voice_status(home)))
        return 0
    if len(argv) != 2 or argv[0] not in ("use", "download", "fetch"):
        print("usage: bridge.py --voice status | use <model> | download <model>", file=sys.stderr)
        return 2
    try:
        {"use": voice_use, "download": voice_download, "fetch": voice_fetch}[argv[0]](home, argv[1])
    except DictationError as e:
        print(f"Voice: {e}", file=sys.stderr)
        return 1
    return 0


# --- Recording and transcribing

def dictation_files(folder: str, rid: str) -> DictationFiles:
    """The files of recording `rid` in a chat's folder."""
    base = os.path.join(folder, f"dictation-{rid}")
    return {"pcm": base + ".pcm", "wav": base + ".wav", "pid": base + ".pid", "log": base + ".log"}


def valid_dictate_dir(folder: str, root: str) -> Optional[str]:
    """`folder` resolved, if it is an existing chat folder directly inside `root` (the chats' state
    folder); else None. Dictation deletes and kills things in it, so nothing else is accepted."""
    real = os.path.realpath(folder)
    return real if os.path.isdir(real) and os.path.dirname(real) == os.path.realpath(root) else None


def ffmpeg_input_devices(listing: str) -> Set[str]:
    """The input formats in `ffmpeg -devices` output (lines like " D  pulse   Pulse audio output")."""
    found: Set[str] = set()
    for line in listing.splitlines():
        m = re.match(r"^ (D[E ]|DE) (\S+)", line)
        if m:
            found.update(n for n in m.group(2).split(",") if n)
    return found


def mic_input(platform: str, devices: Set[str], override: Optional[str]) -> List[str]:
    """ffmpeg's `-f <format> -i <device>` for the microphone. voice.json's "mic" (`format:device`)
    picks another one; else avfoundation's default on macOS, PulseAudio's (PipeWire too) or ALSA's on Linux."""
    if override is not None:
        fmt, _, device = override.partition(":")
        if not (MIC_FORMAT.fullmatch(fmt) and fmt in devices and MIC_DEVICE.fullmatch(device) and not device.startswith("-")):
            raise DictationError(f'voice.json\'s "mic" should be <format>:<device> with a format ffmpeg lists as input '
                                 f"({', '.join(sorted(devices)) or 'none'}), e.g. pulse:default")
        return ["-f", fmt, "-i", device]
    if platform == "darwin":
        return ["-f", "avfoundation", "-i", ":default"]
    if platform.startswith("linux"):
        for fmt in ("pulse", "alsa"):
            if fmt in devices:
                return ["-f", fmt, "-i", "default"]
        raise DictationError("this ffmpeg can't record from PulseAudio or ALSA (see `ffmpeg -hide_banner -devices`)")
    raise DictationError("dictation works on macOS and Linux only")


def clean_transcript(text: str) -> str:
    """The words on one line, without Whisper's non-speech tags; "" when it heard only silence."""
    words = " ".join(WHISPER_TAG.sub(" ", text).split())
    return "" if words.lower() in WHISPER_SILENCE else words


def sherpa_text(stdout: str) -> str:
    """The text of sherpa-onnx-offline's JSON result line ("" when there is none)."""
    for line in reversed(stdout.splitlines()):
        if line.startswith("{"):
            try:
                result = json.loads(line)
            except ValueError:
                return ""
            text = result.get("text") if isinstance(result, dict) else None
            return text if isinstance(text, str) else ""
    return ""


def is_our_ffmpeg(command: str, out: str) -> bool:
    """Whether a process's command line is ffmpeg recording to `out` (a pid file can outlive its
    process, and the pid can be reused by anything)."""
    parts = command.split()
    # ffmpeg itself, or an interpreter running an ffmpeg script (a wrapper; the tests' stand-in).
    return bool(parts) and any(os.path.basename(p) == "ffmpeg" for p in parts[:2]) and parts[-1] == out


_LOGIN_PATH: Dict[str, str] = {}


def find_tool(name: str) -> Optional[str]:
    """A tool on PATH, else on the login shell's PATH (Herdr started from the Dock has a minimal one).
    The login shell is asked only when needed: it is slow, and start is on the key's critical path."""
    found = shutil.which(name)
    if found:
        return found
    if "login" not in _LOGIN_PATH:  # asked once per run: several tools are often missing from it
        _LOGIN_PATH["login"] = merged_path(os.environ.get("PATH"), login_path())
    return shutil.which(name, path=_LOGIN_PATH["login"] or None)


def process_command(pid: int) -> str:
    try:
        # -ww: without a terminal, BSD ps cuts the line at 80 columns, and the recording's path is last.
        r = subprocess.run(["ps", "-ww", "-o", "command=", "-p", str(pid)], capture_output=True, text=True, timeout=5,
                           stdin=subprocess.DEVNULL)
    except (OSError, subprocess.TimeoutExpired):
        return ""
    return r.stdout.strip() if r.returncode == 0 else ""


def read_pid(path: str) -> Optional[int]:
    try:
        with open(path, encoding="utf-8") as f:
            text = f.read().strip()
    except OSError:
        return None
    return int(text) if text.isdigit() else None


def alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def stop_recorder(files: DictationFiles) -> bool:
    """End the recording's ffmpeg: SIGTERM, then SIGKILL (what it recorded is on disk already).
    True once it is gone or wasn't running. Only a pid that is ffmpeg writing this recording is
    signalled."""
    pid = read_pid(files["pid"])
    if pid is None or not is_our_ffmpeg(process_command(pid), files["pcm"]):
        return True
    for sig, wait in ((signal.SIGTERM, 0.3), (signal.SIGKILL, 1.0)):
        try:
            os.kill(pid, sig)
        except ProcessLookupError:
            return True
        end = time.monotonic() + wait
        while time.monotonic() < end:
            if not alive(pid):
                return True
            time.sleep(0.02)
    return False


def remove_recording(files: DictationFiles) -> None:
    for path in (files["pcm"], files["wav"], files["pid"], files["log"]):
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass


def pcm_to_wav(pcm: str, wav: str) -> float:
    """Wrap raw 16 kHz mono 16-bit PCM in a WAV header; the recording's length in seconds."""
    with open(pcm, "rb") as f:
        data = f.read()
    data = data[:len(data) - len(data) % 2]  # a sample cut in half by the kill
    with wave.open(wav, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(DICTATE_RATE)
        w.writeframes(data)
    return len(data) / (2.0 * DICTATE_RATE)


def ready_model(home: str, settings: VoiceSettings) -> VoiceModel:
    """The model to transcribe with, or why there is none to use."""
    m = active_model(home, settings)
    if not model_installed(home, m):
        raise DictationError(NO_MODEL_HINT)
    problem = engine_problem(home, m)
    if problem:
        raise DictationError(f"{m['name']} {problem}")
    return m


def recognize(home: str, m: VoiceModel, settings: VoiceSettings, wav: str) -> str:
    """The words in `wav`, by the model's program."""
    folder = model_dir(home, m)
    if m["engine"] == "whisper":
        argv = [find_tool("whisper-cli") or "whisper-cli", "-m", os.path.join(folder, m["files"][0]), "-f", wav,
                "-l", settings.get("language", "auto"), "-nt", "-np", "-sns"]
        label = "Whisper"
    else:
        rt = sherpa_runtime()
        if rt is None:  # ready_model checked it; kept for the type checker
            raise DictationError("sherpa-onnx has no build for this computer")
        argv = [runtime_bin(home, rt), f"--encoder={folder}/encoder.int8.onnx", f"--decoder={folder}/decoder.int8.onnx",
                f"--joiner={folder}/joiner.int8.onnx", f"--tokens={folder}/tokens.txt", "--model-type=nemo_transducer",
                f"--num-threads={min(4, os.cpu_count() or 1)}", wav]
        label = "Parakeet"
    try:
        r = subprocess.run(argv, capture_output=True, text=True, errors="replace", timeout=DICTATE_RECOGNIZE_TIMEOUT,
                           stdin=subprocess.DEVNULL)
    except subprocess.TimeoutExpired as e:
        raise DictationError(f"{label} took longer than {DICTATE_RECOGNIZE_TIMEOUT} s") from e
    except OSError as e:
        raise DictationError(f"{label} couldn't start: {e}") from e
    if r.returncode != 0:
        raise DictationError(f"{label} failed (exit {r.returncode}): {r.stderr.strip()[-500:]}")
    return r.stdout if m["engine"] == "whisper" else sherpa_text(r.stdout)


def dictate_start(folder: str, rid: str) -> int:
    home = os.path.expanduser("~")
    settings = read_voice_settings(home)
    ready_model(home, settings)  # no model, no recording: say so at once
    ffmpeg = find_tool("ffmpeg")
    if not ffmpeg:
        raise DictationError("ffmpeg not found: install it (macOS: brew install ffmpeg)")
    try:
        listing = subprocess.run([ffmpeg, "-hide_banner", "-devices"], capture_output=True, text=True, timeout=10,
                                 stdin=subprocess.DEVNULL).stdout
    except (OSError, subprocess.TimeoutExpired):
        listing = ""
    args = mic_input(sys.platform, ffmpeg_input_devices(listing), settings.get("mic"))
    # Leftovers of a crash: stop what is still recording, then delete the files.
    for name in os.listdir(folder):
        m = re.fullmatch(r"dictation-([0-9]{1,16})\.pid", name)
        if m:
            old = dictation_files(folder, m.group(1))
            stop_recorder(old)
            remove_recording(old)
    files = dictation_files(folder, rid)
    try:
        with open(files["log"], "w", encoding="utf-8") as log:
            p = subprocess.Popen([ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", *args,
                                  "-ac", "1", "-ar", str(DICTATE_RATE), "-t", str(DICTATE_MAX_SECONDS),
                                  "-flush_packets", "1", "-f", "s16le", "-y", files["pcm"]],
                                 stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)
        with open(files["pid"], "w", encoding="utf-8") as f:
            f.write(str(p.pid))
        try:  # a microphone that can't be opened fails at once: say so now, not on release
            code = p.wait(timeout=0.15)
        except subprocess.TimeoutExpired:
            return 0
        with open(files["log"], encoding="utf-8", errors="replace") as f:
            tail = f.read().strip()[-500:]
        raise DictationError(f"ffmpeg couldn't record (exit {code}): {tail or 'no message'}")
    except BaseException:
        remove_recording(files)
        raise


def dictate_stop(folder: str, rid: str) -> int:
    files = dictation_files(folder, rid)
    try:
        if not os.path.exists(files["pid"]):
            raise DictationError("no recording to stop")
        if not stop_recorder(files):
            raise DictationError("ffmpeg didn't stop recording, even when killed")
        try:
            seconds = pcm_to_wav(files["pcm"], files["wav"])
        except OSError:
            seconds = 0.0
        if seconds < DICTATE_MIN_SECONDS:
            return 0
        home = os.path.expanduser("~")
        settings = read_voice_settings(home)
        text = clean_transcript(recognize(home, ready_model(home, settings), settings, files["wav"]))
        if text:
            print(text)
        return 0
    finally:
        remove_recording(files)


def dictate_cancel(folder: str, rid: str) -> int:
    files = dictation_files(folder, rid)
    try:
        stop_recorder(files)
    finally:
        remove_recording(files)
    return 0


def dictate(argv: List[str], root: str) -> int:
    """`--dictate <action> <dir> <id>`: 0 done (stop prints the words, if any), 1 failed (stderr
    says why), 2 bad arguments."""
    if len(argv) != 3 or argv[0] not in DICTATE_ACTIONS or not DICTATE_ID.fullmatch(argv[2]):
        print("usage: bridge.py --dictate start|stop|cancel <chat folder> <number>", file=sys.stderr)
        return 2
    folder = valid_dictate_dir(argv[1], root)
    if folder is None:
        print(f"not a chat folder in {root}: {argv[1]}", file=sys.stderr)
        return 2
    step = {"start": dictate_start, "stop": dictate_stop, "cancel": dictate_cancel}[argv[0]]
    try:
        return step(folder, argv[2])
    except DictationError as e:
        print(f"Dictation: {e}", file=sys.stderr)
        return 1


def main() -> int:
    # First, before any subcommand: the chat's files (recordings too) are its owner's alone (audit M2).
    os.umask(0o077)
    # bridge.py --dictate start|stop|cancel <dir> <id>: hold-Space dictation (see above).
    if len(sys.argv) >= 2 and sys.argv[1] == "--dictate":
        return dictate(sys.argv[2:], os.path.join(os.path.expanduser("~"), ".local", "state", APP))
    # bridge.py --voice status|use|download <model>: the chat's /voice (see above).
    if len(sys.argv) >= 2 and sys.argv[1] == "--voice":
        return voice(sys.argv[2:], os.path.expanduser("~"))
    # bridge.py --sessions <cwd> [<exclude>]: /resume's list as JSON, then nothing else.
    if len(sys.argv) >= 3 and sys.argv[1] == "--sessions":
        print(json.dumps(list_sessions(sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else None), ensure_ascii=False))
        return 0
    ap = argparse.ArgumentParser()
    ap.add_argument("--state", required=True)
    ap.add_argument("--session", required=True)
    ap.add_argument("--cwd", required=True)
    ap.add_argument("--resume", action="store_true")
    ap.add_argument("--import", dest="import_", action="store_true")
    ap.add_argument("--fork-from", dest="fork_from")  # /fork: the conversation this chat copies
    ap.add_argument("--model")
    ap.add_argument("--effort", choices=["low", "medium", "high", "xhigh", "max", "auto"])
    ap.add_argument("--mode", choices=["default", "acceptEdits", "auto", "plan", "dontAsk"])
    ap.add_argument("--claude", default="claude")
    ap.add_argument("--backend", choices=sorted(AGENT_NAMES), default="claude")
    ap.add_argument("--conversation")  # Antigravity only: the conversation of agy to continue
    a = ap.parse_args()
    agent = AGENT_NAMES[a.backend]  # for messages: "Claude Code" or "Antigravity"
    claude_only = a.backend == "claude"  # background copies, the session registry and transcripts

    inbox = os.path.join(a.state, "inbox")
    os.makedirs(inbox, exist_ok=True)
    secure_dirs(a.state)
    prune_raw_logs(os.path.dirname(os.path.abspath(a.state)))
    events = RawLog(os.path.join(a.state, "events.jsonl"))
    # One bridge per chat: a second start (a double-clicked Resume) leaves the running one be.
    chat_held = chat_lock(a.state)
    if chat_held is None:
        events.write(json.dumps({"type": "bridge", "event": "already-running"}))
        return 1

    view = View(a.state)
    STATUS["path"] = os.path.join(a.state, "status.json")

    def note(obj: Mapping[str, Any]) -> None:
        """A line of our own, in the raw log and the view (k "bridge")."""
        events.write(json.dumps({"type": "bridge", **obj}))
        view.add({"k": "bridge", **obj})

    # Claude Code and the commands it runs get the login shell's PATH and API key (see login_env),
    # the key only where the terminal app would use it (see with_api_key).
    env = claude_env(os.environ, *login_env())
    claude_bin = find_claude(a.claude, env["PATH"], os.path.expanduser("~"))
    if claude_only:
        env = with_api_key(env, key_choice(env.get("ANTHROPIC_API_KEY"), claude_config_path()),
                           lambda: subscription_login(claude_bin, env))
    stopped = stop_background(claude_bin, a.session, a.cwd, env) if a.resume and claude_only else None
    # One writer per session: another Claude Code with it open (the terminal app in another tab)
    # would write the same transcript. A closing one gets a few seconds; one that stays, keeps it.
    if a.resume and claude_only:
        sessions_dir = os.path.join(os.path.expanduser("~"), ".claude", "sessions")
        holders = session_holders(a.session, sessions_dir)
        for _ in range(16):
            if not holders:
                break
            time.sleep(0.5)
            holders = session_holders(a.session, sessions_dir)
        if holders:
            h = holders[0]
            if own_claude(a.state, h["pid"]):
                # This chat's own bridge already runs it (a second start of the same chat): leave the
                # chat's view and status to that bridge, and say so only in the raw log.
                events.write(json.dumps({"type": "bridge", "event": "already-running", "pid": h["pid"]}))
                return 1
            where = "Claude Code's terminal app" if h.get("entrypoint") == "cli" else "another chat or Claude Code run"
            note({"event": "error", "message": f"This conversation is open in {where} (process {h['pid']}). "
                                               "Close it there, then Resume here."})
            report("error", msg="Open in another Claude Code")
            write_status(state="ended")
            return 1
    # Only now, with the session free: a bridge that refuses leaves the chat's view as it is (it
    # used to rebuild it first, wiping the records of the bridge that holds the session).
    # A fork not yet written shows the history of the conversation it copies.
    source = fork_pending(a) if claude_only else None
    imported = import_transcript(source or a.session, a.cwd, a.state, view) if a.import_ and claude_only else 0
    if stopped:
        note(stopped)
    args = backend_args(a, claude_bin)
    try:
        claude = subprocess.Popen(args, cwd=a.cwd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, text=True, bufsize=1, encoding="utf-8")
    except OSError as e:
        note({"event": "error", "message": f"Couldn't start {agent}: {e}"})
        report("error", msg=f"Couldn't start {agent}")
        say(f"herdr-chat: couldn't start {agent}: {e}\n")
        return 1

    with open(os.path.join(a.state, "bridge.json"), "w") as f:
        json.dump({"pid": os.getpid(), "claude_pid": claude.pid, "session": a.session, "cwd": a.cwd,
                   "started_ms": int(time.time() * 1000)}, f)
    # "shell": this bridge runs ! commands (an older one would hand them to Claude Code).
    started = {"event": "start", "session": a.session, "resume": a.resume, "cwd": a.cwd, "imported": imported,
               "shell": True, "backend": a.backend}
    note(started)
    if a.effort:  # Claude Code doesn't report the effort; the chat shows what it was started with
        view.add({"k": "effort", "effort": a.effort})
    # What a rebuilt view starts with (an Antigravity conversation imported: history_replay).
    opening = [{"k": "bridge", **started}] + ([{"k": "effort", "effort": a.effort}] if a.effort else [])
    shells = Shells(view, a.cwd, env)  # the person's ! commands
    changes: Dict[str, Tuple[str, Any]] = {}  # the chat's model / effort requests waiting for Claude Code's answer
    # The turn: whether Claude Code reports session states (then idle, not result, ends a turn),
    # whether one runs, and when the last one ended (for the stop watchdog).
    # "reply": Claude's last top-level reply text this turn, for the finished turn's notification.
    # "quiet": whether every message this turn was marked herdr_quiet (None before the first).
    turn: Dict[str, Any] = {"states": False, "running": False, "ended": None, "reply": None, "quiet": None}
    takebacks: Dict[str, Any] = {}  # the chat's take-back requests waiting for Claude Code's answer: {id: uuid}
    remotes: Dict[str, bool] = {}   # the chat's Remote Control requests waiting for Claude Code's answer: {id: on}
    # Named after its first message, once there is one (an imported or resumed chat has it already).
    first = next((r.get("text") for r in view_records(a.state) if r.get("k") == "user" and r.get("text")), None)
    title(first or "Chat")
    named = {"done": bool(first)}
    report("idle")
    say(f"herdr-chat · {os.path.basename(a.cwd.rstrip('/')) or a.cwd} · ready")

    lock = threading.Lock()

    def to_claude(line: str) -> None:
        with lock:
            try:
                pipe(claude.stdin).write(line.rstrip("\n") + "\n")
                pipe(claude.stdin).flush()
            except (BrokenPipeError, ValueError):
                pass

    tasks = TaskOutput(a.state, to_claude)

    def read_out() -> None:
        for line in pipe(claude.stdout):
            try:
                ev = json.loads(line)
            except ValueError:
                events.write(line)
                continue
            events.write(line, ev)
            if ev.get("type") == "system" and ev.get("subtype") == "history_replay":
                try:
                    start_over(view, opening)  # the conversation's history follows
                except Exception as e:  # the view must never stop the relay
                    note({"event": "error", "message": f"view: {e}"})
                continue
            reply = turn_reply(ev)
            if reply:
                turn["reply"] = reply
            try:
                compact(ev, view)
                tasks.event(ev)
            except Exception as e:  # the view must never stop the relay
                note({"event": "error", "message": f"view: {e}"})
            t = ev.get("type")
            if t == "stream_event" and ev.get("event", {}).get("type") == "message_start":
                turn["running"] = True
                report("working")
                say("herdr-chat · working")
            elif t == "control_request" and ev.get("request", {}).get("subtype") == "can_use_tool":
                req = ev["request"]
                report("blocked", *blocked_status(req))
                say(f"herdr-chat · waiting for permission: {req.get('tool_name')}")
            elif t == "control_response":
                rec = settings_record(changes, ev)
                if rec:
                    changes.pop(ev["response"]["request_id"], None)
                    view.add(rec)
                gone = unqueued_record(takebacks, ev)
                if gone:
                    takebacks.pop(ev["response"]["request_id"], None)
                    view.add(gone)
                remote = remote_record(remotes, ev)
                if remote:
                    remotes.pop(ev["response"]["request_id"], None)
                    view.add(remote)
                try:
                    save_commands(ev, a.state)
                    save_models(ev, a.state)
                except OSError as e:
                    note({"event": "error", "message": f"commands: {e}"})
            elif t == "control_cancel_request":
                report("working")  # the request it waited on was withdrawn
            elif t == "conversation_reset":
                shells.drop()  # /clear: waiting ! commands belong to the cleared conversation
            elif t == "system" and ev.get("subtype") == "session_state_changed":
                turn["states"] = True
                if ev.get("state") == "running":
                    turn["running"] = True
                elif ev.get("state") == "idle":
                    turn["running"], turn["ended"] = False, time.time()
                    finish_turn(turn)
                    say("herdr-chat · ready")
            elif t == "result":
                turn["ended"] = time.time()
                if not turn["states"]:  # an older Claude Code: the result ends the turn
                    turn["running"] = False
                    finish_turn(turn)
                    say("herdr-chat · ready")

    def read_err() -> None:
        for line in pipe(claude.stderr):
            note({"event": "stderr", "text": line.rstrip("\n")})

    threading.Thread(target=read_out, daemon=True).start()
    threading.Thread(target=read_err, daemon=True).start()
    # The slash commands with descriptions (system/init has names only), for the chat's "/" menu.
    to_claude(json.dumps({"type": "control_request", "request_id": COMMANDS_REQUEST, "request": {"subtype": "initialize"}}))

    stopping = {"now": False}

    def stop(_sig: int, _frame: Optional[FrameType]) -> None:
        stopping["now"] = True

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGHUP, stop)

    # The inbox: one JSON object per file, named so they sort in the order sent.
    while claude.poll() is None and not stopping["now"]:
        try:
            names = sorted(n for n in os.listdir(inbox) if n.endswith(".json"))
        except FileNotFoundError:
            os.makedirs(inbox, exist_ok=True)
            names = []
        for name in names:
            path = os.path.join(inbox, name)
            try:
                with open(path, encoding="utf-8") as f:
                    text = f.read()
                if not inbox_ready(text, time.time() - os.path.getmtime(path)):
                    break  # still being written: it and the ones after it wait, so the order holds
                os.unlink(path)
            except OSError:
                continue
            msgs, bad = inbox_messages(text)
            if bad:
                note({"event": "error", "message": "The chat sent a line that isn't a JSON object"})
            for msg in msgs:
                if msg.get("type") == "herdr_shell" and isinstance(msg.get("command"), str) and msg.get("id"):
                    shells.start(str(msg["id"]), msg["command"])  # the chat's own: not for Claude Code
                    continue
                if msg.get("type") == "herdr_shell_stop":
                    shells.stop(str(msg.get("id")))
                    continue
                if msg.get("type") == "user":
                    turn["reply"] = None  # a new turn: its reply is still to come
                    msg = take_quiet(msg, turn)
                    report("working")
                    content = msg.get("message", {}).get("content")
                    if not named["done"] and isinstance(content, str):
                        named["done"] = True
                        title(content)
                    # ! commands since the last message go with this one, as in the terminal app (a
                    # slash command must stay first, so they wait for the next message after it).
                    if isinstance(content, str) and not content.lstrip().startswith("/"):
                        msg, _ = with_shell_context(msg, shells.take())
                elif msg.get("type") == "control_request" and (msg.get("request") or {}).get("subtype") == "interrupt" \
                        and turn["running"]:
                    # Stop: if Claude Code hasn't ended the turn after INTERRUPT_GRACE, end Claude
                    # Code (the chat then offers Resume) rather than leave the chat stuck.
                    def watch(sent: float) -> None:
                        time.sleep(INTERRUPT_GRACE)
                        if interrupt_overdue(sent, turn["ended"], time.time()) and claude.poll() is None:
                            note({"event": "error", "message": f"{agent} didn't stop within {INTERRUPT_GRACE:.0f} s, so it was ended. Resume to go on."})
                            claude.kill()
                    threading.Thread(target=watch, args=(time.time(),), daemon=True).start()
                elif back := take_back(msg):
                    rid, uid = back
                    takebacks[rid] = uid
                elif change := settings_change(msg):
                    rid, kind, value = change
                    changes[rid] = (kind, value)
                elif toggle := remote_change(msg):
                    rid, enabled = toggle
                    remotes[rid] = enabled
                elif msg.get("type") == "control_response":
                    # The person answered a permission request: record it for the view.
                    view.add(answer_record(msg))
                    report("working")
                to_claude(json.dumps(msg))
        time.sleep(0.08)

    shells.stop_all()
    if claude.poll() is None:
        try:
            pipe(claude.stdin).close()
        except OSError:
            pass
        try:
            claude.wait(timeout=5)
        except subprocess.TimeoutExpired:
            claude.terminate()
            try:
                claude.wait(timeout=5)
            except subprocess.TimeoutExpired:
                claude.kill()
    code = claude.wait()
    time.sleep(0.2)  # let the readers finish the last lines
    note({"event": "exit", "code": code})
    report("idle")
    write_status(state="ended")
    say(f"herdr-chat · {agent} ended ({code})\n")
    return 0 if code == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
