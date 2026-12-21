"""Tests for bridge.py (standard library only: python3 -m unittest discover tests)."""
import argparse
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
import unittest.mock
from typing import Any, Dict, List

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("bridge", os.path.join(HERE, "..", "mods", "herdr-chat", "bridge.py"))
BRIDGE = os.path.join(HERE, "..", "mods", "herdr-chat", "bridge.py")
if spec is None or spec.loader is None:
    raise ImportError("bridge.py not found")
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)

# Claude Code's echo of a typed slash command, as seen 2026-11-29 (2.1.332): headless, the tags come
# in this order; the terminal app's transcripts put <command-name> first and indent the rest.
HEADLESS = "<command-message>hello-marker</command-message>\n<command-name>/hello-marker</command-name>"
HEADLESS_ARGS = HEADLESS + "\n<command-args>some args here</command-args>"
TERMINAL = ("<command-name>/clear</command-name>\n            <command-message>clear</command-message>\n"
            "            <command-args></command-args>")


def records(state):
    """The view's records without their "at" time stamps (View.add adds one to each)."""
    return [{k: v for k, v in r.items() if k != "at"} for r in bridge.view_records(state)]


class CommandText(unittest.TestCase):
    def test_turns_the_headless_wrapper_into_the_typed_command(self):
        self.assertEqual(bridge.command_text(HEADLESS), "/hello-marker")

    def test_keeps_the_arguments_after_the_name(self):
        self.assertEqual(bridge.command_text(HEADLESS_ARGS), "/hello-marker some args here")

    def test_reads_the_terminal_apps_order_and_drops_empty_arguments(self):
        self.assertEqual(bridge.command_text(TERMINAL), "/clear")

    def test_leaves_ordinary_text_alone(self):
        self.assertIsNone(bridge.command_text("please explain <command-name> tags"))
        self.assertIsNone(bridge.command_text("/hello-marker typed but not wrapped"))

    def test_a_wrapper_without_a_name_is_not_a_command(self):
        self.assertIsNone(bridge.command_text("<command-message>x</command-message>"))


class Compact(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.view = bridge.View(self.dir.name)

    def tearDown(self):
        self.dir.cleanup()

    def test_an_echoed_slash_command_shows_as_typed(self):
        bridge.compact({"type": "user", "message": {"role": "user", "content": HEADLESS_ARGS}}, self.view)
        self.assertEqual(records(self.dir.name), [{"k": "user", "text": "/hello-marker some args here"}])

    def test_the_commands_answer_is_not_an_error_card(self):
        ev = {"type": "control_response", "response": {"subtype": "error", "request_id": bridge.COMMANDS_REQUEST,
                                                       "error": "unknown subtype"}}
        bridge.compact(ev, self.view)
        self.assertEqual(records(self.dir.name), [])

    def test_a_clear_is_recorded_as_a_reset(self):
        # Headless Claude Code doesn't echo a /clear: it says conversation_reset (2.1.332, 2026-11-30).
        ev = {"type": "conversation_reset", "new_conversation_id": "c2", "uuid": "c2", "trigger": "clear",
              "user_message_uuid": "u1", "session_id": "s1"}
        bridge.compact(ev, self.view)
        self.assertEqual(records(self.dir.name), [{"k": "reset", "trigger": "clear"}])

    def test_a_sub_agents_prompt_is_not_a_user_message(self):
        # Headless Claude Code sends a sub-agent's prompt as a user event with parent_tool_use_id set.
        sub = {"type": "user", "parent_tool_use_id": "toolu_1"}
        bridge.compact({**sub, "message": {"role": "user", "content": "Fetch https://example.com"}}, self.view)
        bridge.compact({**sub, "message": {"role": "user", "content": [{"type": "text", "text": "Fetch it"}]}}, self.view)
        bridge.compact({**sub, "message": {"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": "toolu_2", "content": "ok"}]}}, self.view)
        self.assertEqual(records(self.dir.name),
                         [{"k": "tool_result", "id": "toolu_2", "text": "ok", "error": False, "parent": "toolu_1"}])

    def test_other_refusals_still_show(self):
        ev = {"type": "control_response", "response": {"subtype": "error", "request_id": "mode-1", "error": "no"}}
        bridge.compact(ev, self.view)
        self.assertEqual(records(self.dir.name), [{"k": "bridge", "event": "error", "message": "no"}])


class SaveCommands(unittest.TestCase):
    def test_writes_name_description_and_hint_for_each_command(self):
        with tempfile.TemporaryDirectory() as d:
            ev = {"type": "control_response", "response": {"subtype": "success", "request_id": bridge.COMMANDS_REQUEST,
                  "response": {"commands": [
                      {"name": "hello-marker", "description": "Test skill. (project)", "argumentHint": ""},
                      {"name": "compact", "description": "Free up context", "argumentHint": "<instructions>",
                       "builtin": True, "aliases": []},
                      {"description": "no name: skipped"}]}}}
            self.assertTrue(bridge.save_commands(ev, d))
            with open(os.path.join(d, "commands.json"), encoding="utf-8") as f:
                saved = json.load(f)
            self.assertEqual(saved, [
                {"name": "hello-marker", "description": "Test skill. (project)", "hint": ""},
                {"name": "compact", "description": "Free up context", "hint": "<instructions>"}])

    def test_keeps_a_commands_aliases(self):
        # /cost and /stats are /usage (Claude Code 2.1.334): the "/" menu finds it by them too.
        with tempfile.TemporaryDirectory() as d:
            ev = {"type": "control_response", "response": {"subtype": "success", "request_id": bridge.COMMANDS_REQUEST,
                  "response": {"commands": [{"name": "usage", "description": "Usage", "aliases": ["cost", "stats"]},
                                            {"name": "x", "aliases": "not a list"}]}}}
            bridge.save_commands(ev, d)
            with open(os.path.join(d, "commands.json"), encoding="utf-8") as f:
                saved = json.load(f)
            self.assertEqual(saved[0]["aliases"], ["cost", "stats"])
            self.assertNotIn("aliases", saved[1])

    def test_ignores_other_answers(self):
        with tempfile.TemporaryDirectory() as d:
            ev = {"type": "control_response", "response": {"subtype": "success", "request_id": "mode-1", "response": {}}}
            self.assertFalse(bridge.save_commands(ev, d))
            self.assertFalse(os.path.exists(os.path.join(d, "commands.json")))


class ImportTranscript(unittest.TestCase):
    def test_keeps_slash_commands_and_skips_their_output(self):
        with tempfile.TemporaryDirectory() as home, tempfile.TemporaryDirectory() as state:
            cwd = "/work/demo"
            key = "-work-demo"
            os.makedirs(os.path.join(home, ".claude", "projects", key))
            lines = [
                {"type": "user", "message": {"role": "user", "content": TERMINAL}},
                {"type": "user", "message": {"role": "user", "content": "<local-command-stdout>cleared</local-command-stdout>"}},
                {"type": "user", "message": {"role": "user", "content": "Caveat: the messages below were generated…"}},
                {"type": "user", "isMeta": True, "message": {"role": "user", "content": "the skill's body"}},
                {"type": "user", "message": {"role": "user", "content": "hello"}},
            ]
            with open(os.path.join(home, ".claude", "projects", key, "s1.jsonl"), "w", encoding="utf-8") as f:
                f.writelines(json.dumps(x) + "\n" for x in lines)
            old = os.environ["HOME"]
            os.environ["HOME"] = home
            try:
                view = bridge.View(state)
                taken = bridge.import_transcript("s1", cwd, state, view)
            finally:
                os.environ["HOME"] = old
            self.assertEqual([r["text"] for r in records(state)], ["/clear", "hello"])
            self.assertEqual(taken, 2)




class Questions(unittest.TestCase):
    """AskUserQuestion, as headless Claude Code sends it (2.1.332, checked 2026-11-29): a
    can_use_tool request answered with allow + updatedInput.answers {question: answer}."""

    REQUEST: Dict[str, Any] = {"type": "control_request", "request_id": "r1", "request": {
        "subtype": "can_use_tool", "tool_name": "AskUserQuestion", "display_name": "AskUserQuestion",
        "requires_user_interaction": True, "tool_use_id": "tu1",
        "input": {"questions": [{"question": "Which colour?", "header": "Colour", "multiSelect": False,
                                 "options": [{"label": "Red", "description": "r"}, {"label": "Blue", "description": "b"}]}]}}}

    def test_a_question_is_reported_as_blocked_on_a_question(self):
        self.assertEqual(bridge.blocked_status(self.REQUEST["request"]), ("question", "Which colour?"))

    def test_a_tool_permission_is_reported_as_blocked_on_a_permission(self):
        self.assertEqual(bridge.blocked_status({"tool_name": "Bash", "display_name": "Bash"}), ("permission", "Allow Bash?"))

    def test_the_answer_record_keeps_the_answers(self):
        msg = {"type": "control_response", "response": {"subtype": "success", "request_id": "r1", "response": {
            "behavior": "allow", "updatedInput": {**self.REQUEST["request"]["input"], "answers": {"Which colour?": "Blue"}}}}}
        self.assertEqual(bridge.answer_record(msg), {"k": "answer", "request": "r1", "behavior": "allow",
                                                     "answers": {"Which colour?": "Blue"}})

    def test_a_plain_permission_answer_has_no_answers(self):
        msg = {"type": "control_response", "response": {"subtype": "success", "request_id": "r2",
                                                        "response": {"behavior": "deny", "message": "no"}}}
        self.assertEqual(bridge.answer_record(msg), {"k": "answer", "request": "r2", "behavior": "deny"})


class ModelAndEffort(unittest.TestCase):
    """Model and effort, as headless Claude Code 2.1.332 takes them (checked 2026-11-29):
    set_model answers with the resolved model; apply_flag_settings {effortLevel} answers success
    only (its effect measured: max used ~4x the output tokens of low)."""

    def test_writes_each_model_with_its_effort_levels(self):
        with tempfile.TemporaryDirectory() as d:
            ev = {"type": "control_response", "response": {"subtype": "success", "request_id": bridge.COMMANDS_REQUEST,
                  "response": {"commands": [], "models": [
                      {"value": "opus", "resolvedModel": "claude-opus-5-5", "displayName": "Opus 5.5",
                       "description": "For complex work", "supportsEffort": True,
                       "supportedEffortLevels": ["low", "medium", "high", "xhigh", "max"]},
                      # A model without effort has neither field (Haiku 4.5 in 2.1.332).
                      {"value": "haiku", "resolvedModel": "claude-haiku-5-5", "displayName": "Haiku 5.5",
                       "description": "Fastest"},
                      {"displayName": "no value: skipped"}]}}}
            self.assertTrue(bridge.save_models(ev, d))
            with open(os.path.join(d, "models.json"), encoding="utf-8") as f:
                self.assertEqual(json.load(f), [
                    {"value": "opus", "resolved": "claude-opus-5-5", "label": "Opus 5.5", "description": "For complex work",
                     "efforts": ["low", "medium", "high", "xhigh", "max"]},
                    {"value": "haiku", "resolved": "claude-haiku-5-5", "label": "Haiku 5.5", "description": "Fastest",
                     "efforts": []}])

    def test_recognises_the_chats_model_and_effort_requests(self):
        self.assertEqual(bridge.settings_change({"type": "control_request", "request_id": "m1",
                                                 "request": {"subtype": "set_model", "model": "sonnet"}}), ("m1", "model", "sonnet"))
        self.assertEqual(bridge.settings_change({"type": "control_request", "request_id": "e1",
                                                 "request": {"subtype": "apply_flag_settings", "settings": {"effortLevel": "low"}}}),
                         ("e1", "effort", "low"))
        self.assertIsNone(bridge.settings_change({"type": "control_request", "request_id": "x",
                                                  "request": {"subtype": "interrupt"}}))
        self.assertIsNone(bridge.settings_change({"type": "control_request", "request_id": "x",
                                                  "request": {"subtype": "apply_flag_settings", "settings": {"other": 1}}}))

    def test_a_model_change_records_the_resolved_model(self):
        ev = {"type": "control_response", "response": {"subtype": "success", "request_id": "m1",
                                                       "response": {"model": "claude-sonnet-5-5"}}}
        self.assertEqual(bridge.settings_record({"m1": ("model", "sonnet")}, ev), {"k": "model", "model": "claude-sonnet-5-5"})

    def test_an_effort_change_records_the_level(self):
        ev = {"type": "control_response", "response": {"subtype": "success", "request_id": "e1"}}
        self.assertEqual(bridge.settings_record({"e1": ("effort", "low")}, ev), {"k": "effort", "effort": "low"})

    def test_a_refused_change_records_nothing(self):
        ev = {"type": "control_response", "response": {"subtype": "error", "request_id": "m1", "error": "no"}}
        self.assertIsNone(bridge.settings_record({"m1": ("model", "nonsense")}, ev))
        ev = {"type": "control_response", "response": {"subtype": "success", "request_id": "other"}}
        self.assertIsNone(bridge.settings_record({"m1": ("model", "sonnet")}, ev))


