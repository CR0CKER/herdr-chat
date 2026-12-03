"""Tests for acp_shim.py, the Antigravity translator (python3 -m unittest discover tests)."""
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from typing import Any, List

HERE = os.path.dirname(os.path.abspath(__file__))
MOD = os.path.join(HERE, "..", "mods", "herdr-chat")


def load(name):
    spec = importlib.util.spec_from_file_location(name, os.path.join(MOD, f"{name}.py"))
    if spec is None or spec.loader is None:
        raise ImportError(f"{name}.py not found")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


shim = load("acp_shim")
bridge = load("bridge")

# session/new's answer as agy 1.5.21 gives it with a Gemini API key (2026-12-02), cut down.
OPENED = {"sessionId": "acp-1",
          "modes": {"currentModeId": "default", "availableModes": [{"id": "default"}, {"id": "accept-edits"}]},
          "configOptions": [
              {"id": "model", "currentValue": "gemini-3.1-pro", "options": [
                  {"value": "gemini-3.1-pro", "name": "Gemini 3.1 Pro"}, {"value": "gemini-4-neon", "name": "Gemini 4 Neon"}]},
              {"id": "thought_level", "currentValue": "low", "options": [
                  {"value": "low"}, {"value": "medium"}, {"value": "high"}, {"value": "xhigh"}]},
              {"id": "mode", "currentValue": "default", "options": [{"value": "default"}]}]}
# A tool call and its update, as agy sent them for reading a file (2026-12-01).
READ_CALL = {"sessionUpdate": "tool_call", "toolCallId": "call_1", "name": "read_file", "status": "in_progress",
             "kind": "read", "title": "File note.txt", "locations": [{"path": "/w/note.txt"}], "rawInput": {"Path": "/w/note.txt"}}
READ_DONE = {**READ_CALL, "sessionUpdate": "tool_call_update", "status": "completed",
             "content": [{"type": "content", "content": {"type": "text", "text": "1: hello"}}]}
PERMISSION = {"sessionId": "acp-1", "toolCall": {"toolCallId": "call_2", "kind": "edit", "title": "File made.txt",
                                                 "locations": [{"path": "/w/made.txt"}], "rawInput": {"Content": "hi"}},
              "options": [{"optionId": "allow", "name": "Allow", "kind": "allow_once"},
                          {"optionId": "always", "name": "Always", "kind": "allow_always"},
                          {"optionId": "deny", "name": "Deny", "kind": "reject_once"}]}


class Harness:
    """A Translator wired to lists: what it emits to the bridge and what it sends the agent."""

    def __init__(self, state=None, cwd="/w"):
        self.out: List[Any] = []
        self.sent: List[Any] = []
        self.notes: List[Any] = []
        self.replies: List[Any] = []
        self.t = shim.Translator("chat-1", cwd, state, self.out.append, self.request, self.notify, self.reply)

    def request(self, method, params, on_reply):
        self.sent.append({"method": method, "params": params, "reply": on_reply})

    def notify(self, method, params):
        self.notes.append({"method": method, "params": params})

    def reply(self, rid, result=None, error=None):
        self.replies.append({"id": rid, "result": result, "error": error})

    def answer(self, method, result=None, error=None):
        """Answers the last request of `method` the translator sent."""
        req = [s for s in self.sent if s["method"] == method][-1]
        req["reply"](result if result is not None else {}, error)

    def types(self):
        return [(e["type"], e.get("subtype") or e.get("state")) for e in self.out]

    def open(self):
        self.t.opened(OPENED)
        self.out.clear()
        return self

    def say(self, text, **extra):
        self.t.from_chat({"type": "user", "message": {"role": "user", "content": text}, **extra})


