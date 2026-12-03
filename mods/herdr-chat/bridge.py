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
--dictate start|stop|cancel <dir> <id> (hold-Space dictation, with ffmpeg and whisper.cpp).

Standard library only. Ends when claude ends, or on SIGTERM/SIGHUP (it ends claude first).
"""
import argparse
import json
import os
import re
import shutil
import signal
import subprocess  # nosec B404: argument lists only, never a shell
import sys
import threading
import time
import wave
from typing import Dict, List, Optional, Set, TypedDict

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


def write_status(**changes):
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


def secure_dirs(state):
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

    def __init__(self, path, limit=RAW_LIMIT):
        self.path, self.limit = path, limit
        self.lock = threading.Lock()
        self.f = open(path, "a", encoding="utf-8")

    def write(self, line, ev=None):
        if isinstance(ev, dict) and ev.get("type") == "stream_event":
            return
        with self.lock:
            if self.f.tell() > self.limit:
                self.f.close()
                os.replace(self.path, self.path + ".1")
                self.f = open(self.path, "a", encoding="utf-8")
            self.f.write(line if line.endswith("\n") else line + "\n")
            self.f.flush()

    def close(self):
        with self.lock:
            self.f.close()


def prune_raw_logs(root, keep_days=RAW_KEEP_DAYS, now=None):
    """Deletes the raw logs (events.jsonl and .1) of ended chats in `root` whose status hasn't
    changed for `keep_days`. The view, meta and status stay: the chat keeps its history. Returns
    the folders it pruned."""
    now = time.time() if now is None else now
    pruned = []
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


def inbox_ready(text, age):
    """Whether an inbox file is whole: the mod ends each with a newline, so one without it may be
    half-written; it gets INBOX_WAIT seconds to be finished before it is taken anyway (audit M3)."""
    return text.endswith("\n") or age >= INBOX_WAIT


class View:
    """The compact record the mod reads: view-NNNN.jsonl chunks plus live.json."""

    def __init__(self, state):
        self.state = state
        names = sorted(n for n in os.listdir(state) if n.startswith("view-") and n.endswith(".jsonl"))
        self.n = int(names[-1][5:9]) if names else 1
        self.live = {}
        self.live_at = 0.0
        self.mode = None
        self.lock = threading.Lock()

    def add(self, record):
        with self.lock:
            path = os.path.join(self.state, f"view-{self.n:04d}.jsonl")
            if os.path.exists(path) and os.path.getsize(path) > CHUNK:
                self.n += 1
                path = os.path.join(self.state, f"view-{self.n:04d}.jsonl")
            record["at"] = int(time.time() * 1000)
            with open(path, "a", encoding="utf-8") as f:
                f.write(json.dumps(record, ensure_ascii=False) + "\n")

    def reset(self):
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

    def write_live(self, force=False):
        now = time.time()
        if not force and now - self.live_at < LIVE_EVERY:
            return
        self.live_at = now
        tmp = os.path.join(self.state, "live.json.tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(self.live, f, ensure_ascii=False)
        os.replace(tmp, os.path.join(self.state, "live.json"))

    def stream(self, ev):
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

    def clear_live(self):
        self.live = {}
        self.write_live(force=True)


def task_tail(output):
    """The end of a running command's output, as a terminal shows it: colour codes dropped, a line
    redrawn with carriage returns (a progress bar) as its last state, the last TASK_LINES lines."""
    lines = [ln.rsplit("\r", 1)[-1] for ln in ANSI.sub("", output).rstrip("\n").split("\n")]
    text = "\n".join(lines[-TASK_LINES:])
    return text[-TASK_CHARS:], (len(lines) if output.strip() else 0)


class TaskOutput:
    """Live output of running Bash commands. Claude Code streams none: a foreground command that
    runs past ~3 s becomes a task (system/task_started, local_bash), and get_task_output answers
    with everything so far. Polled every TASK_EVERY s until the task or the tool's result ends it;
    the last lines go to tasks.json ({tool_use_id: {text, lines}}), replaced whole each time."""

    def __init__(self, state, send, interval=TASK_EVERY):
        self.state, self.send, self.interval = state, send, interval
        self.running = {}   # task_id: tool_use_id
        self.pending = {}   # request_id: task_id
        self.shown = {}     # tool_use_id: {text, lines}
        self.n = 0
        self.lock = threading.Lock()
        self.thread = None
        self.write()  # what a bridge that died left is gone: nothing runs yet

    def poll(self):
        with self.lock:
            asks = []
            for task in self.running:
                self.n += 1
                rid = f"{TASK_REQUEST}{self.n}"
                self.pending[rid] = task
                asks.append({"type": "control_request", "request_id": rid,
                             "request": {"subtype": "get_task_output", "task_id": task}})
        for msg in asks:
            self.send(json.dumps(msg))

    def loop(self):
        while True:
            time.sleep(self.interval)
            with self.lock:
                if not self.running:
                    self.thread = None
                    return
            self.poll()

    def write(self):
        tmp = os.path.join(self.state, "tasks.json.tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(self.shown, f, ensure_ascii=False)
        os.replace(tmp, os.path.join(self.state, "tasks.json"))

    def end(self, task=None, tool=None):
        with self.lock:
            for t, u in list(self.running.items()):
                if t == task or u == tool:
                    del self.running[t]
                    self.shown.pop(u, None)
            self.write()

    def event(self, ev):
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


def tool_text(content):
    if isinstance(content, str):
        text = content
    else:
        text = "\n".join(c.get("text", "") for c in content or [] if isinstance(c, dict) and c.get("type") == "text")
    return text if len(text) <= TOOL_TEXT else text[:TOOL_TEXT] + f"\n… ({len(text) - TOOL_TEXT} more characters)"


SHELL_CONTEXT = 30000    # characters of a ! command's output Claude gets (Claude Code's own cap)
SHELL_INPUT = re.compile(r"^<bash-input>(.*)</bash-input>$", re.S)
SHELL_OUTPUT = re.compile(r"^<bash-stdout>(.*?)</bash-stdout><bash-stderr>(.*)</bash-stderr>$", re.S)
SHELL_BLOCK = re.compile(r"<bash-input>.*?</bash-input>\n<bash-stdout>.*?</bash-stdout><bash-stderr>.*?</bash-stderr>\n\n", re.S)


def capped(text, limit):
    """`text` cut at `limit` characters, saying how many more there were."""
    return text if len(text) <= limit else text[:limit] + f"\n… ({len(text) - limit} more characters)"


def shell_context(command, stdout, stderr):
    """A ! command and its output as Claude Code's terminal app saves them in a conversation
    (<bash-input>, then <bash-stdout> and <bash-stderr>), for Claude to read with the next message."""
    return (f"<bash-input>{command}</bash-input>\n"
            f"<bash-stdout>{capped(stdout, SHELL_CONTEXT)}</bash-stdout><bash-stderr>{capped(stderr, SHELL_CONTEXT)}</bash-stderr>\n\n")


def without_shell_context(text):
    """A message's own text without the ! commands sent ahead of it (the chat shows those as rows)."""
    if not isinstance(text, str):
        return text
    while True:
        m = SHELL_BLOCK.match(text)
        if not m:
            return text
        text = text[m.end():]