class StatusFile(unittest.TestCase):
    """status.json carries what a waiting chat waits for, for layouts' agent lists."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.old_path, self.old_out = bridge.STATUS["path"], sys.stdout
        bridge.STATUS["path"] = os.path.join(self.dir.name, "status.json")
        sys.stdout = io.StringIO()  # report() also prints Herdr's escape sequence

    def tearDown(self):
        sys.stdout = self.old_out
        bridge.STATUS["path"] = self.old_path
        self.dir.cleanup()

    def status(self):
        with open(bridge.STATUS["path"], encoding="utf-8") as f:
            return json.load(f)

    def test_a_waiting_chat_says_what_it_waits_for(self):
        bridge.report("blocked", "question", "Which colour?")
        self.assertEqual((self.status()["state"], self.status()["kind"], self.status()["msg"]), ("blocked", "question", "Which colour?"))

    def test_the_line_goes_once_the_chat_moves_on(self):
        bridge.report("blocked", "permission", "Allow Bash?")
        bridge.report("working")
        self.assertEqual((self.status()["state"], self.status()["msg"]), ("working", None))


class Usage(unittest.TestCase):
    """rate_limit_event, as Claude Code 2.1.332 sends it: unifiedWindows with five_hour and seven_day,
    each with utilization (0-1), resetsAt (seconds) and status."""

    EV = {"type": "rate_limit_event", "rate_limit_info": {"status": "allowed_warning", "rateLimitType": "five_hour",
          "unifiedWindows": {"five_hour": {"utilization": 0.98, "resetsAt": 1796004600, "status": "allowed_warning", "surpassedThreshold": 0.9},
                             "seven_day": {"utilization": 0.81, "resetsAt": 1796155200, "status": "allowed"}}}}

    def test_each_window_gives_its_share_reset_and_status(self):
        self.assertEqual(bridge.usage_info(self.EV), {
            "five_hour": {"used": 0.98, "resets": 1796004600, "status": "allowed_warning"},
            "seven_day": {"used": 0.81, "resets": 1796155200, "status": "allowed"}})

    def test_other_events_and_windows_without_a_share_give_nothing(self):
        self.assertIsNone(bridge.usage_info({"type": "result"}))
        self.assertIsNone(bridge.usage_info({"type": "rate_limit_event", "rate_limit_info": {"status": "allowed"}}))
        ev = {"type": "rate_limit_event", "rate_limit_info": {"unifiedWindows": {"five_hour": {"status": "allowed"}}}}
        self.assertIsNone(bridge.usage_info(ev))

    def test_the_view_gets_a_usage_file_not_a_record(self):
        with tempfile.TemporaryDirectory() as d:
            view = bridge.View(d)
            bridge.compact(self.EV, view)
            with open(os.path.join(d, "usage.json"), encoding="utf-8") as f:
                self.assertEqual(json.load(f)["five_hour"]["used"], 0.98)
            self.assertEqual(bridge.view_records(d), [])


class FindingClaude(unittest.TestCase):
    """Herdr started from macOS's Dock passes on a minimal PATH (/usr/bin:/bin:/usr/sbin:/sbin):
    the bridge takes the login shell's PATH and finds claude there or in its usual places."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.home = self.dir.name

    def tearDown(self):
        self.dir.cleanup()

    def make(self, rel):
        path = os.path.join(self.home, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            f.write("#!/bin/sh\n")
        os.chmod(path, 0o755)
        return path

    def test_the_login_shells_path_comes_first_and_the_old_one_stays(self):
        self.assertEqual(bridge.merged_path("/usr/bin:/bin", "/opt/homebrew/bin:/usr/bin:/home/x/.local/bin"),
                         "/opt/homebrew/bin:/usr/bin:/home/x/.local/bin:/bin")

    def test_no_login_path_keeps_the_old_one(self):
        self.assertEqual(bridge.merged_path("/usr/bin:/bin", None), "/usr/bin:/bin")

    def test_claude_on_the_path_wins(self):
        on_path = self.make("tools/claude")
        self.make(".local/bin/claude")
        self.assertEqual(bridge.find_claude("claude", os.path.dirname(on_path), self.home), on_path)

    def test_claude_in_its_install_place_when_not_on_the_path(self):
        local = self.make(".local/bin/claude")
        self.assertEqual(bridge.find_claude("claude", "/usr/bin:/bin", self.home), local)
        self.dir2 = self.make(".claude/local/claude")
        os.unlink(local)
        self.assertEqual(bridge.find_claude("claude", "/usr/bin:/bin", self.home), self.dir2)

    def test_an_explicit_path_is_kept_and_a_missing_claude_stays_a_name(self):
        self.assertEqual(bridge.find_claude("/opt/x/claude", "/usr/bin", self.home), "/opt/x/claude")
        self.assertEqual(bridge.find_claude("claude", "/nonexistent", self.home), "claude")


class StoppingTheBackgroundCopy(unittest.TestCase):
    """Before resuming, the bridge runs `claude stop <session>`. On 2026-11-30 (macOS, 2.1.332) that
    failed without a trace and the resume then hit "That session is running in the background":
    whatever `claude stop` answers has to end up in the chat's log."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.dir.cleanup()

    def fake_claude(self, body):
        path = os.path.join(self.dir.name, "claude")
        with open(path, "w") as f:
            f.write("#!/bin/sh\n" + body + "\n")
        os.chmod(path, 0o755)
        return path

    # `claude agents --json` as seen 2026-11-30 (2.1.332), trimmed: a background session carries its
    # short `id`; interactive ones have none.
    AGENTS = json.dumps([
        {"pid": 9955, "cwd": "/x", "kind": "interactive", "sessionId": "16859bec-c9bd", "status": "busy"},
        {"pid": 3473, "id": "29a87de9", "cwd": "/x", "kind": "background", "sessionId": "29a87de9-d674",
         "status": "idle", "state": "blocked"},
    ])

    def fake_agents(self, stop):
        """A claude that answers `agents --json` with AGENTS and runs `stop` as given."""
        listing = os.path.join(self.dir.name, "agents.json")
        with open(listing, "w") as f:
            f.write(self.AGENTS)
        return self.fake_claude(f'[ "$1" = agents ] && cat "{listing}" && exit 0\n'
                                f'[ "$1" = stop ] || exit 9\n{stop}')

    def test_stops_the_background_copy_by_its_listed_id(self):
        # The real `claude stop` refuses the full session id: "No session matching '29a87de9-d674-…'".
        claude = self.fake_agents('[ "$2" = 29a87de9 ] || { echo "No session matching \'$2\'" >&2; exit 1; }\n'
                                  'echo "stopped $2"')
        self.assertEqual(bridge.stop_background(claude, "29a87de9-d674", self.dir.name, dict(os.environ)),
                         {"event": "stopped-background", "session": "29a87de9-d674", "id": "29a87de9",
                          "code": 0, "text": "stopped 29a87de9"})

    def test_a_session_not_in_the_background_is_left_alone(self):
        claude = self.fake_agents('echo "should not run" >&2; exit 1')
        self.assertIsNone(bridge.stop_background(claude, "16859bec-c9bd", self.dir.name, dict(os.environ)))
        self.assertIsNone(bridge.stop_background(claude, "other", self.dir.name, dict(os.environ)))

    def test_a_failed_stop_is_reported_with_its_code_and_message(self):
        claude = self.fake_agents('echo "couldn\'t confirm 29a87de9 was stopped" >&2; exit 1')
        self.assertEqual(bridge.stop_background(claude, "29a87de9-d674", self.dir.name, dict(os.environ)),
                         {"event": "stop-background-failed", "session": "29a87de9-d674", "id": "29a87de9",
                          "code": 1, "text": "couldn't confirm 29a87de9 was stopped"})

    def test_a_listing_that_fails_is_reported(self):
        claude = self.fake_claude('echo "agents: boom" >&2; exit 2')
        self.assertEqual(bridge.stop_background(claude, "s1", self.dir.name, dict(os.environ)),
                         {"event": "stop-background-failed", "session": "s1", "id": None, "code": 2,
                          "text": "agents: boom"})

    def test_a_claude_that_cannot_run_is_reported(self):
        got = bridge.stop_background(os.path.join(self.dir.name, "missing"), "s1", self.dir.name, dict(os.environ))
        self.assertEqual((got["event"], got["code"]), ("stop-background-failed", None))
        self.assertTrue(got["text"])


class Launch(unittest.TestCase):
    """How Claude Code is started (flags and environment found by ChmaraX/herdr-chat, checked
    against Claude Code 2.1.332 on 2026-11-30)."""

    def args(self, **kw):
        base = {"resume": False, "session": "s1", "model": None, "effort": None, "mode": None}
        base.update(kw)
        return bridge.claude_args(argparse.Namespace(**base), "/bin/claude")

    def test_thinking_comes_as_summaries(self):
        a = self.args()
        self.assertIn("--thinking-display", a)
        self.assertEqual(a[a.index("--thinking-display") + 1], "summarized")

    def test_a_new_session_and_a_resumed_one(self):
        self.assertEqual(self.args()[self.args().index("--session-id") + 1], "s1")
        r = self.args(resume=True)
        self.assertEqual(r[r.index("--resume") + 1], "s1")
        self.assertNotIn("--session-id", r)

    # /fork (checked 2026-12-02, Claude Code 2.1.333): --resume <old> --fork-session --session-id
    # <new> continues a copy under our id; the copy's transcript appears only with its first message.
    def test_a_fork_starts_as_a_copy_of_its_conversation(self):
        with tempfile.TemporaryDirectory() as home:
            os.environ["HOME"], old_home = home, os.environ["HOME"]
            try:
                a = self.args(session="new", fork_from="old", cwd="/w")
                self.assertEqual(a[a.index("--resume") + 1], "old")
                self.assertIn("--fork-session", a)
                self.assertEqual(a[a.index("--session-id") + 1], "new")
                # Restarted before its first message: still no copy, so a copy again.
                r = self.args(session="new", fork_from="old", cwd="/w", resume=True)
                self.assertEqual(r[r.index("--resume") + 1], "old")
                self.assertIn("--fork-session", r)
                # Once the copy has a transcript, it is an ordinary resume of the copy.
                path = bridge.transcript_path("new", "/w")
                os.makedirs(os.path.dirname(path))
                open(path, "w").close()
                r = self.args(session="new", fork_from="old", cwd="/w", resume=True)
                self.assertEqual(r[r.index("--resume") + 1], "new")
                self.assertNotIn("--fork-session", r)
                self.assertEqual(bridge.fork_pending(argparse.Namespace(session="new", fork_from="old", cwd="/w")), None)
            finally:
                os.environ["HOME"] = old_home

    def test_a_fork_shows_the_history_it_copies(self):
        with tempfile.TemporaryDirectory() as home:
            os.environ["HOME"], old_home = home, os.environ["HOME"]
            try:
                self.assertEqual(bridge.fork_pending(argparse.Namespace(session="new", fork_from="old", cwd="/w")), "old")
                self.assertEqual(bridge.fork_pending(argparse.Namespace(session="new", fork_from=None, cwd="/w")), None)
                self.assertEqual(bridge.transcript_path("s1", "/home/a.b/x"),
                                 os.path.join(home, ".claude", "projects", "-home-a-b-x", "s1.jsonl"))
            finally:
                os.environ["HOME"] = old_home

    def test_model_effort_and_mode_pass_through(self):
        a = self.args(model="sonnet", effort="low", mode="plan")
        for flag, value in (("--model", "sonnet"), ("--effort", "low"), ("--permission-mode", "plan")):
            self.assertEqual(a[a.index(flag) + 1], value)
        self.assertNotIn("--permission-mode", self.args(mode="default"))

    def test_the_environment_asks_for_turn_states_and_drops_node_options(self):
        env = bridge.claude_env({"PATH": "/usr/bin", "NODE_OPTIONS": "--max-old-space-size=1"}, "/x/bin")
        self.assertEqual(env["CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS"], "1")
        self.assertNotIn("NODE_OPTIONS", env)
        self.assertEqual(env["PATH"], "/x/bin:/usr/bin")


    # A chat's Claude Code signs in with the API key the person's shell profile sets, as their
    # terminal app does: Herdr started from the Dock doesn't see it ("Not logged in", 2026-12-04).
    def test_the_login_shells_api_key_reaches_claude_code(self):
        env = bridge.claude_env({"PATH": "/usr/bin"}, "/x/bin", "sk-test")
        self.assertEqual(env["ANTHROPIC_API_KEY"], "sk-test")

    def test_a_key_herdr_already_has_stays(self):
        env = bridge.claude_env({"PATH": "/usr/bin", "ANTHROPIC_API_KEY": "sk-herdr"}, "/x/bin", "sk-shell")
        self.assertEqual(env["ANTHROPIC_API_KEY"], "sk-herdr")

    def test_no_key_in_the_profile_leaves_the_stored_login(self):
        for key in (None, ""):
            self.assertNotIn("ANTHROPIC_API_KEY", bridge.claude_env({"PATH": "/usr/bin"}, "/x/bin", key))

    def test_the_login_shells_output_after_a_greeting(self):
        out = "Welcome!\n" + bridge.LOGIN_MARK + "/opt/homebrew/bin:/usr/bin\0sk-test\0"
        self.assertEqual(bridge.parse_login_env(out), ("/opt/homebrew/bin:/usr/bin", "sk-test"))
        self.assertEqual(bridge.parse_login_env(bridge.LOGIN_MARK + "/usr/bin\0\0"), ("/usr/bin", None))
        self.assertEqual(bridge.parse_login_env("no mark here"), (None, None))

    def test_the_login_shell_is_asked_for_both_at_once(self):
        home = tempfile.mkdtemp()
        self.addCleanup(lambda: subprocess.run(["rm", "-rf", home]))
        sh = os.path.join(home, "fake-shell")
        with open(sh, "w") as f:
            # A greeting, then as a login shell (-lc) would run the command with the profile's variables.
            f.write("#!/bin/sh\necho hello\nshift\nPATH=/from/profile ANTHROPIC_API_KEY=sk-profile exec /bin/sh -c \"$@\"\n")
        os.chmod(sh, 0o755)
        with unittest.mock.patch.dict(os.environ, {"SHELL": sh}):
            os.environ.pop("ANTHROPIC_API_KEY", None)  # the one running the tests may have one
            self.assertEqual(bridge.login_env(), ("/from/profile", "sk-profile"))
            self.assertEqual(bridge.login_path(), "/from/profile")

    def test_a_key_only_an_interactive_shell_sets_is_found_too(self):
        # zsh reads ~/.zshrc, where people usually export the key, only when interactive (-i).
        home = tempfile.mkdtemp()
        self.addCleanup(lambda: subprocess.run(["rm", "-rf", home]))
        sh = os.path.join(home, "fake-shell")
        with open(sh, "w") as f:
            f.write('#!/bin/sh\nif [ "$1" = -ilc ]; then export ANTHROPIC_API_KEY=sk-rc; fi\n'
                    'shift\nPATH=/from/profile exec /bin/sh -c "$@"\n')
        os.chmod(sh, 0o755)
        with unittest.mock.patch.dict(os.environ, {"SHELL": sh}):
            os.environ.pop("ANTHROPIC_API_KEY", None)  # the one running the tests may have one
            self.assertEqual(bridge.login_env(), ("/from/profile", "sk-rc"))

class SubscriptionBeforeKey(unittest.TestCase):
    """A chat's Claude Code signs in as the terminal app does: with the subscription unless the
    person said yes to the API key. Headless Claude Code takes ANTHROPIC_API_KEY without asking,
    so chats billed a key the person had refused in the terminal and lost the 5h / 7d usage line
    (no rate_limit_event with a key, 2026-12-04)."""

    KEY = "sk-ant-api03-" + "x" * 60 + "LAST20CHARSOFTHEKEY!"

    def config(self, approved=(), rejected=()):
        d = tempfile.mkdtemp()
        self.addCleanup(lambda: subprocess.run(["rm", "-rf", d]))
        path = os.path.join(d, ".claude.json")
        with open(path, "w") as f:
            json.dump({"customApiKeyResponses": {"approved": list(approved), "rejected": list(rejected)}}, f)
        return path

    def test_the_terminals_answer_is_read_by_the_keys_last_20_characters(self):
        self.assertEqual(bridge.key_choice(self.KEY, self.config(rejected=[self.KEY[-20:]])), "rejected")
        self.assertEqual(bridge.key_choice(self.KEY, self.config(approved=[self.KEY[-20:]])), "approved")
        self.assertIsNone(bridge.key_choice(self.KEY, self.config(rejected=["another-key-20-chars"])))
        self.assertIsNone(bridge.key_choice(self.KEY, "/nonexistent/.claude.json"))
        self.assertIsNone(bridge.key_choice(None, self.config(rejected=[self.KEY[-20:]])))

    def test_a_rejected_key_is_never_used(self):
        asked: List[int] = []

        def subscribed() -> bool:
            asked.append(1)
            return False
        env = bridge.with_api_key({"ANTHROPIC_API_KEY": self.KEY, "PATH": "/x"}, "rejected", subscribed)
        self.assertNotIn("ANTHROPIC_API_KEY", env)
        self.assertEqual(env["PATH"], "/x")
        self.assertEqual(asked, [])  # no need to ask about the subscription

    def test_an_approved_key_is_used(self):
        env = bridge.with_api_key({"ANTHROPIC_API_KEY": self.KEY}, "approved", lambda: True)
        self.assertEqual(env["ANTHROPIC_API_KEY"], self.KEY)

    def test_without_an_answer_the_subscription_comes_first(self):
        self.assertNotIn("ANTHROPIC_API_KEY", bridge.with_api_key({"ANTHROPIC_API_KEY": self.KEY}, None, lambda: True))
        # No working subscription login (it lapsed): the key, as before.
        self.assertEqual(bridge.with_api_key({"ANTHROPIC_API_KEY": self.KEY}, None, lambda: False)["ANTHROPIC_API_KEY"], self.KEY)

    def test_no_key_is_left_alone(self):
        self.assertEqual(bridge.with_api_key({"PATH": "/x"}, None, lambda: True), {"PATH": "/x"})

    def fake_claude(self, out, code=0):
        d = tempfile.mkdtemp()
        self.addCleanup(lambda: subprocess.run(["rm", "-rf", d]))
        exe = os.path.join(d, "claude")
        with open(exe, "w") as f:
            # Records whether it got a key, then answers as `claude auth status` does.
            f.write(f'#!/bin/sh\n[ "$1 $2" = "auth status" ] || exit 9\necho "${{ANTHROPIC_API_KEY-none}}" > "{d}/key"\n'
                    f"cat <<'J'\n{out}\nJ\nexit {code}\n")
        os.chmod(exe, 0o755)
        return exe, os.path.join(d, "key")

    def test_a_subscription_login_is_asked_of_claude_without_the_key(self):
        exe, seen = self.fake_claude('{"loggedIn": true, "authMethod": "claude.ai"}')
        self.assertTrue(bridge.subscription_login(exe, {"ANTHROPIC_API_KEY": self.KEY, "PATH": "/usr/bin:/bin"}))
        with open(seen) as f:
            self.assertEqual(f.read().strip(), "none")

    def test_no_subscription_login_when_claude_says_so_or_cant_say(self):
        for out, code in (('{"loggedIn": false}', 1), ('{"loggedIn": true, "authMethod": "api_key"}', 0), ("not json", 0)):
            exe, _ = self.fake_claude(out, code)
            self.assertFalse(bridge.subscription_login(exe, {"PATH": "/usr/bin:/bin"}), out)
        self.assertFalse(bridge.subscription_login("/nonexistent/claude", {"PATH": "/usr/bin:/bin"}))


class AntigravityLaunch(unittest.TestCase):
    """A Gemini chat: the bridge runs acp_shim.py (the Antigravity translator) in Claude Code's place."""

    def args(self, **kw):
        base = {"resume": False, "session": "s1", "model": None, "effort": None, "mode": None,
                "state": "/st", "cwd": "/w", "backend": "antigravity", "conversation": None, "import_": False}
        base.update(kw)
        return bridge.backend_args(argparse.Namespace(**base), "/bin/claude")

    def test_runs_the_translator_next_to_the_bridge_with_this_python(self):
        a = self.args()
        self.assertEqual(a[0], sys.executable)
        self.assertEqual(os.path.basename(a[1]), "acp_shim.py")
        self.assertTrue(os.path.isfile(a[1]))
        for flag, value in (("--state", "/st"), ("--session", "s1"), ("--cwd", "/w")):
            self.assertEqual(a[a.index(flag) + 1], value)
        self.assertNotIn("--resume", a)

    def test_resume_model_effort_and_mode_pass_through(self):
        a = self.args(resume=True, model="gemini-4-neon", effort="high", mode="plan")
        self.assertIn("--resume", a)
        for flag, value in (("--model", "gemini-4-neon"), ("--effort", "high"), ("--mode", "plan")):
            self.assertEqual(a[a.index(flag) + 1], value)

    def test_a_terminal_conversation_and_its_history_go_to_the_translator(self):
        a = self.args(resume=True, conversation="21df59a7", import_=True)
        self.assertEqual(a[a.index("--conversation") + 1], "21df59a7")
        self.assertIn("--import", a)
        self.assertNotIn("--conversation", self.args())

    def test_claude_is_still_the_default(self):
        a = bridge.backend_args(argparse.Namespace(resume=False, session="s1", model=None, effort=None, mode=None,
                                                   state="/st", cwd="/w", backend="claude"), "/bin/claude")
        self.assertEqual(a[0], "/bin/claude")

    def test_names_say_which_agent_runs(self):
        self.assertEqual(bridge.AGENT_NAMES["antigravity"], "Antigravity")
        self.assertEqual(bridge.AGENT_NAMES["claude"], "Claude Code")

    def test_the_init_record_says_which_backend_runs(self):
        with tempfile.TemporaryDirectory() as d:
            view = bridge.View(d)
            bridge.compact({"type": "system", "subtype": "init", "session_id": "s1", "backend": "antigravity"}, view)
            bridge.compact({"type": "system", "subtype": "init", "session_id": "s1"}, view)
            self.assertEqual([r["backend"] for r in records(d)], ["antigravity", "claude"])


class QuietTurns(unittest.TestCase):
    """A message marked herdr_quiet (txtbench's nudges) ends its turn without Herdr's "finished"."""

    def test_the_quiet_mark_is_taken_off_before_claude_code_sees_it(self) -> None:
        turn: dict = {"quiet": None}
        msg = {"type": "user", "message": {"role": "user", "content": "x"}, "herdr_quiet": True}
        self.assertEqual(bridge.take_quiet(msg, turn), {"type": "user", "message": {"role": "user", "content": "x"}})
        self.assertIs(turn["quiet"], True)

    def test_a_message_of_the_persons_makes_the_turn_loud_either_way_round(self) -> None:
        quiet = {"type": "user", "message": {"content": "x"}, "herdr_quiet": True}
        loud = {"type": "user", "message": {"content": "y"}}
        for first, second in ((quiet, loud), (loud, quiet)):
            turn: dict = {"quiet": None}
            bridge.take_quiet(dict(first), turn)
            bridge.take_quiet(dict(second), turn)
            self.assertIs(turn["quiet"], False)

    def test_a_quiet_turn_ends_idle_without_a_summary_and_the_next_starts_fresh(self) -> None:
        out = io.StringIO()
        with tempfile.TemporaryDirectory() as d, unittest.mock.patch.object(sys, "stdout", out):
            path = os.path.join(d, "status.json")
            with unittest.mock.patch.dict(bridge.STATUS, {"path": path}):
                turn = {"quiet": True, "reply": "Done: I suggested a shorter title."}
                bridge.finish_turn(turn)
                with open(path, encoding="utf-8") as f:
                    status = json.load(f)
                self.assertEqual((status["state"], status["msg"]), ("idle", None))
                self.assertIn("state=idle", out.getvalue())
                self.assertNotIn("state=done", out.getvalue())
                self.assertIsNone(turn["quiet"])
                bridge.finish_turn({"quiet": None, "reply": "Merged."})  # an ordinary turn
                with open(path, encoding="utf-8") as f:
                    self.assertEqual(json.load(f)["state"], "done")


class TurnState(unittest.TestCase):
    def test_session_state_changes_become_records(self):
        with tempfile.TemporaryDirectory() as d:
            view = bridge.View(d)
            bridge.compact({"type": "system", "subtype": "session_state_changed", "state": "running"}, view)
            bridge.compact({"type": "system", "subtype": "session_state_changed", "state": "idle"}, view)
            self.assertEqual([(r["k"], r["state"]) for r in bridge.view_records(d)], [("state", "running"), ("state", "idle")])

    def test_an_interrupt_is_overdue_after_eight_seconds_without_an_end(self):
        self.assertFalse(bridge.interrupt_overdue(sent=100.0, ended=None, now=107.9))
        self.assertTrue(bridge.interrupt_overdue(sent=100.0, ended=None, now=108.0))
        self.assertTrue(bridge.interrupt_overdue(sent=100.0, ended=99.0, now=109.0))   # an end before the stop doesn't count
        self.assertFalse(bridge.interrupt_overdue(sent=100.0, ended=103.0, now=120.0))


class Requests(unittest.TestCase):
    def test_a_permission_keeps_the_no_rule_flag(self):
        with tempfile.TemporaryDirectory() as d:
            view = bridge.View(d)
            bridge.compact({"type": "control_request", "request_id": "r1", "request": {
                "subtype": "can_use_tool", "tool_name": "Bash", "input": {"command": "rm -rf x"},
                "permission_suggestions": [], "suppress_always_allow_rule": True}}, view)
            self.assertIs(bridge.view_records(d)[0]["suppress"], True)

    def test_a_withdrawn_request_closes_its_card(self):
        with tempfile.TemporaryDirectory() as d:
            view = bridge.View(d)
            bridge.compact({"type": "control_cancel_request", "request_id": "r1"}, view)
            self.assertEqual([(r["k"], r["request"], r["behavior"]) for r in bridge.view_records(d)], [("answer", "r1", "cancelled")])


class TakingBack(unittest.TestCase):
    """A queued message taken back: cancel_async_message {message_uuid} answers {cancelled: bool}
    (checked against Claude Code 2.1.332, 2026-11-30)."""

    def test_a_take_back_request_is_remembered(self):
        msg = {"type": "control_request", "request_id": "c1", "request": {"subtype": "cancel_async_message", "message_uuid": "u1"}}
        self.assertEqual(bridge.take_back(msg), ("c1", "u1"))
        self.assertIsNone(bridge.take_back({"type": "control_request", "request_id": "x", "request": {"subtype": "interrupt"}}))

    def test_the_answer_says_whether_it_was_in_time(self):
        ok = {"type": "control_response", "response": {"subtype": "success", "request_id": "c1", "response": {"cancelled": True}}}
        late = {"type": "control_response", "response": {"subtype": "success", "request_id": "c1", "response": {"cancelled": False}}}
        self.assertEqual(bridge.unqueued_record({"c1": "u1"}, ok), {"k": "unqueued", "uuid": "u1", "ok": True})
        self.assertEqual(bridge.unqueued_record({"c1": "u1"}, late), {"k": "unqueued", "uuid": "u1", "ok": False})
        self.assertIsNone(bridge.unqueued_record({}, ok))


class OneWriter(unittest.TestCase):
    """Two Claude Code processes on one session both write its transcript; Claude Code doesn't stop
    it. Its registry (~/.claude/sessions/<pid>.json: pid, sessionId, kind, entrypoint) says who has
    a session open (ChmaraX/herdr-chat's approach)."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.dir.cleanup()

    def entry(self, pid, session, entrypoint="cli"):
        with open(os.path.join(self.dir.name, f"{pid}.json"), "w") as f:
            json.dump({"pid": pid, "sessionId": session, "kind": "interactive", "entrypoint": entrypoint}, f)

    def test_live_processes_on_the_session_hold_it(self):
        self.entry(101, "s1")
        self.entry(102, "s1")
        self.entry(103, "other")
        alive = {101: True, 102: False, 103: True}
        self.assertEqual(bridge.session_holders("s1", self.dir.name, lambda pid, start=None: alive[pid]),
                         [{"pid": 101, "entrypoint": "cli"}])

    def test_no_registry_and_broken_entries_hold_nothing(self):
        self.assertEqual(bridge.session_holders("s1", os.path.join(self.dir.name, "missing"), lambda pid, start=None: True), [])
        with open(os.path.join(self.dir.name, "7.json"), "w") as f:
            f.write("{not json")
        self.assertEqual(bridge.session_holders("s1", self.dir.name, lambda pid, start=None: True), [])


class ImportKeepsHistory(unittest.TestCase):
    """Audit L1, L2: importing must not lose the chat's own history or stop on an odd line."""

    def import_into(self, state, lines):
        with tempfile.TemporaryDirectory() as home:
            if lines is not None:
                os.makedirs(os.path.join(home, ".claude", "projects", "-w"))
                with open(os.path.join(home, ".claude", "projects", "-w", "s1.jsonl"), "w", encoding="utf-8") as f:
                    f.writelines(json.dumps(x) + "\n" for x in lines)
            old = os.environ["HOME"]
            os.environ["HOME"] = home
            try:
                return bridge.import_transcript("s1", "/w", state, bridge.View(state))
            finally:
                os.environ["HOME"] = old

    def test_a_missing_transcript_keeps_the_chats_history(self):
        with tempfile.TemporaryDirectory() as state:
            bridge.View(state).add({"k": "user", "text": "kept"})
            self.assertEqual(self.import_into(state, None), 0)
            self.assertEqual(records(state), [{"k": "user", "text": "kept"}])

    def test_an_odd_line_is_skipped_not_fatal(self):
        with tempfile.TemporaryDirectory() as state:
            lines = [{"type": "user", "message": {"role": "user", "content": ["not a dict"]}},
                     {"type": "user", "message": {"role": "user", "content": "hello"}}]
            self.assertEqual(self.import_into(state, lines), 1)
            self.assertEqual([r["text"] for r in records(state)], ["hello"])


class RawLog(unittest.TestCase):
    """Audit M1: events.jsonl leaves out streaming deltas and is capped, one older file kept."""

    def test_streaming_deltas_are_left_out(self):
        with tempfile.TemporaryDirectory() as d:
            log = bridge.RawLog(os.path.join(d, "events.jsonl"))
            log.write('{"type":"stream_event"}', {"type": "stream_event"})
            log.write('{"type":"assistant"}', {"type": "assistant"})
            log.write("not json")
            log.close()
            with open(os.path.join(d, "events.jsonl")) as f:
                self.assertEqual(f.read(), '{"type":"assistant"}\nnot json\n')

    def test_past_the_limit_it_moves_to_dot_one_replacing_the_older(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "events.jsonl")
            log = bridge.RawLog(path, limit=10)
            for i in range(5):
                log.write("x" * 8 + str(i))
            log.close()
            self.assertEqual(sorted(os.listdir(d)), ["events.jsonl", "events.jsonl.1"])
            self.assertLessEqual(os.path.getsize(path), 2 * 10)
            with open(path + ".1") as f:
                self.assertEqual(f.read(), "xxxxxxxx2\nxxxxxxxx3\n")


class PruneRawLogs(unittest.TestCase):
    def chat(self, root, name, state, age_days, now):
        d = os.path.join(root, name)
        os.makedirs(d)
        for n in ("events.jsonl", "events.jsonl.1", "view-0001.jsonl"):
            open(os.path.join(d, n), "w").close()
        status = os.path.join(d, "status.json")
        with open(status, "w") as f:
            json.dump({"state": state}, f)
        os.utime(status, (now - age_days * 86400, now - age_days * 86400))
        return d

    def test_only_old_ended_chats_lose_their_raw_log_and_keep_their_view(self):
        now = 1_800_000_000
        with tempfile.TemporaryDirectory() as root:
            old_ended = self.chat(root, "a", "ended", 20, now)
            new_ended = self.chat(root, "b", "ended", 2, now)
            old_idle = self.chat(root, "c", "idle", 20, now)
            self.assertEqual(bridge.prune_raw_logs(root, keep_days=14, now=now), ["a"])
            self.assertEqual(sorted(os.listdir(old_ended)), ["status.json", "view-0001.jsonl"])
            self.assertIn("events.jsonl", os.listdir(new_ended))
            self.assertIn("events.jsonl", os.listdir(old_idle))

    def test_a_missing_root_prunes_nothing(self):
        self.assertEqual(bridge.prune_raw_logs("/nonexistent/herdr-chat-test"), [])


class Privacy(unittest.TestCase):
    """Audit M2: chats' folders are their owner's alone."""

    def test_the_chat_and_the_chats_folder_become_owner_only(self):
        with tempfile.TemporaryDirectory() as d:
            root = os.path.join(d, "herdr-chat")
            state = os.path.join(root, "s1")
            os.makedirs(state, mode=0o755)
            os.chmod(root, 0o755)
            bridge.secure_dirs(state)
            self.assertEqual(os.stat(root).st_mode & 0o777, 0o700)
            self.assertEqual(os.stat(state).st_mode & 0o777, 0o700)

    def test_another_parent_folder_is_left_alone(self):
        with tempfile.TemporaryDirectory() as d:
            state = os.path.join(d, "elsewhere", "s1")
            os.makedirs(state)
            os.chmod(os.path.dirname(state), 0o755)
            bridge.secure_dirs(state)
            self.assertEqual(os.stat(os.path.dirname(state)).st_mode & 0o777, 0o755)
            self.assertEqual(os.stat(state).st_mode & 0o777, 0o700)


class InboxReady(unittest.TestCase):
    """Audit M3: a file without its final newline may be half-written."""

    def test_a_whole_file_is_taken(self):
        self.assertTrue(bridge.inbox_ready('{"type":"user"}\n', 0))

    def test_a_file_without_its_newline_waits_then_is_taken(self):
        self.assertFalse(bridge.inbox_ready('{"type":"us', 0.5))
        self.assertTrue(bridge.inbox_ready('{"type":"us', bridge.INBOX_WAIT))


class InboxMessages(unittest.TestCase):
    """Audit 2026-12-03 L2: a line that is JSON but not an object ended the bridge (AttributeError)."""

    def test_objects_are_taken_and_blank_lines_skipped(self):
        msgs, bad = bridge.inbox_messages('{"type":"user"}\n\n{"type":"herdr_shell_stop","id":"1"}\n')
        self.assertEqual(msgs, [{"type": "user"}, {"type": "herdr_shell_stop", "id": "1"}])
        self.assertEqual(bad, 0)

    def test_lines_that_are_not_json_objects_are_counted_not_taken(self):
        msgs, bad = bridge.inbox_messages('[1]\n"x"\n3\nnull\nnot json\n{"type":"user"}\n')
        self.assertEqual(msgs, [{"type": "user"}])
        self.assertEqual(bad, 5)


class ClaudeAlive(unittest.TestCase):
    """Audit L3: the registry's procStart tells a reused pid apart, whatever the program's name."""

    ME = os.getpid()

    def test_a_matching_start_time_is_alive_even_under_node(self):
        self.assertTrue(bridge.claude_alive(self.ME, "Mon Nov 30 17:51:08 2026", lambda pid: ("Mon Nov 30 17:51:08 2026", "node")))

    def test_another_start_time_is_a_reused_pid(self):
        self.assertFalse(bridge.claude_alive(self.ME, "Mon Nov 30 17:51:08 2026", lambda pid: ("Tue Dec  1 09:00:00 2026", "claude")))

    def test_single_digit_days_compare_whatever_the_spacing(self):
        self.assertTrue(bridge.claude_alive(self.ME, "Tue Dec  1 09:00:00 2026", lambda pid: ("Tue Dec 1 09:00:00 2026", "x")))

    def test_without_a_start_time_the_name_decides(self):
        self.assertTrue(bridge.claude_alive(self.ME, None, lambda pid: ("Mon Nov 30 17:51:08 2026", "node")))
        self.assertFalse(bridge.claude_alive(self.ME, None, lambda pid: ("Mon Nov 30 17:51:08 2026", "python3")))

    def test_when_ps_fails_it_counts_and_a_dead_pid_does_not(self):
        self.assertTrue(bridge.claude_alive(self.ME, "Mon Nov 30 17:51:08 2026", lambda pid: None))
        self.assertFalse(bridge.claude_alive(2 ** 22 + 12345, None, lambda pid: ("x", "claude")))

    def test_the_real_ps_reads_this_process(self):
        info = bridge.ps_info(self.ME)
        self.assertIsNotNone(info)
        self.assertRegex(info[0], bridge.LSTART)



class ShellCommands(unittest.TestCase):
    """The person's ! commands in the chat: run by the bridge, shown as rows, and read by Claude
    with the next message, in the terminal app's own format."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.view = bridge.View(self.dir.name)

    def tearDown(self):
        self.dir.cleanup()

    def run_shell(self, command, sid="s1"):
        shells = bridge.Shells(self.view, self.dir.name, dict(os.environ), program="/bin/sh")
        shells.start(sid, command).join(10)
        return shells

    def test_a_command_runs_in_the_chats_folder_and_shows_its_output(self):
        shells = self.run_shell("pwd; echo oops >&2; exit 3")
        recs = records(self.dir.name)
        self.assertEqual(recs[0], {"k": "shell", "id": "s1", "command": "pwd; echo oops >&2; exit 3"})
        done = recs[1]
        self.assertEqual((done["k"], done["code"], done["stopped"]), ("shell_done", 3, False))
        self.assertEqual(os.path.realpath(done["stdout"].strip()), os.path.realpath(self.dir.name))
        self.assertEqual(done["stderr"], "oops\n")
        self.assertIn("<bash-input>pwd; echo oops >&2; exit 3</bash-input>\n<bash-stdout>", shells.take())
        self.assertEqual(shells.take(), "", "taken once")

    def test_stop_ends_the_command_and_what_it_started(self):
        shells = bridge.Shells(self.view, self.dir.name, dict(os.environ), program="/bin/sh")
        t = shells.start("s2", "sleep 30 & sleep 30")
        for _ in range(50):
            if shells.procs.get("s2"):
                break
            time.sleep(0.05)
        started = time.time()
        self.assertTrue(shells.stop("s2"))
        t.join(10)
        self.assertLess(time.time() - started, 5)
        done = records(self.dir.name)[-1]
        self.assertTrue(done["stopped"])
        self.assertFalse(shells.stop("s2"), "nothing left to stop")

    def test_endless_output_is_capped(self):
        self.run_shell("yes | head -c 200000")
        done = records(self.dir.name)[-1]
        self.assertLessEqual(len(done["stdout"]), bridge.TOOL_TEXT + 100)
        self.assertIn("more characters", done["stdout"])

    def test_the_context_goes_before_the_next_message_but_not_before_a_slash_command(self):
        msg: Dict[str, Any] = {"type": "user", "message": {"role": "user", "content": "what failed?"}}
        out, used = bridge.with_shell_context(msg, "<bash-input>x</bash-input>\n")
        self.assertTrue(used)
        self.assertEqual(out["message"]["content"], "<bash-input>x</bash-input>\nwhat failed?")
        self.assertEqual(msg["message"]["content"], "what failed?", "the original stays as it was")
        slash = {"type": "user", "message": {"role": "user", "content": "/clear"}}
        self.assertEqual(bridge.with_shell_context(slash, "ctx"), (slash, False))
        self.assertEqual(bridge.with_shell_context(msg, ""), (msg, False))

    def test_the_chat_shows_the_message_without_the_commands_sent_with_it(self):
        ctx = bridge.shell_context("ls", "a\nb\n", "") + bridge.shell_context("pwd", "/w\n", "")
        bridge.compact({"type": "user", "message": {"role": "user", "content": ctx + "and now?"}}, self.view)
        self.assertEqual(records(self.dir.name), [{"k": "user", "text": "and now?"}])

    def test_long_output_is_capped_for_claude_too(self):
        text = bridge.shell_context("big", "x" * (bridge.SHELL_CONTEXT + 50), "")
        self.assertIn("(50 more characters)", text)

    def test_imported_terminal_commands_become_shell_rows(self):
        for content in ["<bash-input>git status</bash-input>",
                        "<bash-stdout>clean</bash-stdout><bash-stderr></bash-stderr>"]:
            bridge.compact({"type": "user", "message": {"role": "user", "content": content}}, self.view)
        self.assertEqual(records(self.dir.name), [
            {"k": "shell", "id": "imported-1", "command": "git status"},
            {"k": "shell_done", "id": "imported-1", "code": None, "stopped": False, "stdout": "clean", "stderr": ""}])


class OwnClaude(unittest.TestCase):
    """A second bridge on a chat must not take over the view of the chat's running bridge."""

    def test_the_claude_in_bridge_json_is_the_chats_own(self):
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "bridge.json"), "w") as f:
                json.dump({"pid": 10, "claude_pid": 49348}, f)
            self.assertTrue(bridge.own_claude(d, 49348))
            self.assertFalse(bridge.own_claude(d, 51230))

    def test_no_or_broken_bridge_json_owns_nothing(self):
        with tempfile.TemporaryDirectory() as d:
            self.assertFalse(bridge.own_claude(d, 1))
            with open(os.path.join(d, "bridge.json"), "w") as f:
                f.write("[1, 2")
            self.assertFalse(bridge.own_claude(d, 1))
            with open(os.path.join(d, "bridge.json"), "w") as f:
                f.write("[1, 2]")
            self.assertFalse(bridge.own_claude(d, 1))