class Opening(unittest.TestCase):
    def test_announces_the_chat_session_with_agys_model_and_mode(self):
        h = Harness()
        h.t.opened(OPENED)
        init = h.out[0]
        self.assertEqual((init["subtype"], init["session_id"], init["model"], init["permissionMode"], init["backend"]),
                         ("init", "chat-1", "gemini-3.1-pro", "default", "antigravity"))
        self.assertEqual(h.out[1], {"type": "system", "subtype": "session_state_changed", "state": "idle"})

    def test_keeps_the_acp_session_for_a_resume(self):
        with tempfile.TemporaryDirectory() as d:
            Harness(state=d).t.opened(OPENED)
            self.assertEqual(shim.saved_session(d), "acp-1")

    def test_messages_before_the_session_wait_for_it(self):
        h = Harness()
        h.say("hello")
        self.assertEqual(h.sent, [])
        h.t.opened(OPENED)
        self.assertEqual(h.sent[-1]["method"], "session/prompt")

    def test_the_bridges_initialize_gets_commands_and_models_the_bridge_can_save(self):
        h = Harness()
        h.t.from_chat({"type": "control_request", "request_id": shim.COMMANDS_REQUEST, "request": {"subtype": "initialize"}})
        h.t.from_agent_update({"sessionUpdate": "available_commands_update",
                               "availableCommands": [{"name": "goal", "description": "Run until done"}]})
        h.t.opened(OPENED)
        answer = [e for e in h.out if e["type"] == "control_response"][-1]
        with tempfile.TemporaryDirectory() as d:
            self.assertTrue(bridge.save_commands(answer, d))
            self.assertTrue(bridge.save_models(answer, d))
            with open(os.path.join(d, "commands.json")) as f:
                self.assertEqual(json.load(f), [{"name": "goal", "description": "Run until done", "hint": ""}])
            with open(os.path.join(d, "models.json")) as f:
                models = json.load(f)
        self.assertEqual([m["label"] for m in models], ["Gemini 3.1 Pro", "Gemini 4 Neon"])
        self.assertEqual(models[0]["efforts"], ["low", "medium", "high", "xhigh"])

    def test_a_loaded_sessions_replayed_history_is_not_shown_again(self):
        h = Harness()
        h.t.loading = True
        h.t.from_agent_update({"sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": "old"}})
        h.t.from_agent_update({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "old reply"}})
        h.t.from_agent_update(READ_CALL)
        self.assertEqual(h.out, [])