def with_shell_context(msg, context):
    """The person's message with `context` (pending ! commands) put before its text; unchanged for
    a slash command, which must stay first (the commands wait for the next message), or no context."""
    content = (msg.get("message") or {}).get("content")
    if not context or not isinstance(content, str) or content.lstrip().startswith("/"):
        return msg, False
    return {**msg, "message": {**msg["message"], "content": context + content}}, True


def read_capped(stream, limit, out):
    """Reads `stream` to its end, keeping its first `limit` characters in out["text"] and counting
    the rest in out["more"] (a command that prints without end can't fill the memory)."""
    kept, more = [], 0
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

    def __init__(self, view, cwd, env, program=None):
        self.view, self.cwd, self.env = view, cwd, env
        self.shell = program or env.get("SHELL") or "/bin/sh"
        self.lock = threading.Lock()
        self.procs = {}
        self.stopped = set()
        self.pending = []

    def start(self, sid, command):
        self.view.add({"k": "shell", "id": sid, "command": command})
        t = threading.Thread(target=self.run, args=(sid, command), daemon=True)
        t.start()
        return t

    def run(self, sid, command):
        try:
            p = subprocess.Popen([self.shell, "-c", command], cwd=self.cwd, env=self.env, stdin=subprocess.DEVNULL,
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, errors="replace",
                                 start_new_session=True)
        except OSError as e:
            self.view.add({"k": "shell_done", "id": sid, "code": None, "stopped": False, "stdout": "", "stderr": str(e)})
            return
        with self.lock:
            self.procs[sid] = p
        out, err = {}, {}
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

    def stop(self, sid):
        with self.lock:
            p = self.procs.get(sid)
            if p is None:
                return False
            self.stopped.add(sid)
        try:
            os.killpg(p.pid, signal.SIGTERM)
        except OSError:
            return False

        def kill_later():
            time.sleep(3)
            if p.poll() is None:
                try:
                    os.killpg(p.pid, signal.SIGKILL)
                except OSError:
                    pass
        threading.Thread(target=kill_later, daemon=True).start()
        return True

    def stop_all(self):
        with self.lock:
            ids = list(self.procs)
        for sid in ids:
            self.stop(sid)

    def take(self):
        """The ! commands Claude hasn't seen, as one text, and none pending after."""
        with self.lock:
            text, self.pending = "".join(self.pending), []
        return text

    def drop(self):
        """After a /clear: what was waiting belongs to the cleared conversation."""
        with self.lock:
            self.pending = []