class ChatLock(unittest.TestCase):
    """One bridge per chat: two started at once both passed the session registry check before
    either Claude Code registered, and both ran the session (2026-12-21)."""

    def test_a_second_bridge_on_the_chat_gets_no_lock(self):
        with tempfile.TemporaryDirectory() as d:
            first = bridge.chat_lock(d)
            self.assertIsNotNone(first)
            self.assertIsNone(bridge.chat_lock(d))
            assert first is not None
            first.close()  # the first bridge ended: the chat is free again
            again = bridge.chat_lock(d)
            self.assertIsNotNone(again)
            assert again is not None
            again.close()

    def test_another_process_is_refused_while_the_lock_is_held(self):
        with tempfile.TemporaryDirectory() as d:
            held = bridge.chat_lock(d)
            self.assertIsNotNone(held)
            probe = ("import importlib.util, sys; s = importlib.util.spec_from_file_location('b', sys.argv[1]); "
                     "b = importlib.util.module_from_spec(s); s.loader.exec_module(b); "
                     "sys.exit(0 if b.chat_lock(sys.argv[2]) is None else 1)")
            r = subprocess.run([sys.executable, "-c", probe, BRIDGE, d], check=False)
            self.assertEqual(r.returncode, 0)
            assert held is not None
            held.close()

    def test_a_second_bridge_ends_before_touching_the_session(self):
        with tempfile.TemporaryDirectory() as root:
            state = os.path.join(root, "chat")
            os.makedirs(state)
            held = bridge.chat_lock(state)
            assert held is not None
            r = subprocess.run([sys.executable, BRIDGE, "--state", state, "--session", "s", "--cwd", root,
                                "--resume", "--claude", "/nonexistent/claude"],
                               capture_output=True, text=True, timeout=30, check=False)
            held.close()
            self.assertEqual(r.returncode, 1, r.stderr)
            with open(os.path.join(state, "events.jsonl"), encoding="utf-8") as f:
                self.assertIn('"already-running"', f.read())
            self.assertFalse(os.path.exists(os.path.join(state, "bridge.json")))

    def test_claude_code_does_not_inherit_the_lock(self):
        with tempfile.TemporaryDirectory() as d:
            held = bridge.chat_lock(d)
            assert held is not None
            self.assertFalse(os.get_inheritable(held.fileno()))
            held.close()