class Turns(unittest.TestCase):
    def test_a_message_is_echoed_prompted_streamed_and_ended(self):
        h = Harness().open()
        h.say("Read note.txt")
        self.assertEqual(h.sent[-1]["params"]["prompt"], [{"type": "text", "text": "Read note.txt"}])
        h.t.from_agent_update({"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "Let me"}})
        h.t.from_agent_update({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "It says "}})
        h.t.from_agent_update({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "hello"}})
        h.answer("session/prompt", {"stopReason": "end_turn"})
        self.assertEqual(h.types(), [
            ("user", None), ("system", "session_state_changed"),
            ("stream_event", None), ("stream_event", None), ("stream_event", None),  # start, thinking block, delta
            ("stream_event", None), ("stream_event", None), ("stream_event", None),  # text block, two deltas
            ("assistant", None), ("result", "success"), ("system", "session_state_changed")])
        self.assertEqual(h.out[-3]["message"]["content"], [{"type": "thinking", "thinking": "Let me"},
                                                           {"type": "text", "text": "It says hello"}])
        self.assertEqual(h.out[-1]["state"], "idle")
        self.assertFalse(h.out[-2]["is_error"])

    def test_the_view_gets_the_message_and_the_reply(self):
        with tempfile.TemporaryDirectory() as d:
            view = bridge.View(d)
            h = Harness().open()
            h.say("hi")
            h.t.from_agent_update({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Hello!"}})
            h.answer("session/prompt", {"stopReason": "end_turn"})
            for ev in h.out:
                bridge.compact(ev, view)
            recs = [r for r in bridge.view_records(d) if r["k"] in ("user", "assistant", "result")]
        self.assertEqual([r["k"] for r in recs], ["user", "assistant", "result"])
        self.assertEqual(recs[0]["text"], "hi")
        self.assertEqual(recs[1]["blocks"], [{"type": "text", "text": "Hello!"}])

    def test_messages_sent_during_a_turn_wait_for_it(self):
        h = Harness().open()
        h.say("first")
        h.say("second", uuid="u2", priority="later")
        self.assertEqual(len([s for s in h.sent if s["method"] == "session/prompt"]), 1)
        h.answer("session/prompt", {"stopReason": "end_turn"})
        prompts = [s for s in h.sent if s["method"] == "session/prompt"]
        self.assertEqual(prompts[-1]["params"]["prompt"][0]["text"], "second")
        echo = [e for e in h.out if e["type"] == "user"][-1]
        self.assertEqual((echo["message"]["content"], echo["uuid"]), ("second", "u2"))

    def test_a_waiting_message_can_be_taken_back(self):
        h = Harness().open()
        h.say("first")
        h.say("second", uuid="u2")
        h.t.from_chat({"type": "control_request", "request_id": "tb", "request": {"subtype": "cancel_async_message", "message_uuid": "u2"}})
        self.assertEqual(h.out[-1]["response"]["response"], {"cancelled": True})
        h.answer("session/prompt", {"stopReason": "end_turn"})
        self.assertEqual(len([s for s in h.sent if s["method"] == "session/prompt"]), 1)

    def test_stop_cancels_the_turn_and_it_ends_as_stopped(self):
        h = Harness().open()
        h.say("go")
        h.t.from_chat({"type": "control_request", "request_id": "stop-1", "request": {"subtype": "interrupt"}})
        self.assertEqual(h.notes, [{"method": "session/cancel", "params": {"sessionId": "acp-1"}}])
        h.answer("session/prompt", {"stopReason": "cancelled"})
        result = [e for e in h.out if e["type"] == "result"][-1]
        self.assertEqual((result["is_error"], result["terminal_reason"]), (False, "aborted_streaming"))

    def test_a_failed_prompt_shows_an_error(self):
        h = Harness().open()
        h.say("go")
        h.answer("session/prompt", error={"code": 403, "message": "quota"})
        err = [e for e in h.out if e["type"] == "control_response"][-1]["response"]
        self.assertEqual((err["subtype"], err["error"]), ("error", "Antigravity: quota"))
        self.assertTrue([e for e in h.out if e["type"] == "result"][-1]["is_error"])

    def test_clear_starts_a_new_session_and_resets_the_view(self):
        h = Harness().open()
        h.say("/clear")
        self.assertEqual(h.sent[-1]["method"], "session/new")
        h.answer("session/new", {**OPENED, "sessionId": "acp-2"})
        self.assertEqual([e["type"] for e in h.out][:2], ["conversation_reset", "system"])
        self.assertEqual(h.t.acp, "acp-2")
        self.assertEqual(h.out[1]["session_id"], "chat-1")  # the chat keeps its own id


class Tools(unittest.TestCase):
    def test_a_read_shows_as_claudes_read_with_its_result(self):
        h = Harness().open()
        h.say("read")
        h.t.from_agent_update(READ_CALL)
        h.t.from_agent_update(READ_DONE)
        use = [e for e in h.out if e["type"] == "assistant"][-1]["message"]["content"][0]
        self.assertEqual((use["name"], use["input"]["file_path"], use["id"]), ("Read", "/w/note.txt", "call_1"))
        res = [e for e in h.out if e["type"] == "user"][-1]["message"]["content"][0]
        self.assertEqual((res["tool_use_id"], res["content"], res["is_error"]), ("call_1", "1: hello", False))

    def test_a_result_goes_out_once(self):
        h = Harness().open()
        h.t.from_agent_update(READ_DONE)
        h.t.from_agent_update(READ_DONE)
        self.assertEqual(len([e for e in h.out if e["type"] == "user"]), 1)

    def test_kinds_map_to_the_chats_tool_names(self):
        self.assertEqual(shim.tool_use({"kind": "execute", "title": "ls", "rawInput": {"CommandLine": "ls -la"}}),
                         ("Bash", {"CommandLine": "ls -la", "command": "ls -la"}))
        self.assertEqual(shim.tool_use({"kind": "edit", "locations": [{"path": "/w/a"}], "rawInput": {}})[0], "Edit")
        self.assertEqual(shim.tool_use({"kind": "other", "title": "Browser", "rawInput": {"x": 1}}), ("Browser", {"x": 1}))

    def test_a_diff_result_shows_the_path_and_new_text(self):
        self.assertEqual(shim.result_text({"content": [{"type": "diff", "path": "/w/a", "newText": "hi"}]}), "/w/a\nhi")


class Permissions(unittest.TestCase):
    def ask(self):
        h = Harness().open()
        h.say("write")
        h.t.from_agent_request("7", "session/request_permission", PERMISSION)
        req = h.out[-1]
        return h, req

    def test_a_permission_request_becomes_a_card(self):
        _, req = self.ask()
        self.assertEqual(req["type"], "control_request")
        r = req["request"]
        self.assertEqual((r["subtype"], r["tool_name"], r["display_name"], r["tool_use_id"]),
                         ("can_use_tool", "Edit", "File made.txt", "call_2"))
        self.assertEqual(bridge.blocked_status(r), ("permission", "Allow File made.txt?"))

    def answer(self, behavior, always=False):
        h, req = self.ask()
        resp = {"behavior": behavior, **({"updatedPermissions": [{"type": "addRules"}]} if always else {})}
        h.t.from_chat({"type": "control_response", "response": {"subtype": "success", "request_id": req["request_id"], "response": resp}})
        return h.replies[-1]

    def test_allow_picks_allow_once(self):
        self.assertEqual(self.answer("allow"), {"id": "7", "result": {"outcome": {"outcome": "selected", "optionId": "allow"}}, "error": None})

    def test_allow_for_this_chat_picks_allow_always(self):
        self.assertEqual(self.answer("allow", always=True)["result"]["outcome"]["optionId"], "always")

    def test_decline_picks_reject(self):
        self.assertEqual(self.answer("deny")["result"]["outcome"]["optionId"], "deny")

    def test_stop_withdraws_a_waiting_card(self):
        h, req = self.ask()
        h.t.from_chat({"type": "control_request", "request_id": "s", "request": {"subtype": "interrupt"}})
        self.assertEqual(h.replies[-1]["result"], {"outcome": {"outcome": "cancelled"}})
        self.assertIn({"type": "control_cancel_request", "request_id": req["request_id"]}, h.out)

    def test_other_agent_requests_are_refused(self):
        h = Harness().open()
        h.t.from_agent_request(3, "fs/read_text_file", {})
        self.assertEqual(h.replies[-1]["error"]["code"], -32601)


class Settings(unittest.TestCase):
    def test_modes_map_both_ways(self):
        h = Harness().open()
        h.t.from_chat({"type": "control_request", "request_id": "m", "request": {"subtype": "set_permission_mode", "mode": "acceptEdits"}})
        self.assertEqual(h.sent[-1]["params"]["modeId"], "accept-edits")
        h.answer("session/set_mode")
        self.assertEqual(h.out[0], {"type": "system", "subtype": "status", "permissionMode": "acceptEdits"})
        self.assertEqual(h.out[1]["response"]["request_id"], "m")

    def test_a_model_change_is_recorded_as_the_bridge_expects(self):
        h = Harness().open()
        msg = {"type": "control_request", "request_id": "model-1", "request": {"subtype": "set_model", "model": "gemini-4-neon"}}
        rid, kind, value = bridge.settings_change(msg)
        h.t.from_chat(msg)
        self.assertEqual(h.sent[-1]["params"], {"sessionId": "acp-1", "configId": "model", "value": "gemini-4-neon"})
        h.answer("session/set_config_option")
        self.assertEqual(bridge.settings_record({rid: (kind, value)}, h.out[-1]), {"k": "model", "model": "gemini-4-neon"})

    def test_effort_becomes_the_thinking_level(self):
        h = Harness().open()
        h.t.from_chat({"type": "control_request", "request_id": "e", "request": {"subtype": "apply_flag_settings", "settings": {"effortLevel": "max"}}})
        self.assertEqual(h.sent[-1]["params"], {"sessionId": "acp-1", "configId": "thought_level", "value": "xhigh"})

    def test_a_refused_change_is_an_error_answer(self):
        h = Harness().open()
        h.t.from_chat({"type": "control_request", "request_id": "m", "request": {"subtype": "set_model", "model": "x"}})
        h.answer("session/set_config_option", error={"message": "unknown model"})
        self.assertEqual(h.out[-1]["response"], {"subtype": "error", "request_id": "m", "error": "unknown model"})


class StartSettings(unittest.TestCase):
    """The mode, model and level a new chat starts with (the chat's last choices)."""

    def test_a_refused_start_mode_is_skipped_without_an_error_card(self):
        # agy 1.5.21 refuses "auto" where its terminal sandbox isn't rolled out (2026-12-02).
        h = Harness().open()
        h.t.start_settings("auto", None, None)
        h.answer("session/set_mode", error={"message": "Auto mode is not available: it needs the OS terminal sandbox"})
        self.assertEqual([e for e in h.out if e["type"] == "control_response" and e["response"]["subtype"] == "error"], [])
        self.assertEqual(h.t.mode, "default")

    def test_the_chat_hears_of_the_session_once_its_settings_are_in(self):
        h = Harness()
        h.t.opened(OPENED, announce=False)
        h.t.start_settings("acceptEdits", "gemini-4-neon", None, done=h.t.announce)
        self.assertEqual(h.out, [])  # nothing until agy answered
        h.answer("session/set_mode")
        h.answer("session/set_config_option")
        init = h.out[0]
        self.assertEqual((init["subtype"], init["permissionMode"], init["model"]), ("init", "acceptEdits", "gemini-4-neon"))

    def test_without_start_settings_the_session_is_announced_at_once(self):
        h = Harness()
        h.t.opened(OPENED, announce=False)
        h.t.start_settings("default", None, None, done=h.t.announce)
        self.assertEqual(h.out[0]["subtype"], "init")

    def test_a_refused_start_mode_still_announces_the_mode_in_use(self):
        h = Harness()
        h.t.opened(OPENED, announce=False)
        h.t.start_settings("auto", None, None, done=h.t.announce)
        h.answer("session/set_mode", error={"message": "Auto mode is not available"})
        self.assertEqual(h.out[0]["permissionMode"], "default")
        self.assertEqual([e for e in h.out if e["type"] == "control_response" and e["response"]["subtype"] == "error"], [])

    def test_model_and_level_are_set_only_when_agy_offers_them_and_they_differ(self):
        h = Harness().open()
        h.t.start_settings("default", "gemini-4-neon", "high")
        self.assertEqual([(s["params"].get("configId"), s["params"].get("value")) for s in h.sent],
                         [("model", "gemini-4-neon"), ("thought_level", "high")])
        h2 = Harness().open()
        h2.t.start_settings("default", "claude-opus", "low")  # a Claude model, and the level it has
        self.assertEqual(h2.sent, [])

    def test_a_manual_mode_change_still_says_why_it_was_refused(self):
        h = Harness().open()
        h.t.from_chat({"type": "control_request", "request_id": "m", "request": {"subtype": "set_permission_mode", "mode": "auto"}})
        h.answer("session/set_mode", error={"message": "Auto mode is not available"})
        self.assertEqual(h.out[-1]["response"]["subtype"], "error")


# What agy 1.5.21 streams when Google refuses the model for the key (2026-12-02, every Gemini 4
# model with the org key), then ends the prompt with end_turn.
REFUSAL = ("\n\u26a0 agent executor error: generating and executing: Error 403, Message: Request rejected in "
           "accordance with our terms of use and policies., Status: PERMISSION_DENIED, Details: []")


class RefusedModels(unittest.TestCase):
    """A model agy lists but Google refuses for the key: the chat moves to one that answers."""

    def chat(self, d, model="gemini-4-neon"):
        state = os.path.join(d, "chat-1")
        os.makedirs(state, exist_ok=True)
        h = Harness(state=state)
        h.t.opened(OPENED, announce=False)
        h.t.start_settings(None, model, None, done=h.t.announce)
        for s in [s for s in h.sent if s["method"] == "session/set_config_option"]:
            s["reply"]({}, None)
        h.out.clear()
        return h

    def refuse_turn(self, h):
        h.t.from_agent_update({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": REFUSAL}})
        h.answer("session/prompt", {"stopReason": "end_turn"})

    def test_a_refused_model_is_left_for_the_default_and_the_message_sent_again(self):
        with tempfile.TemporaryDirectory() as d:
            h = self.chat(d)
            self.assertEqual(h.t.model, "gemini-4-neon")
            h.say("which model is this?")
            self.refuse_turn(h)
            switch = h.sent[-1]
            self.assertEqual((switch["method"], switch["params"]["configId"], switch["params"]["value"]),
                             ("session/set_config_option", "model", "gemini-3.1-pro"))
            switch["reply"]({}, None)
            self.assertEqual(h.sent[-1]["method"], "session/prompt")
            self.assertEqual(h.sent[-1]["params"]["prompt"], [{"type": "text", "text": "which model is this?"}])
            # The chat is told why and shows the new model; the turn goes on (no result, no idle yet).
            notes = [e["response"]["error"] for e in h.out if e["type"] == "control_response"]
            self.assertEqual(len(notes), 1)
            self.assertIn("Gemini 4 Neon", notes[0])
            self.assertIn("Gemini 3.1 Pro", notes[0])
            self.assertIn({"type": "system", "subtype": "status", "model": "gemini-3.1-pro"}, h.out)
            self.assertNotIn("result", [e["type"] for e in h.out])
            h.t.from_agent_update({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "3.1 Pro"}})
            h.answer("session/prompt", {"stopReason": "end_turn"})
            self.assertEqual([e["type"] for e in h.out].count("result"), 1)
            self.assertEqual(h.t.model, "gemini-3.1-pro")

    def test_the_next_chat_starts_on_a_model_that_answers(self):
        with tempfile.TemporaryDirectory() as d:
            h = self.chat(d)
            h.say("hi")
            self.refuse_turn(h)
            h2 = self.chat(d)  # the chat's last model is still Neon (the person picked it)
            self.assertEqual(h2.t.model, "gemini-3.1-pro")
            self.assertFalse([s for s in h2.sent if s["method"] == "session/set_config_option"
                              and s["params"]["value"] == "gemini-4-neon"])
            h2.t.init_request = "init-1"
            h2.t.answer_init()
            names = {m["value"]: m["displayName"] for m in h2.out[-1]["response"]["response"]["models"]}
            # Listed as agy names it, unmarked (the person asked for no "refused" label, 2026-12-02).
            self.assertEqual(names["gemini-4-neon"], "Gemini 4 Neon")
            self.assertEqual(names["gemini-3.1-pro"], "Gemini 3.1 Pro")

    def test_when_every_model_is_refused_it_says_so_and_ends_the_turn(self):
        with tempfile.TemporaryDirectory() as d:
            h = self.chat(d)
            h.say("hi")
            self.refuse_turn(h)
            h.sent[-1]["reply"]({}, None)  # switched to 3.1 Pro, sent again
            self.refuse_turn(h)            # refused too: no third try
            self.assertEqual(h.sent[-1]["method"], "session/prompt")
            self.assertEqual([e["type"] for e in h.out].count("result"), 1)
            self.assertIn("refused", [e for e in h.out if e["type"] == "control_response"][-1]["response"]["error"])

    def test_a_model_that_answers_again_is_no_longer_marked(self):
        with tempfile.TemporaryDirectory() as d:
            h = self.chat(d)
            h.say("hi")
            self.refuse_turn(h)
            h.sent[-1]["reply"]({}, None)
            h.answer("session/prompt", {"stopReason": "end_turn"})
            # The person picks Neon again (access granted, say) and it answers.
            h.t.from_chat({"type": "control_request", "request_id": "r9", "request": {"subtype": "set_model", "model": "gemini-4-neon"}})
            h.sent[-1]["reply"]({}, None)
            h.say("hi again")
            h.t.from_agent_update({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Hello"}})
            h.answer("session/prompt", {"stopReason": "end_turn"})
            self.assertEqual(self.chat(d).t.model, "gemini-4-neon")

    def test_the_terminal_app_gets_the_model_and_mode_in_use(self):
        """acp.json holds them for the switch to agy (which otherwise starts on its own model:
        Gemini 4 Neon, refused, 2026-12-02)."""
        with tempfile.TemporaryDirectory() as d:
            h = self.chat(d)
            h.say("hi")
            self.refuse_turn(h)
            h.sent[-1]["reply"]({}, None)
            h.t.from_agent_update({"sessionUpdate": "current_mode_update", "currentModeId": "accept-edits"})
            with open(os.path.join(h.t.state, "acp.json")) as f:
                saved = json.load(f)
            self.assertEqual(saved, {"sessionId": "acp-1", "model": "gemini-3.1-pro", "mode": "accept-edits"})

    def test_the_view_shows_the_model_the_translator_moved_to(self):
        with tempfile.TemporaryDirectory() as d:
            view = bridge.View(d)
            bridge.compact({"type": "system", "subtype": "status", "model": "gemini-3.1-pro"}, view)
            self.assertIn({"k": "model", "model": "gemini-3.1-pro"},
                          [{k: r[k] for k in ("k", "model") if k in r} for r in bridge.view_records(d)])


class Importing(unittest.TestCase):
    """A conversation from Antigravity's terminal app opened as a chat: its history is shown."""

    def test_the_replayed_history_becomes_the_chats_records(self):
        with tempfile.TemporaryDirectory() as d:
            view = bridge.View(d)
            h = Harness()
            h.t.loading, h.t.importing = True, True
            for u in ({"sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": "Reply OK."}},
                      {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "OK."}},
                      {"sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": "Read note.txt"}},
                      {**READ_CALL, "status": "completed", "content": READ_DONE["content"]},
                      {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "It says hello"}}):
                h.t.from_agent_update(u)
            h.t.opened(OPENED, loaded=True)
            for ev in h.out:
                bridge.compact(ev, view)
            recs = [(r["k"], r.get("text") or [b.get("text") or b.get("name") for b in r.get("blocks", [])] or r.get("id"))
                    for r in bridge.view_records(d) if r["k"] in ("user", "assistant", "tool_result")]
        self.assertEqual(recs, [("user", "Reply OK."), ("assistant", ["OK."]), ("user", "Read note.txt"),
                                ("assistant", ["Read"]), ("tool_result", "1: hello"), ("assistant", ["It says hello"])])

    def test_the_chat_starts_its_view_over_once_the_replay_begins(self):
        """Not before: a conversation agy can't load leaves the chat's view as it was."""
        h = Harness()
        h.t.loading, h.t.importing = True, True
        for text in ("a", "b"):
            h.t.from_agent_update({"sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": text}})
        self.assertEqual(h.out[0], {"type": "system", "subtype": "history_replay"})
        self.assertEqual(sum(e.get("subtype") == "history_replay" for e in h.out), 1)

    def test_without_importing_the_replay_stays_hidden(self):
        h = Harness()
        h.t.loading = True
        h.t.from_agent_update({"sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": "old"}})
        h.t.opened(OPENED, loaded=True)
        self.assertEqual([e["type"] for e in h.out], ["system", "system"])  # init and idle only