def command_text(text):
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


def save_commands(ev, state):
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


def login_path(timeout=5):
    """The PATH the person's login shell sets up (None if it can't be had). Herdr started from
    macOS's Dock passes on a minimal PATH, without Homebrew or ~/.local/bin."""
    shell = os.environ.get("SHELL") or "/bin/sh"
    try:
        r = subprocess.run([shell, "-lc", 'printf "%s" "$PATH"'], capture_output=True, text=True,
                           timeout=timeout, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.TimeoutExpired):
        return None
    lines = r.stdout.strip().splitlines()  # a login shell may print a greeting first
    return lines[-1] if r.returncode == 0 and lines else None


def merged_path(old, new):
    """The login shell's PATH first, then what the old one has besides."""
    parts = [p for p in (new or "").split(os.pathsep) if p]
    return os.pathsep.join(parts + [p for p in (old or "").split(os.pathsep) if p and p not in parts])


def find_claude(name, path, home):
    """claude's full path: on `path`, else where its installers put it; the bare name if nowhere
    (then starting it fails with a clear message). A path given in full comes back as it is
    (joining a folder with an absolute path gives the absolute path)."""
    usual = [os.path.join(home, ".local", "bin", name), os.path.join(home, ".claude", "local", name),
             f"/opt/homebrew/bin/{name}", f"/usr/local/bin/{name}"]
    for cand in [os.path.join(d, name) for d in (path or "").split(os.pathsep) if d] + usual:
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    return name


def claude_env(base, login):
    """Claude Code's environment: the login shell's PATH first (see login_path); session state
    events on (system/session_state_changed: running / idle, the real end of a turn); NODE_OPTIONS
    left out (it breaks the CLI when it runs on Node). The last two from ChmaraX/herdr-chat."""
    env = dict(base)
    env["PATH"] = merged_path(env.get("PATH", ""), login)
    env["CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS"] = "1"
    env.pop("NODE_OPTIONS", None)
    return env


def is_notice(text):
    """A notice Claude Code writes into the conversation as a user message (a background task's end,
    <task-notification>…, seen 2026-12-02): bookkeeping, never shown as something the person wrote."""
    return isinstance(text, str) and text.lstrip().startswith("<task-notification>")