# Live output of a running Bash command, as seen 2026-12-01 (Claude Code 2.1.333): a foreground
# command that runs past ~3 s becomes a task (system/task_started, task_type local_bash), and
# control_request get_task_output {task_id} answers with everything so far; task_notification ends it.
STARTED = {"type": "system", "subtype": "task_started", "task_id": "bse5", "tool_use_id": "toolu_1", "task_type": "local_bash"}


class TaskOutput(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.sent: List[str] = []
        self.tasks = bridge.TaskOutput(self.dir.name, self.sent.append, interval=None)  # no thread: poll() by hand

    def tearDown(self):
        self.dir.cleanup()

    def file(self):
        with open(os.path.join(self.dir.name, "tasks.json")) as f:
            return json.load(f)

    def reply(self, rid, output, total=None, subtype="success"):
        return {"type": "control_response", "response": {"subtype": subtype, "request_id": rid,
                "response": {"output": output, "total_bytes": total or len(output), "truncated": False}}}

    def test_a_started_bash_task_is_asked_for_its_output(self):
        self.assertTrue(self.tasks.event(STARTED))
        self.tasks.poll()
        msg = json.loads(self.sent[-1])
        self.assertEqual(msg["type"], "control_request")
        self.assertEqual(msg["request"], {"subtype": "get_task_output", "task_id": "bse5"})
        self.assertTrue(msg["request_id"].startswith(bridge.TASK_REQUEST))

    def test_only_bash_tasks_are_polled(self):
        self.tasks.event({**STARTED, "task_type": "local_agent"})
        self.tasks.poll()
        self.assertEqual(self.sent, [])

    def test_its_answer_shows_the_last_lines_under_the_tool(self):
        self.tasks.event(STARTED)
        self.tasks.poll()
        rid = json.loads(self.sent[-1])["request_id"]
        out = "".join(f"line{i}\n" for i in range(1, 31))
        self.assertTrue(self.tasks.event(self.reply(rid, out)))
        got = self.file()["toolu_1"]
        self.assertEqual(got["text"].splitlines(), [f"line{i}" for i in range(31 - bridge.TASK_LINES, 31)])
        self.assertEqual(got["lines"], 30)

    def test_a_long_line_is_cut_to_its_end(self):
        self.tasks.event(STARTED)
        self.tasks.poll()
        rid = json.loads(self.sent[-1])["request_id"]
        self.tasks.event(self.reply(rid, "x" * 50000 + "END"))
        self.assertLessEqual(len(self.file()["toolu_1"]["text"]), bridge.TASK_CHARS)
        self.assertTrue(self.file()["toolu_1"]["text"].endswith("END"))

    def test_the_end_of_the_task_removes_its_output(self):
        self.tasks.event(STARTED)
        self.tasks.poll()
        self.tasks.event(self.reply(json.loads(self.sent[-1])["request_id"], "a\n"))
        self.tasks.event({"type": "system", "subtype": "task_notification", "task_id": "bse5", "status": "completed"})
        self.assertEqual(self.file(), {})
        self.tasks.poll()
        self.assertEqual(len(self.sent), 1)  # no more polling

    def test_the_tools_result_ends_it_too(self):
        self.tasks.event(STARTED)
        self.tasks.event({"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "toolu_1", "content": "a"}]}})
        self.tasks.poll()
        self.assertEqual(self.sent, [])

    def test_an_answer_after_the_end_doesnt_bring_it_back(self):
        self.tasks.event(STARTED)
        self.tasks.poll()
        rid = json.loads(self.sent[-1])["request_id"]
        self.tasks.event({"type": "system", "subtype": "task_notification", "task_id": "bse5", "status": "completed"})
        self.assertTrue(self.tasks.event(self.reply(rid, "late\n")))
        self.assertEqual(self.file(), {})

    def test_other_events_are_not_its_own(self):
        self.assertFalse(self.tasks.event(self.reply("herdr-chat-commands", "x")))
        self.assertFalse(self.tasks.event({"type": "assistant", "message": {}}))

    def test_colour_codes_go_and_a_redrawn_line_shows_its_last_state(self):
        text, lines = bridge.task_tail("\x1b[32mok\x1b[0m\n 10%\r 50%\r100%\n")
        self.assertEqual(text, "ok\n100%")
        self.assertEqual(lines, 2)

    def test_no_output_yet_is_no_lines(self):
        self.assertEqual(bridge.task_tail(""), ("", 0))

    def test_a_new_bridge_drops_what_a_dead_one_left(self):
        with open(os.path.join(self.dir.name, "tasks.json"), "w") as f:
            json.dump({"toolu_old": {"text": "x", "lines": 1}}, f)
        bridge.TaskOutput(self.dir.name, self.sent.append, interval=None)
        self.assertEqual(self.file(), {})

    def test_a_refused_poll_is_no_error_card(self):
        view = bridge.View(self.dir.name)
        bridge.compact({"type": "control_response", "response": {"subtype": "error", "request_id": bridge.TASK_REQUEST + "1",
                        "error": "No task found"}}, view)
        self.assertEqual(records(self.dir.name), [])


class ListSessions(unittest.TestCase):
    """/resume's list: this folder's conversations, newest first, named by their first message."""

    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        self.old_home = os.environ["HOME"]
        os.environ["HOME"] = self.home.name

    def tearDown(self):
        os.environ["HOME"] = self.old_home
        self.home.cleanup()

    def write(self, session, records, mtime):
        path = bridge.transcript_path(session, "/w")
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            for r in records:
                f.write(json.dumps(r) + "\n")
        os.utime(path, (mtime, mtime))

    def test_named_by_the_first_message_newest_first(self):
        def user(c, **kw):
            return {"type": "user", "message": {"role": "user", "content": c}, **kw}
        self.write("a", [user("x", isMeta=True), user("Caveat: the messages below…"), user(HEADLESS),
                         user("Plan the   launch\nmore lines")], 1000)
        self.write("b", [{"type": "summary", "summary": "s"}], 3000)  # nothing said: not listed
        self.write("c", [user([{"type": "tool_result", "tool_use_id": "t", "content": "x"}]),
                         user([{"type": "text", "text": "Fix the bug"}])], 2000)
        got = bridge.list_sessions("/w")
        self.assertEqual([(x["session"], x["title"]) for x in got], [("c", "Fix the bug"), ("a", "/hello-marker")])
        self.assertEqual(got[0]["at"], 2000 * 1000)

    def test_leaves_out_the_chats_own_and_cuts_long_names(self):
        self.write("a", [{"type": "user", "message": {"content": "y" * 300}}], 1000)
        self.write("b", [{"type": "user", "message": {"content": "mine"}}], 2000)
        got = bridge.list_sessions("/w", exclude="b")
        self.assertEqual([x["session"] for x in got], ["a"])
        self.assertLessEqual(len(got[0]["title"]), 80)

    def test_no_folder_is_no_conversations(self):
        self.assertEqual(bridge.list_sessions("/nowhere"), [])


# Claude Code writes notices about background tasks into the transcript as user messages
# (<task-notification>…, seen 2026-12-02): bookkeeping, not something the person wrote.
NOTICE = ("<task-notification>\n<task-id>b1</task-id>\n<status>stopped</status>\n"
          "<summary>Background shell command didn't finish</summary>\n</task-notification>")


class TaskNotices(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        self.old_home = os.environ["HOME"]
        os.environ["HOME"] = self.home.name

    def tearDown(self):
        os.environ["HOME"] = self.old_home
        self.home.cleanup()

    def write(self, session, contents):
        path = bridge.transcript_path(session, "/w")
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            for c in contents:
                f.write(json.dumps({"type": "user", "message": {"role": "user", "content": c}}) + "\n")

    def test_an_imported_chat_leaves_them_out(self):
        self.write("s", ["Hello", NOTICE])
        with tempfile.TemporaryDirectory() as st:
            bridge.import_transcript("s", "/w", st, bridge.View(st))
            self.assertEqual([r.get("text") for r in records(st) if r["k"] == "user"], ["Hello"])

    def test_they_name_no_conversation(self):
        self.write("s", [NOTICE, "Plan the launch"])
        self.assertEqual(bridge.list_sessions("/w")[0]["title"], "Plan the launch")

    def test_a_live_one_shows_nothing(self):
        with tempfile.TemporaryDirectory() as st:
            bridge.compact({"type": "user", "message": {"role": "user", "content": NOTICE}}, bridge.View(st))
            bridge.compact({"type": "user", "message": {"role": "user", "content": [{"type": "text", "text": NOTICE}]}}, bridge.View(st))
            self.assertEqual(records(st), [])


# Remote Control, as recorded 2026-12-02 (Claude Code 2.1.334, tests/fixtures/remote-control.jsonl):
# control_request remote_control {enabled, name?} answers {session_url, ...}; system/bridge_state
# reports ready, then connected; turning it off answers a plain success.
FIXTURE = os.path.join(HERE, "fixtures", "remote-control.jsonl")


class RemoteControl(unittest.TestCase):
    def on(self, rid="herdr-chat-remote-1", enabled=True):
        return {"type": "control_request", "request_id": rid, "request": {"subtype": "remote_control", "enabled": enabled}}

    def answer(self, rid, response=None, error=None):
        r = {"subtype": "error", "request_id": rid, "error": error} if error else {"subtype": "success", "request_id": rid, "response": response}
        return {"type": "control_response", "response": r}

    def test_only_its_own_request_is_noted(self):
        self.assertEqual(bridge.remote_change(self.on()), ("herdr-chat-remote-1", True))
        self.assertEqual(bridge.remote_change(self.on(enabled=False)), ("herdr-chat-remote-1", False))
        self.assertIsNone(bridge.remote_change({"type": "control_request", "request_id": "m", "request": {"subtype": "set_model", "model": "x"}}))
        self.assertIsNone(bridge.remote_change({"type": "user", "message": {}}))

    def test_on_gives_the_link_off_says_off_a_refusal_says_why(self):
        pending = {"a": True, "b": False, "c": True}
        self.assertEqual(bridge.remote_record(pending, self.answer("a", {"session_url": "https://claude.ai/code/session_01X"})),
                         {"k": "remote", "on": True, "url": "https://claude.ai/code/session_01X"})
        self.assertEqual(bridge.remote_record(pending, self.answer("b", None)), {"k": "remote", "on": False})
        self.assertEqual(bridge.remote_record(pending, self.answer("c", error="Remote Control cannot be enabled from inside a remote session")),
                         {"k": "remote", "on": False, "error": "Remote Control cannot be enabled from inside a remote session"})
        self.assertIsNone(bridge.remote_record(pending, self.answer("other", {})))

    def test_a_refusal_is_no_generic_error_card(self):
        with tempfile.TemporaryDirectory() as st:
            bridge.compact(self.answer(bridge.REMOTE_REQUEST + "1", error="nope"), bridge.View(st))
            self.assertEqual(records(st), [])

    def test_its_state_is_recorded(self):
        with tempfile.TemporaryDirectory() as st:
            bridge.compact({"type": "system", "subtype": "bridge_state", "state": "failed", "detail": "policy"}, bridge.View(st))
            self.assertEqual(records(st), [{"k": "remote_state", "state": "failed", "detail": "policy"}])

    def test_the_recorded_session_replays(self):
        pending, got = {}, []
        with tempfile.TemporaryDirectory() as st:
            view = bridge.View(st)
            for line in open(FIXTURE):
                ev = json.loads(line)
                if "_sent" in ev:
                    change = bridge.remote_change(ev["_sent"])
                    if change:
                        pending[change[0]] = change[1]
                    continue
                bridge.compact(ev, view)
                rec = bridge.remote_record(pending, ev)
                if rec:
                    view.add(rec)
            got = [(r["k"], r.get("on", r.get("state")), r.get("url")) for r in records(st) if r["k"].startswith("remote")]
        self.assertEqual(got, [
            ("remote_state", "ready", None), ("remote", True, "https://claude.ai/code/session_01TEST"),
            ("remote_state", "connected", None),
            ("remote", False, None),
            ("remote_state", "ready", None), ("remote", True, "https://claude.ai/code/session_01TEST"),
            ("remote_state", "connected", None),
            ("remote", True, "https://claude.ai/code/session_01TEST")])


if __name__ == "__main__":
    unittest.main()


class StartingOver(unittest.TestCase):
    """The view rebuilt (a transcript or agy conversation imported): the chat reads it anew."""

    def test_the_view_starts_over_with_a_new_generation_and_the_given_records(self):
        with tempfile.TemporaryDirectory() as d:
            view = bridge.View(d)
            view.add({"k": "user", "text": "old"})
            gen = bridge.view_generation(d)
            bridge.start_over(view, [{"k": "bridge", "event": "start", "backend": "antigravity"}])
            self.assertNotEqual(bridge.view_generation(d), gen)
            self.assertEqual([r["k"] for r in bridge.view_records(d)], ["bridge"])
            view.add({"k": "user", "text": "new"})
            self.assertEqual([r.get("text") for r in bridge.view_records(d)], [None, "new"])



FAKE_FFMPEG = r'''#!{python}
# A stand-in for ffmpeg: lists the input devices FAKE_DEVICES names, or "records" raw 16 kHz mono
# PCM to the file it's given until it is killed, flushing as it goes (as -flush_packets 1 does):
# FAKE_SECONDS of it at once, then more every 50 ms. FAKE_FFMPEG=fail exits at once; =stuck
# ignores SIGTERM (only SIGKILL ends it).
import os, signal, sys, time
if "-devices" in sys.argv:
    print("Devices:\n D. = Demuxing supported\n --")
    for d in os.environ.get("FAKE_DEVICES", "").split(","):
        if d:
            print(f" D  {{d:<15}} {{d}} input")
    sys.exit(0)
mode = os.environ.get("FAKE_FFMPEG", "ok")
with open(os.environ["FAKE_ARGS"], "w") as f:
    f.write("\n".join(sys.argv[1:]))
if mode == "fail":
    print("[avfoundation] Failed to open the microphone", file=sys.stderr)
    sys.exit(1)
if mode == "stuck":
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    signal.signal(signal.SIGINT, signal.SIG_IGN)
with open(sys.argv[-1], "wb", buffering=0) as out:
    out.write(b"\0\0" * int(16000 * float(os.environ.get("FAKE_SECONDS", "0"))))
    while True:
        out.write(b"\0\0" * 800)
        time.sleep(0.05)
'''

FAKE_WHISPER = r"""#!{python}
# A stand-in for whisper-cli: records its arguments and prints FAKE_TEXT.
import os, sys
with open(os.environ["FAKE_ARGS"] + ".whisper", "w") as f:
    f.write("\n".join(sys.argv[1:]))
print(os.environ.get("FAKE_TEXT", ""))
"""

FAKE_SHERPA = r"""#!{python}
# A stand-in for sherpa-onnx-offline: records its arguments, logs to stderr as it does, and prints
# its JSON result line with FAKE_TEXT, or fails with FAKE_SHERPA=fail.
import json, os, sys
with open(os.environ["FAKE_ARGS"] + ".sherpa", "w") as f:
    f.write("\n".join(sys.argv[1:]))
print("OfflineRecognizerConfig(...)\nrecognizer created in 0.850 s", file=sys.stderr)
if os.environ.get("FAKE_SHERPA") == "fail":
    print("cannot open the model", file=sys.stderr)
    sys.exit(3)
print(json.dumps({{"lang": "", "text": os.environ.get("FAKE_TEXT", ""), "tokens": []}}))
"""

FAKE_CURL = r"""#!{python}
# A stand-in for curl: "downloads" a URL from FAKE_FILES (a folder named after each URL's last part).
import os, shutil, sys
args = sys.argv[1:]
out, url = args[args.index("-o") + 1], args[-1]
src = os.path.join(os.environ["FAKE_FILES"], url.rsplit("/", 1)[-1])
if not os.path.exists(src):
    print(f"curl: (22) The requested URL returned error: 404", file=sys.stderr)
    sys.exit(22)
shutil.copyfile(src, out)
"""


def make_fake(folder, name, text):
    path = os.path.join(folder, name)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write(text.format(python=sys.executable))
    os.chmod(path, 0o755)
    return path


def install_parakeet(home, model_id="parakeet-v3"):
    """A Parakeet model and sherpa-onnx as /voice would leave them (fake files, a fake binary)."""
    m = bridge.voice_model(model_id)
    folder = bridge.model_dir(home, m)
    os.makedirs(folder, exist_ok=True)
    for name in m["files"]:
        with open(os.path.join(folder, name), "w") as f:
            f.write("x")
    rt = bridge.sherpa_runtime()
    make_fake(os.path.dirname(bridge.runtime_bin(home, rt)), "sherpa-onnx-offline", FAKE_SHERPA)


def install_whisper(home):
    m = bridge.voice_model("whisper-large-v3-turbo")
    folder = bridge.model_dir(home, m)
    os.makedirs(folder, exist_ok=True)
    with open(os.path.join(folder, m["files"][0]), "w") as f:
        f.write("model")


def write_settings(home, **settings):
    path = bridge.voice_settings_path(home)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        json.dump(settings, f)


class DictationHelpers(unittest.TestCase):
    """The pure parts of `bridge.py --dictate`: where it may work, which microphone, what was said."""

    def test_only_a_folder_inside_the_chats_state_folder_is_accepted(self):
        with tempfile.TemporaryDirectory() as d:
            root = os.path.join(d, "herdr-chat")
            chat = os.path.join(root, "s1")
            os.makedirs(chat)
            self.assertEqual(bridge.valid_dictate_dir(chat, root), os.path.realpath(chat))
            self.assertIsNone(bridge.valid_dictate_dir(root, root))
            self.assertIsNone(bridge.valid_dictate_dir(os.path.join(chat, "..", ".."), root))
            self.assertIsNone(bridge.valid_dictate_dir(d, root))
            self.assertIsNone(bridge.valid_dictate_dir(os.path.join(root, "missing"), root))
            os.symlink(d, os.path.join(root, "link"))
            self.assertIsNone(bridge.valid_dictate_dir(os.path.join(root, "link"), root))

    def test_input_devices_are_read_from_ffmpegs_list(self):
        listing = ("Devices:\n D. = Demuxing supported\n .E = Muxing supported\n ---\n"
                   " D  alsa            ALSA audio output\n DE pulse           Pulse audio output\n"
                   "  E sdl,sdl2        SDL2 output device\n D  avfoundation    AVFoundation input device\n")
        self.assertEqual(bridge.ffmpeg_input_devices(listing), {"alsa", "pulse", "avfoundation"})

    def test_macos_uses_avfoundations_default_microphone(self):
        self.assertEqual(bridge.mic_input("darwin", {"avfoundation"}, None), ["-f", "avfoundation", "-i", ":default"])

    def test_linux_prefers_pulse_then_alsa(self):
        self.assertEqual(bridge.mic_input("linux", {"alsa", "pulse"}, None), ["-f", "pulse", "-i", "default"])
        self.assertEqual(bridge.mic_input("linux", {"alsa"}, None), ["-f", "alsa", "-i", "default"])

    def test_linux_without_pulse_or_alsa_is_refused(self):
        with self.assertRaisesRegex(bridge.DictationError, "PulseAudio or ALSA"):
            bridge.mic_input("linux", {"v4l2"}, None)

    def test_other_platforms_are_refused(self):
        with self.assertRaisesRegex(bridge.DictationError, "macOS and Linux"):
            bridge.mic_input("win32", {"dshow"}, None)

    def test_the_mic_setting_picks_another_microphone(self):
        self.assertEqual(bridge.mic_input("linux", {"pulse"}, "pulse:alsa_input.usb-Mic-00.mono"),
                         ["-f", "pulse", "-i", "alsa_input.usb-Mic-00.mono"])
        self.assertEqual(bridge.mic_input("darwin", {"avfoundation"}, "avfoundation::1"), ["-f", "avfoundation", "-i", ":1"])

    def test_a_bad_mic_setting_is_refused(self):
        for bad in ["pulse", "lavfi:sine", "pulse:", "pulse:-y", "pulse:a\nb"]:
            with self.subTest(bad=bad), self.assertRaisesRegex(bridge.DictationError, '"mic"'):
                bridge.mic_input("linux", {"pulse"}, bad)

    def test_the_words_are_kept_and_silence_markers_dropped(self):
        self.assertEqual(bridge.clean_transcript(" Hello from Herdr.\n And more.\n"), "Hello from Herdr. And more.")
        self.assertEqual(bridge.clean_transcript("[BLANK_AUDIO]\n"), "")
        self.assertEqual(bridge.clean_transcript(" (music) Hi there [Applause]"), "Hi there")
        self.assertEqual(bridge.clean_transcript(" Thank you.\n"), "")
        self.assertEqual(bridge.clean_transcript("Thank you for the review."), "Thank you for the review.")

    def test_sherpas_text_is_read_from_its_json_line(self):
        out = 'some log line\n{"lang": "", "text": " Hello from Herdr.", "tokens": [" H"]}\n'
        self.assertEqual(bridge.sherpa_text(out), " Hello from Herdr.")
        self.assertEqual(bridge.sherpa_text("no result\n"), "")
        self.assertEqual(bridge.sherpa_text("{not json\n"), "")

    def test_a_pid_counts_as_ours_only_when_it_is_ffmpeg_writing_that_recording(self):
        wav = "/s/herdr-chat/s1/dictation-3.pcm"
        self.assertTrue(bridge.is_our_ffmpeg(f"/opt/homebrew/bin/ffmpeg -nostdin -f avfoundation -i :default -y {wav}", wav))
        self.assertFalse(bridge.is_our_ffmpeg("/usr/bin/vim notes.txt", wav))
        self.assertFalse(bridge.is_our_ffmpeg("ffmpeg -y /s/herdr-chat/s1/dictation-4.pcm", wav))
        self.assertFalse(bridge.is_our_ffmpeg("", wav))
        self.assertTrue(bridge.is_our_ffmpeg(f"/usr/bin/python3 /home/x/bin/ffmpeg -y {wav}", wav))  # a script ffmpeg


class VoiceModels(unittest.TestCase):
    """/voice: the models on offer, which one is used, and downloading them (in-process, a temp HOME)."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = self.tmp.name
        self.bin = os.path.join(self.home, "bin")
        make_fake(self.bin, "ffmpeg", "#!/bin/sh\n")
        self.files = os.path.join(self.home, "files")
        os.makedirs(self.files)
        make_fake(self.bin, "curl", FAKE_CURL)
        self.env = unittest.mock.patch.dict(os.environ, {"PATH": f"{self.bin}:/usr/bin:/bin", "SHELL": "/nonexistent",
                                                         "FAKE_FILES": self.files})
        self.env.start()
        bridge._LOGIN_PATH.clear()

    def tearDown(self):
        self.env.stop()
        bridge._LOGIN_PATH.clear()
        self.tmp.cleanup()

    def status(self):
        return bridge.voice_status(self.home)

    def test_nothing_installed_means_not_ready_and_parakeet_is_the_default(self):
        st = self.status()
        self.assertFalse(st["ready"])
        self.assertEqual(st["active"], "parakeet-v3")
        self.assertIn("/voice", st["problem"])
        self.assertEqual([m["id"] for m in st["models"]], ["parakeet-v3", "whisper-large-v3-turbo", "parakeet-en-small"])
        self.assertFalse(any(m["installed"] for m in st["models"]))

    def test_an_installed_parakeet_is_ready(self):
        install_parakeet(self.home)
        st = self.status()
        self.assertEqual((st["ready"], st["active"], st["problem"]), (True, "parakeet-v3", None))
        self.assertTrue(st["models"][0]["installed"])

    def test_the_first_installed_model_is_used_when_none_is_chosen(self):
        install_parakeet(self.home, "parakeet-en-small")
        self.assertEqual(self.status()["active"], "parakeet-en-small")

    def test_whisper_needs_whisper_cli(self):
        install_whisper(self.home)
        write_settings(self.home, model="whisper-large-v3-turbo")
        st = self.status()
        self.assertFalse(st["ready"])
        self.assertIn("brew install whisper-cpp", st["models"][1]["needs"])
        make_fake(self.bin, "whisper-cli", "#!/bin/sh\n")
        self.assertTrue(self.status()["ready"])

    def test_no_ffmpeg_is_not_ready(self):
        install_parakeet(self.home)
        os.unlink(os.path.join(self.bin, "ffmpeg"))
        with unittest.mock.patch.object(bridge.shutil, "which", return_value=None):
            st = self.status()
        self.assertFalse(st["ready"])
        self.assertIn("ffmpeg", st["problem"])

    def test_use_switches_to_an_installed_model_and_refuses_others(self):
        install_parakeet(self.home)
        install_parakeet(self.home, "parakeet-en-small")
        bridge.voice_use(self.home, "parakeet-en-small")
        self.assertEqual(self.status()["active"], "parakeet-en-small")
        with open(bridge.voice_settings_path(self.home)) as f:
            self.assertEqual(json.load(f)["model"], "parakeet-en-small")
        with self.assertRaisesRegex(bridge.DictationError, "isn't downloaded"):
            bridge.voice_use(self.home, "whisper-large-v3-turbo")
        with self.assertRaisesRegex(bridge.DictationError, "no voice model"):
            bridge.voice_use(self.home, "../../etc")

    def test_use_keeps_the_other_settings(self):
        install_parakeet(self.home)
        write_settings(self.home, model="whisper-large-v3-turbo", language="de", mic="pulse:x")
        bridge.voice_use(self.home, "parakeet-v3")
        self.assertEqual(bridge.read_voice_settings(self.home), {"model": "parakeet-v3", "language": "de", "mic": "pulse:x"})

    def test_bad_settings_are_ignored(self):
        path = bridge.voice_settings_path(self.home)
        os.makedirs(os.path.dirname(path))
        for text in ["{not json", '["a"]', '{"model": 3, "language": "../x", "mic": 5}']:
            with open(path, "w") as f:
                f.write(text)
            self.assertEqual(bridge.read_voice_settings(self.home), {}, text)
        write_settings(self.home, language="DE")
        self.assertEqual(bridge.read_voice_settings(self.home), {})
        write_settings(self.home, language="de", extra=1)
        self.assertEqual(bridge.read_voice_settings(self.home), {"language": "de"})

    def make_archive(self, name, members):
        """A .tar.bz2 in the fake download folder; members: {path: bytes or None for a folder}."""
        import tarfile
        path = os.path.join(self.files, name)
        with tarfile.open(path, "w:bz2") as tar:
            for member, data in members.items():
                info = tarfile.TarInfo(member)
                if data is None:
                    info.type, info.mode = tarfile.DIRTYPE, 0o755
                    tar.addfile(info)
                else:
                    info.size, info.mode = len(data), 0o755
                    tar.addfile(info, io.BytesIO(data))
        return path

    def sha(self, path):
        import hashlib
        with open(path, "rb") as f:
            return hashlib.sha256(f.read()).hexdigest()

    def fake_catalog(self, model_sha=None, runtime_sha=None):
        """Small archives in place of the real downloads, with their checksums in the catalog."""
        rt = bridge.sherpa_runtime()
        rt_archive = self.make_archive(rt["name"] + ".tar.bz2", {
            f"{rt['name']}/": None, f"{rt['name']}/bin/sherpa-onnx-offline": b"#!/bin/sh\necho '{}'\n",
            f"{rt['name']}/lib/libonnxruntime.dylib": b"lib"})
        m = dict(bridge.voice_model("parakeet-en-small"))
        top = "./" + m["url"].rsplit("/", 1)[-1][:-len(".tar.bz2")]
        archive = self.make_archive(m["url"].rsplit("/", 1)[-1], {
            top + "/": None, **{f"{top}/{n}": n.encode() for n in m["files"]}, f"{top}/test_wavs/en.wav": b"w"})
        m["sha256"], m["size"] = model_sha or self.sha(archive), os.path.getsize(archive)
        rt = dict(rt, sha256=runtime_sha or self.sha(rt_archive), size=os.path.getsize(rt_archive))
        return unittest.mock.patch.multiple(bridge, voice_model=lambda i: m if i == m["id"] else bridge.VOICE_MODELS[0],
                                            sherpa_runtime=lambda *a: rt), m

    def test_fetch_downloads_checks_and_installs_the_runtime_and_the_model_then_uses_it(self):
        patch, m = self.fake_catalog()
        with patch:
            bridge.voice_fetch(self.home, "parakeet-en-small")
            self.assertTrue(bridge.model_installed(self.home, m))
            self.assertTrue(os.access(bridge.runtime_bin(self.home, bridge.sherpa_runtime()), os.X_OK))
            self.assertEqual(sorted(os.listdir(bridge.model_dir(self.home, m))), sorted(m["files"]))  # no test_wavs
        self.assertEqual(bridge.read_voice_settings(self.home)["model"], "parakeet-en-small")
        progress = bridge.read_download(self.home)
        self.assertEqual((progress["id"], progress["phase"]), ("parakeet-en-small", "done"))
        self.assertEqual([n for n in os.listdir(bridge.voice_dir(self.home)) if n.endswith(".part") or n.startswith(".tmp")], [])

    def test_a_download_with_the_wrong_checksum_is_refused_and_removed(self):
        patch, m = self.fake_catalog(model_sha="0" * 64)
        with patch:
            with self.assertRaisesRegex(bridge.DictationError, "checksum"):
                bridge.voice_fetch(self.home, "parakeet-en-small")
            self.assertFalse(bridge.model_installed(self.home, m))
        self.assertEqual(bridge.read_download(self.home)["phase"], "error")
        self.assertIn("checksum", bridge.read_download(self.home)["error"])
        leftovers = [n for n in os.listdir(bridge.voice_dir(self.home)) if n.endswith(".part") or n.startswith(".tmp")]
        self.assertEqual(leftovers, [])
        self.assertNotIn("model", bridge.read_voice_settings(self.home))

    def test_a_failed_download_says_so(self):
        patch, m = self.fake_catalog()
        os.unlink(os.path.join(self.files, m["url"].rsplit("/", 1)[-1]))
        with patch, self.assertRaisesRegex(bridge.DictationError, "download failed"):
            bridge.voice_fetch(self.home, "parakeet-en-small")

    def test_archives_that_reach_outside_their_folder_are_refused(self):
        import tarfile
        bad = {"../evil": b"x", "/abs/evil": b"x", "a/../../evil": b"x"}
        for member, data in bad.items():
            with self.subTest(member=member):
                path = self.make_archive("bad.tar.bz2", {member: data})
                with self.assertRaisesRegex(bridge.DictationError, "unsafe"):
                    bridge.extract_tree(path, "x", os.path.join(self.home, "out"))
        path = os.path.join(self.files, "link.tar.bz2")
        with tarfile.open(path, "w:bz2") as tar:
            info = tarfile.TarInfo("x/lib")
            info.type, info.linkname = tarfile.SYMTYPE, "/etc"
            tar.addfile(info)
        with self.assertRaisesRegex(bridge.DictationError, "unsafe"):
            bridge.extract_tree(path, "x", os.path.join(self.home, "out"))
        self.assertFalse(os.path.exists(os.path.join(self.home, "evil")))

    def test_download_refuses_while_another_runs(self):
        os.makedirs(bridge.voice_dir(self.home))
        sleeper = subprocess.Popen(["sleep", "30"])
        try:
            bridge.write_download(self.home, {"id": "parakeet-v3", "phase": "model", "done": 1, "total": 2, "pid": sleeper.pid})
            with unittest.mock.patch.object(bridge, "process_command", return_value="python3 bridge.py --voice fetch parakeet-v3"):
                with self.assertRaisesRegex(bridge.DictationError, "already downloading"):
                    bridge.voice_download(self.home, "parakeet-en-small")
        finally:
            sleeper.kill()
            sleeper.wait()

    def test_download_of_an_unknown_model_is_refused(self):
        with self.assertRaisesRegex(bridge.DictationError, "no voice model"):
            bridge.voice_download(self.home, "nope")

    def test_status_shows_a_download_in_progress(self):
        os.makedirs(bridge.voice_dir(self.home))
        bridge.write_download(self.home, {"id": "parakeet-v3", "phase": "model", "done": 50, "total": 200, "pid": os.getpid()})
        with unittest.mock.patch.object(bridge, "process_command", return_value="python3 bridge.py --voice fetch parakeet-v3"):
            st = self.status()
        self.assertEqual(st["download"]["done"], 50)
        self.assertEqual(st["models"][0]["downloading"], {"done": 50, "total": 200})


class Dictation(unittest.TestCase):
    """`bridge.py --dictate start|stop|cancel <dir> <id>`, run as Herdr runs it, with fake ffmpeg,
    sherpa-onnx and whisper-cli, and a temporary HOME."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = self.tmp.name
        self.chat = os.path.join(self.home, ".local", "state", "herdr-chat", "s1")
        os.makedirs(self.chat)
        self.bin = os.path.join(self.home, "bin")
        make_fake(self.bin, "ffmpeg", FAKE_FFMPEG)
        make_fake(self.bin, "whisper-cli", FAKE_WHISPER)
        install_parakeet(self.home)
        self.args = os.path.join(self.home, "args")
        self.env = {"HOME": self.home, "PATH": f"{self.bin}:/usr/bin:/bin", "SHELL": "/nonexistent",
                    "FAKE_ARGS": self.args, "FAKE_DEVICES": "avfoundation,alsa,pulse"}

    def tearDown(self):
        subprocess.run(["pkill", "-KILL", "-f", self.chat], check=False)
        self.tmp.cleanup()

    def dictate(self, *args, **env):
        return subprocess.run([sys.executable, BRIDGE, "--dictate", *args], capture_output=True, text=True,
                              env={**self.env, **env}, timeout=30)

    def leftovers(self):
        return sorted(n for n in os.listdir(self.chat) if n.startswith("dictation"))

    def wait_for_audio(self, rid):
        pcm = os.path.join(self.chat, f"dictation-{rid}.pcm")
        for _ in range(100):
            if os.path.exists(pcm) and os.path.getsize(pcm) > 0:
                return pcm
            time.sleep(0.02)
        self.fail("no audio")

    def argv(self, suffix=""):
        with open(self.args + suffix) as f:
            return f.read().split("\n")

    def test_start_records_and_stop_prints_parakeets_words(self):
        r = self.dictate("start", self.chat, "1", FAKE_SECONDS="1")
        self.assertEqual((r.returncode, r.stderr), (0, ""))
        self.wait_for_audio("1")
        r = self.dictate("stop", self.chat, "1", FAKE_TEXT=" Hello from Herdr.")
        self.assertEqual((r.returncode, r.stdout, r.stderr), (0, "Hello from Herdr.\n", ""))
        argv = self.argv(".sherpa")
        m = bridge.voice_model("parakeet-v3")
        folder = bridge.model_dir(self.home, m)
        self.assertIn(f"--encoder={folder}/encoder.int8.onnx", argv)
        self.assertIn(f"--tokens={folder}/tokens.txt", argv)
        self.assertIn("--model-type=nemo_transducer", argv)
        self.assertTrue(argv[-1].endswith("dictation-1.wav"))
        self.assertEqual(self.leftovers(), [])

    def test_whisper_is_used_when_chosen_with_its_language(self):
        install_whisper(self.home)
        write_settings(self.home, model="whisper-large-v3-turbo", language="de")
        self.dictate("start", self.chat, "1", FAKE_SECONDS="1")
        self.wait_for_audio("1")
        r = self.dictate("stop", self.chat, "1", FAKE_TEXT=" Guten Tag.")
        self.assertEqual(r.stdout, "Guten Tag.\n")
        argv = self.argv(".whisper")
        self.assertEqual(argv[argv.index("-m") + 1], os.path.join(bridge.model_dir(self.home, bridge.voice_model("whisper-large-v3-turbo")), "ggml-large-v3-turbo-q5_0.bin"))
        self.assertEqual(argv[argv.index("-l") + 1], "de")
        self.assertIn("-nt", argv)

    def test_the_recording_is_its_owners_alone(self):
        self.dictate("start", self.chat, "1")
        pcm = self.wait_for_audio("1")
        for name in self.leftovers():
            self.assertEqual(os.stat(os.path.join(self.chat, name)).st_mode & 0o777, 0o600, name)
        self.assertTrue(os.path.exists(pcm))
        self.dictate("cancel", self.chat, "1")

    def test_the_microphone_follows_the_mic_setting(self):
        write_settings(self.home, mic="pulse:usb-mic")
        self.dictate("start", self.chat, "1")
        self.wait_for_audio("1")
        argv = self.argv()
        self.assertEqual(argv[argv.index("-f") + 1:argv.index("-i") + 2], ["pulse", "-i", "usb-mic"])
        self.dictate("cancel", self.chat, "1")

    def test_a_short_tap_transcribes_nothing(self):
        self.dictate("start", self.chat, "1")
        self.wait_for_audio("1")
        r = self.dictate("stop", self.chat, "1", FAKE_TEXT="should not appear")
        self.assertEqual((r.returncode, r.stdout), (0, ""))
        self.assertFalse(os.path.exists(self.args + ".sherpa"))
        self.assertEqual(self.leftovers(), [])

    def test_silence_inserts_nothing(self):
        self.dictate("start", self.chat, "1", FAKE_SECONDS="1")
        self.wait_for_audio("1")
        r = self.dictate("stop", self.chat, "1", FAKE_TEXT="")
        self.assertEqual((r.returncode, r.stdout), (0, ""))

    def test_a_failing_recognizer_is_reported_and_the_recording_removed(self):
        self.dictate("start", self.chat, "1", FAKE_SECONDS="1")
        self.wait_for_audio("1")
        r = self.dictate("stop", self.chat, "1", FAKE_SHERPA="fail")
        self.assertEqual(r.returncode, 1)
        self.assertIn("cannot open the model", r.stderr)
        self.assertEqual(self.leftovers(), [])

    def test_cancel_stops_the_recording_and_leaves_nothing(self):
        self.dictate("start", self.chat, "1")
        self.wait_for_audio("1")
        r = self.dictate("cancel", self.chat, "1")
        self.assertEqual((r.returncode, r.stdout), (0, ""))
        self.assertEqual(self.leftovers(), [])
        self.assertNotEqual(subprocess.run(["pgrep", "-f", self.chat]).returncode, 0)

    def test_two_recordings_keep_their_own_files(self):
        self.dictate("start", self.chat, "1", FAKE_SECONDS="1")
        self.wait_for_audio("1")
        self.dictate("stop", self.chat, "1", FAKE_TEXT="one")
        self.dictate("start", self.chat, "2", FAKE_SECONDS="1")
        self.wait_for_audio("2")
        self.dictate("cancel", self.chat, "1")  # a late cancel for the first one leaves the second alone
        self.assertIn("dictation-2.pcm", self.leftovers())
        r = self.dictate("stop", self.chat, "2", FAKE_TEXT="two")
        self.assertEqual(r.stdout, "two\n")

    def test_ffmpeg_that_ignores_sigterm_is_killed_and_its_audio_still_transcribed(self):
        self.dictate("start", self.chat, "1", FAKE_FFMPEG="stuck", FAKE_SECONDS="1")
        self.wait_for_audio("1")
        r = self.dictate("stop", self.chat, "1", FAKE_TEXT="still heard")
        self.assertEqual((r.returncode, r.stdout), (0, "still heard\n"))
        self.assertEqual(self.leftovers(), [])
        self.assertNotEqual(subprocess.run(["pgrep", "-f", self.chat]).returncode, 0)

    def test_the_recognizer_gets_a_proper_wav_of_the_recording(self):
        make_fake(os.path.dirname(bridge.runtime_bin(self.home, bridge.sherpa_runtime())), "sherpa-onnx-offline",
                  FAKE_SHERPA.replace('print(json.dumps', "import wave\nw = wave.open(sys.argv[-1])\nprint(json.dumps({{'text': ' '.join(map(str, (w.getnchannels(), w.getsampwidth(), w.getframerate(), round(w.getnframes() / 16000, 1))))}}))\n#print(json.dumps"))
        self.dictate("start", self.chat, "1", FAKE_SECONDS="2")
        self.wait_for_audio("1")
        r = self.dictate("stop", self.chat, "1")
        channels, width, rate, seconds = r.stdout.split()
        self.assertEqual((channels, width, rate), ("1", "2", "16000"))
        self.assertGreaterEqual(float(seconds), 2.0)

    def test_the_recording_has_a_time_limit(self):
        self.dictate("start", self.chat, "1")
        self.wait_for_audio("1")
        argv = self.argv()
        self.assertEqual(argv[argv.index("-t") + 1], str(bridge.DICTATE_MAX_SECONDS))
        self.assertIn("-flush_packets", argv)
        self.dictate("cancel", self.chat, "1")

    def test_a_microphone_that_fails_at_once_is_reported(self):
        r = self.dictate("start", self.chat, "1", FAKE_FFMPEG="fail")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("Failed to open the microphone", r.stderr)
        self.assertEqual(self.leftovers(), [])

    def test_no_model_is_reported_before_recording(self):
        import shutil
        shutil.rmtree(bridge.voice_dir(self.home))
        r = self.dictate("start", self.chat, "1")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("/voice", r.stderr)
        self.assertFalse(os.path.exists(self.args))
        self.assertEqual(self.leftovers(), [])

    def test_a_chosen_whisper_without_whisper_cli_is_reported_before_recording(self):
        install_whisper(self.home)
        write_settings(self.home, model="whisper-large-v3-turbo")
        os.unlink(os.path.join(self.bin, "whisper-cli"))
        r = self.dictate("start", self.chat, "1")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("whisper-cpp", r.stderr)
        self.assertFalse(os.path.exists(self.args))

    def test_a_stale_recording_is_cleaned_up_but_another_process_is_left_alone(self):
        self.dictate("start", self.chat, "1")
        self.wait_for_audio("1")
        sleeper = subprocess.Popen(["sleep", "30"])
        try:
            with open(os.path.join(self.chat, "dictation-7.pid"), "w") as f:
                f.write(str(sleeper.pid))  # a recycled pid: not ffmpeg, must survive
            r = self.dictate("start", self.chat, "2")
            self.assertEqual(r.returncode, 0, r.stderr)
            self.wait_for_audio("2")
            self.assertIsNone(sleeper.poll())
            self.assertEqual(self.leftovers(), ["dictation-2.log", "dictation-2.pcm", "dictation-2.pid"])
        finally:
            sleeper.kill()
            sleeper.wait()
        self.dictate("cancel", self.chat, "2")

    def test_bad_arguments_are_refused(self):
        outside = os.path.join(self.home, "elsewhere")
        os.makedirs(outside)
        for args in [("start", outside, "1"), ("start", self.chat, "../1"), ("start", self.chat, "x"),
                     ("record", self.chat, "1"), ("start", self.chat)]:
            with self.subTest(args=args):
                r = self.dictate(*args)
                self.assertEqual(r.returncode, 2)
        self.assertFalse(os.path.exists(self.args))


class VoiceCommand(unittest.TestCase):
    """`bridge.py --voice status|use|download`, as the chat runs it."""

    def test_status_prints_json_and_use_switches(self):
        with tempfile.TemporaryDirectory() as home:
            install_parakeet(home)
            install_parakeet(home, "parakeet-en-small")
            env = {"HOME": home, "PATH": "/usr/bin:/bin", "SHELL": "/nonexistent"}

            def run(*a):
                return subprocess.run([sys.executable, BRIDGE, "--voice", *a], capture_output=True, text=True, env=env, timeout=30)
            st = json.loads(run("status").stdout)
            self.assertEqual(st["active"], "parakeet-v3")
            self.assertEqual(run("use", "parakeet-en-small").returncode, 0)
            self.assertEqual(json.loads(run("status").stdout)["active"], "parakeet-en-small")
            r = run("use", "nope")
            self.assertEqual(r.returncode, 1)
            self.assertIn("no voice model", r.stderr)
            self.assertEqual(run("explode").returncode, 2)
            self.assertEqual(os.stat(bridge.voice_settings_path(home)).st_mode & 0o777, 0o600)


class ReplySummary(unittest.TestCase):
    """A finished turn's notification text: the opening of Claude's reply, one plain line
    (2026-12-09: notifications showed the chat's first message, e.g. "/clear", instead)."""

    def test_first_line_of_the_reply_without_markdown(self) -> None:
        text = "**Pushed and merged:** [PR #20](https://x/pull/20), squashed onto `main`.\n\nMore below."
        self.assertEqual(bridge.reply_summary(text), "Pushed and merged: PR #20, squashed onto main.")

    def test_strips_heading_marks_and_skips_rules_and_blank_lines(self) -> None:
        self.assertEqual(bridge.reply_summary("\n# Done\n---\n- Fixed the badge."), "Done")
        self.assertEqual(bridge.reply_summary("\n\n---\n\n> Fixed it."), "Fixed it.")

    def test_long_replies_are_cut_at_a_word_with_an_ellipsis(self) -> None:
        out = bridge.reply_summary("word " * 80)
        assert out is not None
        self.assertLessEqual(len(out), 140)
        self.assertTrue(out.endswith("…"))
        self.assertFalse(out[:-1].endswith(" "))

    def test_nothing_to_say_is_none(self) -> None:
        for text in (None, "", "   \n\n", "---", "```\n```"):
            self.assertIsNone(bridge.reply_summary(text))

    def test_turn_reply_takes_claudes_own_text_only(self) -> None:
        ev = {"type": "assistant", "message": {"content": [
            {"type": "thinking", "thinking": "hmm"}, {"type": "text", "text": "Part one."},
            {"type": "tool_use", "name": "Bash"}, {"type": "text", "text": "Part two."}]}}
        self.assertEqual(bridge.turn_reply(ev), "Part one.\nPart two.")
        # A sub-agent's reply, a tool-only message and other events say nothing.
        self.assertIsNone(bridge.turn_reply({**ev, "parent_tool_use_id": "toolu_1"}))
        self.assertIsNone(bridge.turn_reply({"type": "assistant", "message": {"content": [{"type": "tool_use"}]}}))
        self.assertIsNone(bridge.turn_reply({"type": "result", "result": "x"}))

    def test_a_finished_turn_writes_the_summary_to_status_json(self) -> None:
        with tempfile.TemporaryDirectory() as d, unittest.mock.patch.object(sys, "stdout", io.StringIO()):
            path = os.path.join(d, "status.json")
            with unittest.mock.patch.dict(bridge.STATUS, {"path": path}):
                bridge.finish_turn({"reply": "## Merged\nPR #20 is in."})
                with open(path, encoding="utf-8") as f:
                    status = json.load(f)
                self.assertEqual((status["state"], status["msg"]), ("done", "Merged"))
                bridge.finish_turn({"reply": None})  # no reply text: no message
                with open(path, encoding="utf-8") as f:
                    self.assertIsNone(json.load(f)["msg"])