class TakingOver(unittest.TestCase):
    def test_a_given_conversation_wins_over_the_saved_one(self):
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "acp.json"), "w") as f:
                json.dump({"sessionId": "saved-1"}, f)
            self.assertEqual(shim.session_to_load(d, resume=True, conversation="from-terminal"), "from-terminal")
            self.assertEqual(shim.session_to_load(d, resume=True, conversation=None), "saved-1")
            self.assertIsNone(shim.session_to_load(d, resume=False, conversation=None))
            self.assertEqual(shim.session_to_load(d, resume=False, conversation="from-terminal"), "from-terminal")


class Content(unittest.TestCase):
    def test_files_named_with_at_go_along_as_links(self):
        with tempfile.TemporaryDirectory() as d:
            open(os.path.join(d, "a b.txt"), "w").close()
            open(os.path.join(d, "c.txt"), "w").close()
            blocks = shim.prompt_blocks('look at @"a b.txt" and @c.txt, not @missing or me@example.org', d)
            real = os.path.realpath(d)
        self.assertEqual([b.get("uri") for b in blocks[1:]], [f"file://{real}/a b.txt", f"file://{real}/c.txt"])

    def test_images_become_acp_images(self):
        blocks = shim.prompt_blocks([{"type": "text", "text": "see"},
                                     {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "AAA"}}], "/")
        self.assertEqual(blocks, [{"type": "text", "text": "see"}, {"type": "image", "mimeType": "image/png", "data": "AAA"}])