def transcript_path(session, cwd):
    """Claude Code's transcript of a session: ~/.claude/projects/<cwd as a key>/<session>.jsonl."""
    key = re.sub(r"[^A-Za-z0-9]", "-", cwd)
    return os.path.join(os.path.expanduser("~/.claude/projects"), key, f"{session}.jsonl")


def session_title(path, scan=400):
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


def list_sessions(cwd, exclude=None, limit=40):
    """/resume's list: the conversations Claude Code keeps for this folder, newest first, each
    {session, title, at (ms)}; those where nothing was said yet are left out."""
    folder = os.path.dirname(transcript_path("x", cwd))
    try:
        names = [n for n in os.listdir(folder) if n.endswith(".jsonl") and n[:-6] != exclude]
    except OSError:
        return []
    found = []
    for name in names:
        path = os.path.join(folder, name)
        try:
            found.append((os.path.getmtime(path), name[:-6], path))
        except OSError:
            continue
    out = []
    for mtime, session, path in sorted(found, reverse=True):
        title = session_title(path)
        if title:
            out.append({"session": session, "title": title, "at": int(mtime * 1000)})
        if len(out) >= limit:
            break
    return out


def fork_pending(a):
    """The conversation a forked chat copies, while the copy has no transcript yet (Claude Code
    writes it with the copy's first message, checked 2026-12-02): then it is started as a copy
    again, with the original's history. None once the copy exists, or for a chat no fork."""
    source = getattr(a, "fork_from", None)
    return source if source and not os.path.exists(transcript_path(a.session, a.cwd)) else None


def claude_args(a, claude_bin):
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


def backend_args(a, claude_bin):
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


def interrupt_overdue(sent, ended, now):
    """Whether a stop sent at `sent` has gone unanswered too long: no turn ended since."""
    return (ended is None or ended < sent) and now - sent >= INTERRUPT_GRACE


def blocked_status(req):
    """(kind, message) for the status a waiting request reports: a question (AskUserQuestion)
    waits on an answer, anything else on a permission."""
    if req.get("tool_name") == "AskUserQuestion":
        qs = (req.get("input") or {}).get("questions") or []
        return "question", (qs[0].get("question") if qs and isinstance(qs[0], dict) else None) or "Claude asks a question"
    return "permission", f"Allow {req.get('display_name') or req.get('tool_name')}?"


def answer_record(msg):
    """The view record for the person's answer to a request; a question's answers are kept, so the
    chat can show what was chosen."""
    r = msg.get("response", {})
    rec = {"k": "answer", "request": r.get("request_id"), "behavior": (r.get("response") or {}).get("behavior")}
    answers = ((r.get("response") or {}).get("updatedInput") or {}).get("answers")
    if isinstance(answers, dict) and answers:
        rec["answers"] = answers
    return rec


def save_models(ev, state):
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


def remote_change(msg):
    """(request id, on or off) for the chat's request to turn Remote Control on or off
    (control_request remote_control {enabled}), else None."""
    req = msg.get("request") or {}
    if msg.get("type") == "control_request" and req.get("subtype") == "remote_control":
        return msg.get("request_id"), bool(req.get("enabled"))
    return None


def remote_record(pending, ev):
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


def take_back(msg):
    """(request id, message uuid) for the chat's request to take back a queued message
    (cancel_async_message), else None."""
    req = msg.get("request") or {}
    if msg.get("type") == "control_request" and req.get("subtype") == "cancel_async_message" and req.get("message_uuid"):
        return msg.get("request_id"), req["message_uuid"]
    return None


def unqueued_record(pending, ev):
    """The view record for Claude Code's answer to a take-back in `pending` ({id: uuid}):
    whether it was in time (cancelled) or the message had already gone in."""
    r = ev.get("response") or {}
    if ev.get("type") != "control_response" or r.get("request_id") not in pending:
        return None
    return {"k": "unqueued", "uuid": pending[r["request_id"]], "ok": bool((r.get("response") or {}).get("cancelled"))}