class Key(unittest.TestCase):
    def test_the_environment_wins(self):
        self.assertEqual(shim.api_key({"GEMINI_API_KEY": "k"}, security="/nonexistent"), "k")

    def test_no_key_anywhere_is_none(self):
        self.assertIsNone(shim.api_key({}, security="/nonexistent"))


# A stand-in for `agy acp`: answers initialize, authenticate (recording whether it had the key),
# session/new and session/prompt (one chunk of text, after asking permission for a write).
FAKE_AGY = textwrap.dedent('''\
    import json, os, sys
    def send(o): sys.stdout.write(json.dumps(o) + "\\n"); sys.stdout.flush()
    log = open(os.environ["FAKE_LOG"], "a")
    prompt_id = None
    for line in sys.stdin:
        m = json.loads(line); log.write(line); log.flush()
        meth = m.get("method")
        if meth == "initialize": send({"jsonrpc": "2.0", "id": m["id"], "result": {"protocolVersion": 1}})
        elif meth == "authenticate": send({"jsonrpc": "2.0", "id": m["id"], "result": {"key": os.environ.get("GEMINI_API_KEY") == "test-key"}})
        elif meth == "session/new": send({"jsonrpc": "2.0", "id": m["id"], "result": {"sessionId": "fake-1"}})
        elif meth == "session/load":  # replays the conversation, as agy does, then answers
            for kind, text in (("user_message_chunk", "old question"), ("agent_message_chunk", "old answer"),
                               ("user_message_chunk", "typed in agy"), ("agent_message_chunk", "BANANA")):
                send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": m["params"]["sessionId"],
                      "update": {"sessionUpdate": kind, "content": {"type": "text", "text": text}}}})
            send({"jsonrpc": "2.0", "id": m["id"], "result": {}})
        elif meth == "session/prompt":
            prompt_id = m["id"]
            send({"jsonrpc": "2.0", "id": "p1", "method": "session/request_permission", "params": {
                "sessionId": "fake-1", "toolCall": {"toolCallId": "c1", "kind": "edit", "title": "File x"},
                "options": [{"optionId": "allow", "kind": "allow_once"}, {"optionId": "deny", "kind": "reject_once"}]}})
        elif m.get("id") == "p1":
            ok = m["result"]["outcome"].get("optionId") == "allow"
            send({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "fake-1", "update": {
                "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "wrote it" if ok else "skipped"}}}})
            send({"jsonrpc": "2.0", "id": prompt_id, "result": {"stopReason": "end_turn"}})
    ''')


class EndToEnd(unittest.TestCase):
    def test_a_turn_through_the_real_shim_and_a_fake_agy(self):
        with tempfile.TemporaryDirectory() as d:
            agy = os.path.join(d, "agy")
            with open(agy, "w") as f:
                f.write(f"#!{sys.executable}\n" + FAKE_AGY)
            os.chmod(agy, 0o755)
            log = os.path.join(d, "agy.log")
            env = {**os.environ, "GEMINI_API_KEY": "test-key", "FAKE_LOG": log}
            p = subprocess.Popen([sys.executable, os.path.join(MOD, "acp_shim.py"), "--state", d, "--session", "chat-1",
                                  "--cwd", d, "--agy", agy], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                 stderr=subprocess.PIPE, text=True, env=env)
            if p.stdin is None or p.stdout is None or p.stderr is None:
                raise RuntimeError("the shim was started without its pipes")
            stdin, stdout, stderr = p.stdin, p.stdout, p.stderr
            events = []

            def read_until(pred, timeout=10):
                end = time.time() + timeout
                while time.time() < end:
                    line = stdout.readline()
                    if not line:
                        break
                    events.append(json.loads(line))
                    if pred(events[-1]):
                        return events[-1]
                self.fail(f"no matching event; got {events}")

            def send(o):
                stdin.write(json.dumps(o) + "\n")
                stdin.flush()

            try:
                read_until(lambda e: e.get("subtype") == "init")
                send({"type": "user", "message": {"role": "user", "content": "write x"}})
                card = read_until(lambda e: e["type"] == "control_request")
                send({"type": "control_response", "response": {"subtype": "success", "request_id": card["request_id"],
                                                               "response": {"behavior": "allow"}}})
                read_until(lambda e: e["type"] == "result")
            finally:
                stdin.close()
                p.wait(timeout=10)
                stdout.close()
                stderr.close()
            reply = [e for e in events if e["type"] == "assistant"][-1]["message"]["content"]
            self.assertEqual(reply, [{"type": "text", "text": "wrote it"}])
            with open(log) as f:
                sent = [json.loads(x) for x in f]
            self.assertEqual(next(m for m in sent if m.get("method") == "authenticate")["params"], {"methodId": "gemini-api-key"})
            self.assertEqual(shim.saved_session(d), "fake-1")
            # The key went to the agent's environment, never into what the bridge logs.
            self.assertNotIn("test-key", json.dumps(events))