def settings_change(msg):
    """(request id, "model" | "effort", value) for the chat's request to change the model
    (set_model) or the effort (apply_flag_settings with effortLevel), else None."""
    if msg.get("type") != "control_request":
        return None
    req = msg.get("request") or {}
    if req.get("subtype") == "set_model" and req.get("model"):
        return msg.get("request_id"), "model", req["model"]
    level = (req.get("settings") or {}).get("effortLevel") if req.get("subtype") == "apply_flag_settings" else None
    return (msg.get("request_id"), "effort", level) if level else None


def settings_record(pending, ev):
    """The view record once Claude Code accepted a change in `pending` ({id: (kind, value)}): the
    model it resolved, or the effort level. None for anything else, a refusal included."""
    r = ev.get("response") or {}
    if ev.get("type") != "control_response" or r.get("subtype") != "success" or r.get("request_id") not in pending:
        return None
    kind, value = pending[r["request_id"]]
    if kind == "model":
        return {"k": "model", "model": (r.get("response") or {}).get("model") or value}
    return {"k": "effort", "effort": value}


def usage_info(ev):
    """The usage windows from a rate_limit_event ({"five_hour": {used, resets, status}, ...}), for
    the chat's usage line; None for other events or without any window's share."""
    if ev.get("type") != "rate_limit_event":
        return None
    windows = (ev.get("rate_limit_info") or {}).get("unifiedWindows") or {}
    out = {name: {"used": w["utilization"], "resets": w.get("resetsAt"), "status": w.get("status")}
           for name, w in windows.items() if isinstance(w, dict) and isinstance(w.get("utilization"), (int, float))}
    return out or None


def view_generation(state):
    """The view's generation (view.json), or None before its first rebuild."""
    try:
        with open(os.path.join(state, "view.json"), encoding="utf-8") as f:
            return json.load(f).get("generation")
    except (OSError, ValueError, AttributeError):
        return None


def start_over(view, records):
    """Rebuilds the view from nothing but `records` (the bridge's start, say); the history follows."""
    view.reset()
    for rec in records:
        view.add(dict(rec))


def compact(ev, view):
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
        blocks = []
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
        if is_notice(content):
            return
        if isinstance(content, str):
            # A ! command the terminal app ran (an imported transcript): its input, then its output.
            m = SHELL_INPUT.match(content)
            if m:
                view.shell_n = getattr(view, "shell_n", 0) + 1
                view.add({"k": "shell", "id": f"imported-{view.shell_n}", "command": m.group(1)})
                return
            m = SHELL_OUTPUT.match(content)
            if m and getattr(view, "shell_n", 0):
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


def report(state, kind=None, msg=None):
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


def title(text):
    """The terminal's title: what Herdr's agent lists name the chat by."""
    clean = " ".join("".join(c for c in text if c.isprintable() and c not in "\x07\x1b").split())[:60]
    sys.stdout.write(f"\x1b]2;{clean or 'Chat'}\x07")
    sys.stdout.flush()
    write_status(title=clean or "Chat")


def say(text):
    sys.stdout.write(f"\r\x1b[2K{text}")
    sys.stdout.flush()


def view_records(state):
    out = []
    for name in sorted(n for n in os.listdir(state) if n.startswith("view-") and n.endswith(".jsonl")):
        with open(os.path.join(state, name), encoding="utf-8") as f:
            for line in f:
                try:
                    out.append(json.loads(line))
                except ValueError:
                    pass
    return out


def import_transcript(session, cwd, state, view):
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


def ps_info(pid):
    """(start time as `ps -o lstart` gives it in UTC, command name) of `pid`, or None."""
    try:
        r = subprocess.run(["ps", "-o", "lstart=,comm=", "-p", str(pid)], capture_output=True, text=True, timeout=5,
                           env={**os.environ, "TZ": "UTC", "LC_ALL": "C"})
    except (OSError, subprocess.TimeoutExpired):
        return None
    parts = r.stdout.split()
    return (" ".join(parts[:5]), " ".join(parts[5:])) if r.returncode == 0 and len(parts) > 5 else None


def claude_alive(pid, proc_start=None, ps=ps_info):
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


def own_claude(state, pid):
    """Whether `pid` is the Claude Code this chat's own bridge started (its bridge.json's
    claude_pid): then a second bridge on the chat must leave it be."""
    try:
        with open(os.path.join(state, "bridge.json"), encoding="utf-8") as f:
            return json.load(f).get("claude_pid") == pid
    except (OSError, ValueError, AttributeError):
        return False


def session_holders(session, sessions_dir, alive=claude_alive):
    """The live Claude Code processes registered on `session` in its registry
    (~/.claude/sessions/<pid>.json), as [{pid, entrypoint}] ("cli": the terminal app; "sdk-cli":
    headless, a chat; both register with kind "interactive"). Two processes on one session both write its
    transcript, and Claude Code doesn't stop that (ChmaraX/herdr-chat's finding)."""
    out = []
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


def stop_background(claude_bin, session, cwd, env):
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
    def run(*args):
        try:
            r = subprocess.run([claude_bin, *args], cwd=cwd, env=env, capture_output=True, text=True,
                               timeout=15, stdin=subprocess.DEVNULL)
        except (OSError, subprocess.TimeoutExpired) as e:
            return None, "", str(e)
        return r.returncode, r.stdout, "\n".join(s.strip() for s in (r.stdout, r.stderr) if s.strip())[-1000:]

    def failed(short, code, text):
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


# --- Dictation: bridge.py --dictate start|stop|cancel <dir> <id> ------------------------------------
# Hold Space in the composer: main.js runs `start` (ffmpeg records the microphone as raw 16 kHz mono
# PCM in the chat's folder), then `stop` on release (whisper.cpp transcribes it; the words go to
# stdout) or `cancel`. One-shot, like --sessions.
# ffmpeg is killed, not asked to finish: ffmpeg 8.0 (seen 2026-12-03 with a static build) ignored
# SIGINT/SIGTERM while recording and wrote nothing to disk until it ended. So it writes raw PCM,
# flushed per packet (on disk as it records, nothing to finalize), with a time limit in case stop
# never comes, and the bridge wraps the PCM in a WAV header itself for whisper.cpp. Each recording has its own id and files, so a late stop or
# cancel can't touch the next one. Every exit path deletes that recording's files: no voice audio
# stays on disk. See README "Dictation" and docs/protocol.md.

DICTATE_ACTIONS = ("start", "stop", "cancel")
DICTATE_ID = re.compile(r"[0-9]{1,16}")
DICTATE_MIN_SECONDS = 0.3   # shorter clips (a tap that just crossed the repeat delay) aren't transcribed
DICTATE_MAX_SECONDS = 300   # ffmpeg stops by itself after this: the microphone is never left on
DICTATE_RATE = 16000        # Hz, mono, 16-bit: what whisper.cpp wants
DICTATE_WHISPER_TIMEOUT = 60
WHISPER_MODEL_HINT = ("download a Whisper model into ~/.local/share/herdr-chat/whisper/ "
                      "(see the README, \"Dictation\"), or set HERDR_CHAT_WHISPER_MODEL")
# Non-speech in Whisper's output: [BLANK_AUDIO], (music), [Applause], ...
WHISPER_TAG = re.compile(r"\[[^\]\n]*\]|\([^)\n]*\)")
# What Whisper says over silence or noise, when that is all it says (its training subtitles' sign-offs).
WHISPER_SILENCE = {"thank you.", "thank you", "thanks for watching!", "thanks for watching.", "you", "bye.",
                   "thank you for watching.", "thank you for watching!", "subtitles by the amara.org community"}
MIC_FORMAT = re.compile(r"[a-z0-9_]+")
MIC_DEVICE = re.compile(r"[A-Za-z0-9_.:,@=/+-]{1,200}")


class DictationError(Exception):
    """A dictation step that can't go on; its message goes to stderr for the chat to show."""