class BridgeEndToEnd(unittest.TestCase):
    """bridge.py with the real shim and a fake agy: an agy conversation switched to the chat it
    came from. Its view is rebuilt from the replay, the stale copy gone (2026-12-02: the history
    showed twice, then a name clash in bridge.py's main left the chat empty)."""

    def test_switching_back_rebuilds_the_chat_from_the_conversation(self):
        with tempfile.TemporaryDirectory() as d:
            state = os.path.join(d, "chat-1")
            os.makedirs(os.path.join(state, "inbox"))
            with open(os.path.join(state, "view-0001.jsonl"), "w") as f:
                f.write(json.dumps({"k": "user", "text": "old question", "at": 1}) + "\n")
            agy = os.path.join(d, "agy")
            with open(agy, "w") as f:
                f.write(f"#!{sys.executable}\n" + FAKE_AGY)
            os.chmod(agy, 0o755)
            env = {**os.environ, "GEMINI_API_KEY": "test-key", "FAKE_LOG": os.path.join(d, "agy.log"),
                   "HERDR_CHAT_AGY": agy}
            p = subprocess.Popen([sys.executable, os.path.join(MOD, "bridge.py"), "--state", state, "--session", "chat-1",
                                  "--cwd", d, "--backend", "antigravity", "--resume", "--conversation", "conv-9", "--import"],
                                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True, env=env)
            try:
                texts = []
                for _ in range(100):
                    recs = bridge.view_records(state)
                    texts = [r.get("text") or "".join(b.get("text", "") for b in r.get("blocks", []))
                             for r in recs if r["k"] in ("user", "assistant")]
                    if "BANANA" in texts and any(r["k"] == "init" for r in recs):
                        break
                    time.sleep(0.1)
                self.assertEqual(texts, ["old question", "old answer", "typed in agy", "BANANA"])
                self.assertEqual(recs[0]["k"], "bridge")  # the chat sees its bridge running
                self.assertEqual(recs[0]["event"], "start")
                self.assertIsNotNone(bridge.view_generation(state))
                with open(os.path.join(state, "acp.json")) as f:
                    self.assertEqual(json.load(f)["sessionId"], "conv-9")
            finally:
                p.terminate()
                _, err = p.communicate(timeout=10)
            self.assertNotIn("Traceback", err)


if __name__ == "__main__":
    unittest.main()