class DictationFiles(TypedDict):
    pcm: str  # what ffmpeg records
    wav: str  # the same with a header, made for whisper.cpp at stop
    pid: str
    log: str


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
    """ffmpeg's `-f <format> -i <device>` for the microphone. HERDR_CHAT_MIC (`format:device`) picks
    another one; else avfoundation's default on macOS, PulseAudio's (PipeWire too) or ALSA's on Linux."""
    if override is not None:
        fmt, _, device = override.partition(":")
        if not (MIC_FORMAT.fullmatch(fmt) and fmt in devices and MIC_DEVICE.fullmatch(device) and not device.startswith("-")):
            raise DictationError(f"HERDR_CHAT_MIC should be <format>:<device> with a format ffmpeg lists as input "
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
    """Whisper's words on one line, without its non-speech tags; "" when it heard only silence."""
    words = " ".join(WHISPER_TAG.sub(" ", text).split())
    return "" if words.lower() in WHISPER_SILENCE else words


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
    if "login" not in _LOGIN_PATH:  # asked once per run: ffmpeg and whisper-cli are often both missing from it
        _LOGIN_PATH["login"] = merged_path(os.environ.get("PATH"), login_path())
    return shutil.which(name, path=_LOGIN_PATH["login"] or None)


def find_model(home: str) -> Optional[str]:
    """HERDR_CHAT_WHISPER_MODEL, else the first ggml-*.bin in ~/.local/share/herdr-chat/whisper/."""
    named = os.environ.get("HERDR_CHAT_WHISPER_MODEL")
    if named:
        return named if os.path.isfile(named) else None
    folder = os.path.join(home, ".local", "share", APP, "whisper")
    try:
        models = sorted(n for n in os.listdir(folder) if n.startswith("ggml-") and n.endswith(".bin"))
    except OSError:
        return None
    return os.path.join(folder, models[0]) if models else None


def process_command(pid: int) -> str:
    try:
        # -ww: without a terminal, BSD ps cuts the line at 80 columns, and the WAV path is last.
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


def dictate_start(folder: str, rid: str) -> int:
    ffmpeg, whisper = find_tool("ffmpeg"), find_tool("whisper-cli")
    if not ffmpeg:
        raise DictationError("ffmpeg not found: install it (macOS: brew install ffmpeg)")
    if not whisper:
        raise DictationError("whisper-cli not found: install whisper.cpp (macOS: brew install whisper-cpp)")
    if not find_model(os.path.expanduser("~")):
        raise DictationError(f"no Whisper model: {WHISPER_MODEL_HINT}")
    try:
        listing = subprocess.run([ffmpeg, "-hide_banner", "-devices"], capture_output=True, text=True, timeout=10,
                                 stdin=subprocess.DEVNULL).stdout
    except (OSError, subprocess.TimeoutExpired):
        listing = ""
    args = mic_input(sys.platform, ffmpeg_input_devices(listing), os.environ.get("HERDR_CHAT_MIC"))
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
        whisper, model = find_tool("whisper-cli"), find_model(os.path.expanduser("~"))
        if not whisper or not model:
            raise DictationError(f"whisper-cli or the model went missing: {WHISPER_MODEL_HINT}")
        try:
            r = subprocess.run([whisper, "-m", model, "-f", files["wav"], "-l", "auto", "-nt", "-np", "-sns"],
                               capture_output=True, text=True, errors="replace", timeout=DICTATE_WHISPER_TIMEOUT,
                               stdin=subprocess.DEVNULL)
        except subprocess.TimeoutExpired as e:
            raise DictationError(f"Whisper took longer than {DICTATE_WHISPER_TIMEOUT} s") from e
        if r.returncode != 0:
            raise DictationError(f"Whisper failed (exit {r.returncode}): {r.stderr.strip()[-500:]}")
        text = clean_transcript(r.stdout)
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


def main():
    # First, before any subcommand: the chat's files (recordings too) are its owner's alone (audit M2).
    os.umask(0o077)
    # bridge.py --dictate start|stop|cancel <dir> <id>: hold-Space dictation (see above).
    if len(sys.argv) >= 2 and sys.argv[1] == "--dictate":
        return dictate(sys.argv[2:], os.path.join(os.path.expanduser("~"), ".local", "state", APP))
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

    view = View(a.state)
    STATUS["path"] = os.path.join(a.state, "status.json")

    def note(obj):
        """A line of our own, in the raw log and the view (k "bridge")."""
        events.write(json.dumps({"type": "bridge", **obj}))
        view.add({"k": "bridge", **obj})

    # Claude Code and the commands it runs get the login shell's PATH (see login_path).
    env = claude_env(os.environ, login_path())
    claude_bin = find_claude(a.claude, env["PATH"], os.path.expanduser("~"))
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
    changes = {}  # the chat's model / effort requests waiting for Claude Code's answer
    # The turn: whether Claude Code reports session states (then idle, not result, ends a turn),
    # whether one runs, and when the last one ended (for the stop watchdog).
    turn = {"states": False, "running": False, "ended": None}
    takebacks = {}  # the chat's take-back requests waiting for Claude Code's answer: {id: uuid}
    remotes = {}    # the chat's Remote Control requests waiting for Claude Code's answer: {id: on}
    # Named after its first message, once there is one (an imported or resumed chat has it already).
    first = next((r.get("text") for r in view_records(a.state) if r.get("k") == "user" and r.get("text")), None)
    title(first or "Chat")
    named = {"done": bool(first)}
    report("idle")
    say(f"herdr-chat · {os.path.basename(a.cwd.rstrip('/')) or a.cwd} · ready")

    lock = threading.Lock()

    def to_claude(line):
        with lock:
            try:
                claude.stdin.write(line.rstrip("\n") + "\n")
                claude.stdin.flush()
            except (BrokenPipeError, ValueError):
                pass

    tasks = TaskOutput(a.state, to_claude)

    def read_out():
        for line in claude.stdout:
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
                    report("done")
                    say("herdr-chat · ready")
            elif t == "result":
                turn["ended"] = time.time()
                if not turn["states"]:  # an older Claude Code: the result ends the turn
                    turn["running"] = False
                    report("done")
                    say("herdr-chat · ready")

    def read_err():
        for line in claude.stderr:
            note({"event": "stderr", "text": line.rstrip("\n")})

    threading.Thread(target=read_out, daemon=True).start()
    threading.Thread(target=read_err, daemon=True).start()
    # The slash commands with descriptions (system/init has names only), for the chat's "/" menu.
    to_claude(json.dumps({"type": "control_request", "request_id": COMMANDS_REQUEST, "request": {"subtype": "initialize"}}))

    stopping = {"now": False}

    def stop(_sig, _frame):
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
            for line in text.splitlines():
                if not line.strip():
                    continue
                try:
                    msg = json.loads(line)
                except ValueError:
                    note({"event": "error", "message": "The chat sent a line that isn't JSON"})
                    continue
                if msg.get("type") == "herdr_shell" and isinstance(msg.get("command"), str) and msg.get("id"):
                    shells.start(str(msg["id"]), msg["command"])  # the chat's own: not for Claude Code
                    continue
                if msg.get("type") == "herdr_shell_stop":
                    shells.stop(str(msg.get("id")))
                    continue
                if msg.get("type") == "user":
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
                    def watch(sent):
                        time.sleep(INTERRUPT_GRACE)
                        if interrupt_overdue(sent, turn["ended"], time.time()) and claude.poll() is None:
                            note({"event": "error", "message": f"{agent} didn't stop within {INTERRUPT_GRACE:.0f} s, so it was ended. Resume to go on."})
                            claude.kill()
                    threading.Thread(target=watch, args=(time.time(),), daemon=True).start()
                elif take_back(msg):
                    rid, uid = take_back(msg)
                    takebacks[rid] = uid
                elif settings_change(msg):
                    rid, kind, value = settings_change(msg)
                    changes[rid] = (kind, value)
                elif remote_change(msg):
                    rid, enabled = remote_change(msg)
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
            claude.stdin.close()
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
