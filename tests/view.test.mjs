// Tests for the chat view's logic (node --test tests/). The mod imports Herdr's modules, which only
// exist inside Herdr: this loads main.js with its imports replaced by small stand-ins, and drives
// the methods that don't draw (reading the view files, the rows, dropped files).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "..", "mods", "herdr-chat", "main.js"), "utf8");

// The stand-ins: a files map that readTextFile reads, and everything else inert.
const files = new Map();
globalThis.__files = files;
const stubs = `
const files = globalThis.__files;
class View {}
const inert = () => {};
// Element builders record what a draw asked for: el.calls holds the style calls, el.kids the children.
const el = (kind) => (...args) => {
  const node = { kind, args, calls: [], kids: [] };
  const proxy = new Proxy(node, { get(target, key) {
    if (key in target || key === "then") return target[key];
    return (...a) => {
      if (key === "child") target.kids.push(a[0]);
      else if (key === "children") target.kids.push(...a[0]);
      else if (key === "when") { if (a[0]) a[1](proxy); }
      else target.calls.push([key, ...a]);
      return proxy;
    };
  } });
  return proxy;
};
const div = el("div"), svg = el("svg"), v_flex = el("v_flex"), h_flex = el("h_flex"), TextView = {}, Textarea = {}, TextareaState = {}, Popover = {};
const ScrollHandle = { new: () => ({}) };
const theme = () => ({}), props = () => ({}), panes = () => [], spaces = () => [], terminals = () => [];
const run = inert, home = () => "/home/test", appHome = () => "/app";
// hc answers as a test sets it (globalThis.__hc).
const hc = (...args) => (globalThis.__hc ?? (async () => ({ code: 1, stdout: "", stderr: "" })))(...args);
// exec and window answer as a test sets them (globalThis.__exec, globalThis.__window).
const exec = (...args) => (globalThis.__exec ?? (async () => ({ code: 0, stdout: "", stderr: "" })))(...args);
const window = () => globalThis.__window ?? null;
// notify reports to globalThis.__notify when a test sets it.
const notify = (...args) => (globalThis.__notify ?? (() => {}))(...args);
const readTextFile = async (path) => (files.has(path) ? files.get(path) : null);
const writeTextFile = (...args) => (globalThis.__writeTextFile ?? inert)(...args), watchFolder = inert;
`;
const body = source.replace(/^import[\s\S]*?from\s+"[^"]+";\s*$/gm, "");
const missing = [...source.matchAll(/^import\s*\{([\s\S]*?)\}\s*from/gm)].flatMap((m) => m[1].split(",").map((x) => x.trim()).filter(Boolean))
  .filter((name) => !new RegExp(`\\b(const|class)\\s+${name}\\b|\\b${name}\\s*=`).test(stubs));
const extra = missing.map((name) => `const ${name} = () => {};`).join("\n");
const dir = mkdtempSync(join(tmpdir(), "herdr-chat-view-"));
const modPath = join(dir, "main.mjs");
writeFileSync(modPath, `${stubs}\n${extra}\n${body}`);
const { default: Chat, thinkingShown, handedOver, mcpLabel, inputDiffs, foldRows, runSummary, groupLine, liveTitle, namedByPerson, firstTitle, splitFileRefs, questionAnswers, modelLabel, menuModels, splitBlocks, sinceFacts, sinceRow, sinceShown, awayText, usageLine, sessionFor, chatRules, ruleText, editLines, mentionAt, fileMatches, mentionText, blockOutline, plainText, chipMarkdown, fitLabel, fitColumns, keyBindings, tableCell, tableText, cellWords, markTurnEnds, memo, codeFence, bridgeToStop, panelDrop, bridgeArgs, agentNames, settingKey, switchPlan, agyTerminal, conversationInLog, runsAgy, takeInsert, liveOutput, toolLine, chatCommand, withOwnCommands, resumeItems, terminalArgv, turnErrorText, remoteCards, elsewhere, slashMatches, composerBorder, toolbarFit, isDictationKey, insertDictation, dictationOn, voiceItems } = await import(modPath);
rmSync(dir, { recursive: true });

const DIR = "/state/s1";
const cx = { notify() {} };

function chat() {
  const c = Object.create(Chat.prototype);
  Object.assign(c, { dir: DIR, cwd: "/work/demo", chunks: [], recs: [], parsed: [], version: 0, listTexts: {}, live: {}, stick: true });
  return c;
}
const line = (r) => JSON.stringify(r) + "\n";
const view = (n) => `${DIR}/view-${String(n).padStart(4, "0")}.jsonl`;
const reset = () => files.clear();

test("records read in pieces equal one full read", async () => {
  reset();
  const all = [{ k: "bridge", event: "start" }, { k: "user", text: "hi" },
    { k: "assistant", id: "m1", blocks: [{ type: "text", text: "hello" }] }, { k: "result", subtype: "success" }];
  const c = chat();
  files.set(view(1), line(all[0]));
  await c.load(cx);
  files.set(view(1), line(all[0]) + line(all[1]));
  await c.load(cx);
  files.set(view(2), line(all[2]) + line(all[3]));
  await c.load(cx);
  assert.deepEqual(c.recs, all);
});

test("a line caught half-written appears once, when complete", async () => {
  reset();
  const rec = { k: "user", text: "a long message" };
  const full = line(rec);
  const c = chat();
  files.set(view(1), full.slice(0, 10));
  await c.load(cx);
  assert.deepEqual(c.recs, []);
  files.set(view(1), full);
  await c.load(cx);
  await c.load(cx);
  assert.deepEqual(c.recs, [rec]);
});

test("a rewritten view (shorter than before) is read again from the start", async () => {
  reset();
  const c = chat();
  files.set(view(1), line({ k: "user", text: "old one" }) + line({ k: "user", text: "old two" }));
  await c.load(cx);
  files.set(view(1), line({ k: "user", text: "new" }));
  await c.load(cx);
  assert.deepEqual(c.recs.map((r) => r.text), ["new"]);
});

test("a view rebuilt longer than before is read again too: its generation changed", async () => {
  // A Gemini chat switched back from agy rebuilds its view from the conversation (2026-12-02):
  // the new file can be longer than the old one, so length alone missed it and showed it twice.
  reset();
  const c = chat();
  files.set(`${DIR}/view.json`, JSON.stringify({ generation: 1 }));
  files.set(view(1), line({ k: "bridge", event: "start" }) + line({ k: "user", text: "one" }));
  await c.load(cx);
  files.set(`${DIR}/view.json`, JSON.stringify({ generation: 2 }));
  files.set(view(1), line({ k: "user", text: "one" }) + line({ k: "user", text: "two, typed in agy" }));
  await c.load(cx);
  assert.deepEqual(c.recs.map((r) => r.text), ["one", "two, typed in agy"]);
  await c.load(cx);
  assert.equal(c.recs.length, 2);
});

test("the rows are rebuilt only when new records arrived", async () => {
  reset();
  const c = chat();
  files.set(view(1), line({ k: "user", text: "hi" }));
  // Counted from the first load: load() builds the rows itself (to find a waiting card).
  let builds = 0;
  const history = c.history;
  c.history = function () { builds++; return history.call(this); };
  await c.load(cx);
  c.model(); c.model(); c.model();
  assert.equal(builds, 1);
  files.set(view(1), line({ k: "user", text: "hi" }) + line({ k: "user", text: "again" }));
  await c.load(cx);
  const { items } = c.model();
  assert.equal(builds, 2);
  assert.deepEqual(items.map((i) => i.text), ["hi", "again"]);
});

test("pending messages still show until echoed, with cached rows", async () => {
  reset();
  const c = chat();
  files.set(view(1), line({ k: "user", text: "first" }));
  await c.load(cx);
  c.model();
  c.pending = ["second"];
  c.echoBase = 1;
  assert.deepEqual(c.model().items.map((i) => i.text), ["first", "second"]);
  files.set(view(1), line({ k: "user", text: "first" }) + line({ k: "user", text: "second" }));
  await c.load(cx);
  assert.deepEqual(c.model().items.map((i) => i.text), ["first", "second"]);
  assert.deepEqual(c.pending, []);
});

// /clear: Claude Code answers with a reset (no echo of the command) and goes on under a new session.
const BEFORE_CLEAR = [{ k: "init", session: "s1" }, { k: "user", text: "hi" },
  { k: "assistant", id: "m1", blocks: [{ type: "text", text: "hello" }] }, { k: "result", subtype: "success" }];
const CLEARED = [...BEFORE_CLEAR, { k: "state", state: "running" }, { k: "reset", trigger: "clear" },
  { k: "init", session: "s2" }, { k: "result", subtype: "success" }, { k: "state", state: "idle" }];

test("a /clear empties the chat, and it isn't left working", async () => {
  reset();
  const c = chat();
  files.set(view(1), CLEARED.map(line).join(""));
  await c.load(cx);
  const { items, working } = c.model();
  assert.deepEqual(items, []);
  assert.equal(working, false);
});

test("a sub-agent's prompt saved as a user record isn't shown as the user's message", async () => {
  reset();
  const c = chat();
  const prompt = "Fetch https://example.com and return its title";
  files.set(view(1), [
    { k: "user", text: "read example.com" },
    { k: "assistant", id: "m1", blocks: [{ type: "tool_use", id: "toolu_a", name: "Agent", input: { description: "Fetch", prompt } }] },
    { k: "user", text: prompt },
    { k: "tool_result", id: "toolu_a", text: "Example Domain" },
    { k: "user", text: prompt },
  ].map(line).join(""));
  await c.load(cx);
  const { rows, userCount } = c.history();
  // Hidden only while its agent runs: the same words sent later are the user's own.
  assert.deepEqual(rows.filter((i) => i.kind === "user").map((i) => i.text), ["read example.com", prompt]);
  assert.equal(userCount, 2);
});

test("messages after a /clear show as usual", async () => {
  reset();
  const c = chat();
  files.set(view(1), [...CLEARED, { k: "user", text: "again" }].map(line).join(""));
  await c.load(cx);
  assert.deepEqual(c.model().items.map((i) => i.text), ["again"]);
});

test("a sent /clear stops pending once Claude Code resets", async () => {
  reset();
  const c = chat();
  files.set(view(1), BEFORE_CLEAR.map(line).join(""));
  await c.load(cx);
  c.pending = [{ text: "/clear", at: Date.now() }];
  assert.equal(c.model().working, true);
  files.set(view(1), CLEARED.map((r) => line({ ...r, at: Date.now() })).join(""));
  await c.load(cx);
  assert.deepEqual(c.pending, []);
  assert.equal(c.model().working, false);
});

test("a reset settles the pending /clear (or its alias), not another slash command", async () => {
  reset();
  const c = chat();
  files.set(view(1), BEFORE_CLEAR.map(line).join(""));
  await c.load(cx);
  const at = Date.now();
  c.pending = [{ text: "/hello-marker", at }, { text: "/new", at }];
  files.set(view(1), CLEARED.map((r) => line({ ...r, at })).join(""));
  await c.load(cx);
  assert.deepEqual(c.pending.map((p) => p.text), ["/hello-marker"]);
});

test("after a /clear the chat's record keeps the new session, in the same folder", async () => {
  reset();
  const writes = [];
  globalThis.__writeTextFile = async (path, text) => { writes.push({ path, meta: JSON.parse(text) }); files.set(path, text); };
  try {
    // The chat reads its record from its own folder, where saveMeta writes it.
    const dir = "/home/test/.local/state/herdr-chat/s1";
    const c = Object.assign(chat(), { dir, session: "s1" });
    files.set(`${dir}/meta.json`, JSON.stringify({ session: "s1", cwd: "/work/demo", tab: "t1", mode: "chat" }));
    files.set(`${dir}/view-0001.jsonl`, CLEARED.map(line).join(""));
    await c.load(cx);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].path, "/home/test/.local/state/herdr-chat/s1/meta.json");
    assert.deepEqual(writes[0].meta, { session: "s2", chat: "s1", cwd: "/work/demo", tab: "t1", mode: "chat" });
    await c.load(cx);           // nothing new to save
    assert.equal(writes.length, 1);
  } finally { delete globalThis.__writeTextFile; }
});

// A text field as Herdr's behaves (probed 2026-11-29 with a throwaway mod): replace and
// replace_with_token put text over the selection and leave the cursor after it; value() includes
// a token's text, not its label.
function composer(text, cursor = text.length) {
  const state = { text, range: { start: cursor, end: cursor }, focused: false, tokens: [] };
  const put = (s) => {
    const { start, end } = state.range;
    state.text = state.text.slice(0, start) + s + state.text.slice(end);
    state.range = { start: start + s.length, end: start + s.length };
    return start;
  };
  return {
    state,
    value: () => state.text,
    selected_range: () => state.range,
    set_value: (v) => { state.text = v; state.tokens = []; },
    set_selected_range: (r) => { state.range = r; },
    replace: (s) => { put(s); },
    replace_with_token: (token) => {
      const start = put(token.text);
      state.tokens.push({ range: { start, end: start + token.text.length }, token });
    },
    replace_range_with_token: (range, token) => {
      state.text = state.text.slice(0, range.start) + token.text + state.text.slice(range.end);
      const delta = token.text.length - (range.end - range.start);
      for (const x of state.tokens) if (x.range.start >= range.end) x.range = { start: x.range.start + delta, end: x.range.end + delta };
      state.tokens.push({ range: { start: range.start, end: range.start + token.text.length }, token });
      state.tokens.sort((a, b) => a.range.start - b.range.start);
    },
    content: () => ({ text: state.text, tokens: state.tokens.map((t) => ({ ...t })) }),
    focus: () => { state.focused = true; },
  };
}

// The same field as it behaved on macOS (2026-11-30): a dropped file showed as a chip, yet the
// message went out without its @ reference. value() leaves a token out there; content() keeps it.
function macComposer(text, cursor = text.length) {
  const f = composer(text, cursor);
  const plain = () => {
    let out = f.state.text;
    for (const { range } of [...f.state.tokens].sort((a, b) => b.range.start - a.range.start)) out = out.slice(0, range.start) + out.slice(range.end);
    return out;
  };
  return { ...f, value: plain, content: () => {
    const ranges = [...f.state.tokens].sort((a, b) => a.range.start - b.range.start);
    let shift = 0;
    return { text: plain(), tokens: ranges.map(({ range, token }) => {
      const at = range.start - shift; shift += range.end - range.start;
      return { range: { start: at, end: at }, token };
    }) };
  } };
}

test("dropped files become @ references, relative inside the chat's folder, quoted when needed", () => {
  const c = chat();
  c.input = composer("look at");
  c.dropFiles(["/work/demo/src/a.js", "/elsewhere/My File.png", '/x/a"b.txt'], cx);
  assert.equal(c.input.state.text, 'look at @src/a.js @"/elsewhere/My File.png" @/x/a"b.txt ');
  assert.equal(c.input.state.range.start, c.input.state.text.length);
  assert.ok(c.input.state.focused);
  // The chips show file names; each token covers exactly its reference in the text.
  assert.deepEqual(c.input.state.tokens.map((t) => t.token.label), ["a.js", "My File.png", 'a"b.txt']);
  for (const { range, token } of c.input.state.tokens) assert.equal(c.input.state.text.slice(range.start, range.end), token.text);
});

test("a drop lands at the cursor with spaces on both sides", () => {
  const c = chat();
  c.input = composer("before after", 6);
  c.dropFiles(["/work/demo/x.md"], cx);
  assert.equal(c.input.state.text, "before @x.md after");
  assert.equal(c.input.state.range.start, "before @x.md".length);
});

test("a folder named like the chat's folder isn't taken for it", () => {
  const c = chat();
  c.input = composer("");
  c.dropFiles(["/work/demo-two/x.md"], cx);
  assert.equal(c.input.state.text, "@/work/demo-two/x.md ");
});

test("a sent message's file references become chips, its text keeps the rest", () => {
  assert.deepEqual(splitFileRefs('see @src/a.js and @"/x/My File.png" please'), {
    files: [{ path: "src/a.js", name: "a.js" }, { path: "/x/My File.png", name: "My File.png" }],
    text: "see and please",
  });
});

test("a message that is only a reference has no text left", () => {
  assert.deepEqual(splitFileRefs("@/home/n/Shot.png "), { files: [{ path: "/home/n/Shot.png", name: "Shot.png" }], text: "" });
});

test("a quoted reference runs to the next quote, with no escapes, as Claude Code reads it", () => {
  assert.deepEqual(splitFileRefs('@"/x/my \\dir/a.txt"').files, [{ path: "/x/my \\dir/a.txt", name: "a.txt" }]);
  assert.deepEqual(splitFileRefs('@/x/a"b.txt').files, [{ path: '/x/a"b.txt', name: 'a"b.txt' }]);
});

test("e-mail addresses, @mentions and mid-word @ stay text", () => {
  for (const text of ["mail me at someone@example.com", "ask @claude about it", "a@b/c"]) {
    assert.deepEqual(splitFileRefs(text), { files: [], text });
  }
});

test("what the composer writes for a drop reads back as the same files", () => {
  const c = Object.create(Chat.prototype);
  Object.assign(c, { cwd: "/work/demo" });
  c.input = composer("");
  c.dropFiles(["/work/demo/src/a.js", "/elsewhere/My File.png", '/x/a"b.txt'], { notify() {} });
  assert.deepEqual(splitFileRefs(c.input.state.text).files.map((f) => f.path), ["src/a.js", "/elsewhere/My File.png", '/x/a"b.txt']);
});

test("one drop heard by two handlers goes in once; a new drop still goes in", () => {
  const c = Object.create(Chat.prototype);
  Object.assign(c, { cwd: "/work/demo" });
  c.input = composer("");
  const cx = { notify() {} };
  c.dropFiles(["/work/demo/a.png"], cx);
  c.dropFiles(["/work/demo/a.png"], cx);       // the wrapper's copy of the same drop
  c.dropFiles(["/work/demo/b.png"], cx);       // a different drop
  assert.equal(c.input.state.text, "@a.png @b.png ");
  c.lastDrop.at -= 1000;                       // the same file dropped again later
  c.dropFiles(["/work/demo/b.png"], cx);
  assert.equal(c.input.state.text, "@a.png @b.png @b.png ");
});

// AskUserQuestion (checked against headless Claude Code 2.1.332): answers are {question: answer},
// several picks joined with ", " in the options' order, an own answer instead of picks.
const COLOUR = { question: "Which colour?", header: "Colour", multiSelect: false, options: [{ label: "Red" }, { label: "Blue" }] };
const FRUIT = { question: "Which fruits?", header: "Fruits", multiSelect: true, options: [{ label: "Apple" }, { label: "Pear" }, { label: "Plum" }] };

test("a question's answer is the picked label", () => {
  assert.deepEqual(questionAnswers([COLOUR], [{ chosen: ["Blue"] }]), { "Which colour?": "Blue" });
});

test("several picks are joined in the options' order", () => {
  assert.deepEqual(questionAnswers([FRUIT], [{ chosen: ["Plum", "Apple"] }]), { "Which fruits?": "Apple, Plum" });
});

test("an own answer wins over picks, and unanswered questions are left out", () => {
  assert.deepEqual(questionAnswers([COLOUR, FRUIT], [{ chosen: ["Red"], other: "  Green " }, { chosen: [] }]), { "Which colour?": "Green" });
});

test("a question's answers stay with its card once answered", async () => {
  reset();
  const c = chat();
  files.set(view(1), line({ k: "permission", request: "r1", tool: "AskUserQuestion", input: { questions: [COLOUR] } })
    + line({ k: "answer", request: "r1", behavior: "allow", answers: { "Which colour?": "Blue" } }));
  await c.load(cx);
  const [card] = c.model().items;
  assert.equal(card.answer, "allow");
  assert.deepEqual(card.answers, { "Which colour?": "Blue" });
});

function sent(c) {
  const out = [];
  c.send = (obj) => { out.push(obj); };
  return out;
}

test("on a question card, digits pick and Enter sends the answers", () => {
  const c = chat();
  const out = sent(c);
  const it = { kind: "permission", tool: "AskUserQuestion", request: "r1", input: { questions: [COLOUR, FRUIT] } };
  c.cardKey(it, { key: "2" }, cx);           // Blue
  c.cardKey(it, { key: "enter" }, cx);       // next question
  c.cardKey(it, { key: "3" }, cx);           // Plum
  c.cardKey(it, { key: "1" }, cx);           // Apple
  c.cardKey(it, { key: "enter" }, cx);       // send
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].response.response, { behavior: "allow", updatedInput: { questions: [COLOUR, FRUIT], answers: { "Which colour?": "Blue", "Which fruits?": "Apple, Plum" } } });
  assert.equal(out[0].response.request_id, "r1");
});

// A text child of an h_flex keeps its one-line width and runs off the row (seen 2026-12-04 with a
// long answer): the text must sit in a box that may shrink (flex_1 + min_w(0)), where it wraps.
const LONG = "remove the updated indicator in both themes, not needed. only show an exclamation mark warning icon on the section that needs it ".repeat(2);
function wrapsText(row, text) {
  const box = row.kids.find((k) => typeof k === "object" && k.kids?.includes(text));
  assert.ok(box, "the text sits in its own box, not straight in the row");
  assert.ok(box.calls.some(([k]) => k === "flex_1"), "the box takes the row's free width");
  assert.ok(box.calls.some(([k, v]) => k === "min_w" && v === 0), "the box may shrink below the text's width");
}

test("a long answer on an answered question card wraps", () => {
  const it = { kind: "permission", tool: "AskUserQuestion", request: "r1", input: { questions: [COLOUR] }, answer: "allow", answers: { "Which colour?": LONG } };
  wrapsText(chat().questionCard(it, "q", {}), `Answered: ${LONG}`);
});

test("a long label on a finished card (plan, permission) wraps", () => {
  wrapsText(chat().done({}, "d", true, `Allowed: ${LONG}`), `Allowed: ${LONG}`);
});

test("Enter doesn't send a question card with an unanswered question", () => {
  const c = chat();
  const out = sent(c);
  const it = { kind: "permission", tool: "AskUserQuestion", request: "r1", input: { questions: [COLOUR] } };
  c.cardKey(it, { key: "enter" }, cx);
  c.cardKey(it, { key: "9" }, cx);           // no such option
  c.cardKey(it, { key: "enter" }, cx);
  assert.equal(out.length, 0);
});

test("on a permission card, 1 allows, 2 allows for the chat, 3 declines", () => {
  for (const [key, want] of [["1", { behavior: "allow", always: false }], ["2", { behavior: "allow", always: true }], ["3", { behavior: "deny" }]]) {
    const c = chat();
    const out = sent(c);
    const it = { kind: "permission", tool: "Bash", request: "p1", input: { command: "ls" }, suggestions: [{ type: "addRules" }] };
    c.cardKey(it, { key }, cx);
    const r = out[0].response.response;
    assert.equal(r.behavior, want.behavior);
    if (want.behavior === "allow") assert.equal(Boolean(r.updatedPermissions), want.always);
  }
});

test("Enter stays on an unanswered question", () => {
  const c = chat();
  const out = sent(c);
  const it = { kind: "permission", tool: "AskUserQuestion", request: "r1", input: { questions: [COLOUR, FRUIT] } };
  c.cardKey(it, { key: "enter" }, cx);
  assert.equal(c.questionState(it).step, 0);
  assert.equal(out.length, 0);
});

test("a second pick replaces the first on a one-answer question", () => {
  const c = chat();
  const out = sent(c);
  const it = { kind: "permission", tool: "AskUserQuestion", request: "r1", input: { questions: [COLOUR] } };
  c.cardKey(it, { key: "1" }, cx);
  c.cardKey(it, { key: "2" }, cx);
  c.cardKey(it, { key: "enter" }, cx);
  assert.deepEqual(out[0].response.response.updatedInput.answers, { "Which colour?": "Blue" });
});

// Models as the bridge writes them from Claude Code's initialize answer (models.json).
const MODELS = [
  { value: "default", resolved: "claude-opus-5-5", label: "Default (recommended)", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { value: "opus", resolved: "claude-opus-5-5", label: "Opus 5.5", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { value: "sonnet", resolved: "claude-sonnet-5-5", label: "Sonnet 5.5", efforts: ["low", "medium", "high"] },
  { value: "claude-opus-4-6", resolved: "claude-opus-4-6", label: "Opus 4.6", efforts: ["low", "high"] },
];

test("the model button names the model in use and its effort", () => {
  assert.equal(modelLabel(MODELS, "claude-opus-5-5", "high"), "Opus 5.5 · High");
  assert.equal(modelLabel(MODELS, "claude-sonnet-5-5", "xhigh"), "Sonnet 5.5 · Extra high");
  assert.equal(modelLabel(MODELS, "claude-sonnet-5-5", null), "Sonnet 5.5");
  assert.equal(modelLabel(MODELS, "claude-something-new", "low"), "claude-something-new · Low");
  assert.equal(modelLabel([], null, null), "Model");
});

test("the menu lists the short names, and the model in use when it isn't one", () => {
  assert.deepEqual(menuModels(MODELS, "claude-opus-5-5").map((m) => m.value), ["default", "opus", "sonnet"]);
  assert.deepEqual(menuModels(MODELS, "claude-opus-4-6").map((m) => m.value), ["default", "opus", "sonnet", "claude-opus-4-6"]);
});

test("model and effort come from the records, the latest winning", async () => {
  reset();
  const c = chat();
  files.set(view(1), line({ k: "effort", effort: "high" }) + line({ k: "init", model: "claude-opus-5-5" })
    + line({ k: "model", model: "claude-sonnet-5-5" }) + line({ k: "effort", effort: "low" }) + line({ k: "init", model: "claude-sonnet-5-5" }));
  await c.load(cx);
  c.model();
  assert.equal(c.currentModel, "claude-sonnet-5-5");
  assert.equal(c.currentEffort, "low");
});

// A resumed chat's start record comes before Claude Code's new lists (0.2-0.7 s): until then the
// files still hold the run before's.
for (const [file, key] of [["models.json", "models"], ["commands.json", "commands"]]) {
  test(`a resumed chat takes the new ${file} when it comes, after the start record`, async () => {
    reset();
    const c = chat();
    const path = `${c.dir}/${file}`, start = line({ k: "bridge", event: "start" });
    const before = [{ name: "old", value: "old", label: "Old" }], after = [{ name: "new", value: "new", label: "New" }];
    files.set(path, JSON.stringify(before));
    files.set(view(1), start);
    await c.load(cx);
    assert.deepEqual(c[key], before);
    files.set(view(1), start + start);
    await c.load(cx);
    assert.deepEqual(c[key], before);
    files.set(path, JSON.stringify(after));
    await c.load(cx);
    assert.deepEqual(c[key], after);
  });

  test(`a missing, empty or broken ${file} leaves the last list`, async () => {
    reset();
    const c = chat();
    const path = `${c.dir}/${file}`, list = [{ name: "a", value: "a", label: "A" }];
    files.set(path, JSON.stringify(list));
    await c.load(cx);
    for (const text of ["", "[]", "[{", "null"]) {
      files.set(path, text);
      await c.load(cx);
      assert.deepEqual(c[key], list);
    }
    files.delete(path);
    await c.load(cx);
    assert.deepEqual(c[key], list);
  });
}

test("choosing a model or effort asks Claude Code and shows it at once", async () => {
  reset();
  const c = chat();
  files.set(view(1), line({ k: "init", model: "claude-opus-5-5" }));
  await c.load(cx);
  const out = sent(c);
  c.models = MODELS;
  c.setModel(MODELS[2], cx);
  c.setEffort("low", cx);
  assert.deepEqual(out.map((o) => o.request), [{ subtype: "set_model", model: "sonnet" },
    { subtype: "apply_flag_settings", settings: { effortLevel: "low" } }]);
  c.model();
  assert.equal(c.currentModel, "claude-sonnet-5-5");
  assert.equal(c.currentEffort, "low");
  // Once Claude Code's answer is in the records, they speak again.
  files.set(view(1), line({ k: "init", model: "claude-opus-5-5" }) + line({ k: "model", model: "claude-sonnet-5-5" }) + line({ k: "effort", effort: "low" }));
  await c.load(cx);
  c.model();
  assert.equal(c.pendingModel ?? null, null);
  assert.equal(c.pendingEffort ?? null, null);
});

// Claude's replies split into prose, code and tables (Herdr's TextView draws code and tables
// plainly, so the chat draws those itself).
test("prose, a code block and a table come apart in order", () => {
  const text = "Intro text.\n\n```js\nconst a = 1;\n  indented();\n```\n\nThen a table:\n\n| Name | Size |\n|------|-----:|\n| a.js | 10 |\n| b \\| c | 20 |\n\nThe end.";
  assert.deepEqual(splitBlocks(text), [
    { type: "md", text: "Intro text.\n" },
    { type: "code", lang: "js", text: "const a = 1;\n  indented();", open: false },
    { type: "md", text: "\nThen a table:\n" },
    { type: "table", rows: [["Name", "Size"], ["a.js", "10"], ["b | c", "20"]], align: [null, "right"] },
    { type: "md", text: "\nThe end." },
  ]);
});

test("a code block still streaming (no closing fence yet) runs to the end", () => {
  assert.deepEqual(splitBlocks("Look:\n```python\nprint(1)\nprint(2"), [
    { type: "md", text: "Look:" },
    { type: "code", lang: "python", text: "print(1)\nprint(2", open: true },
  ]);
});

test("a fence closes only with a fence of its kind at least as long", () => {
  assert.deepEqual(splitBlocks("````md\n```js\ninner\n```\n````"), [
    { type: "code", lang: "md", text: "```js\ninner\n```", open: false },
  ]);
  assert.deepEqual(splitBlocks("~~~\na\n```\n~~~"), [{ type: "code", lang: "", text: "a\n```", open: false }]);
});

test("pipes without a separator row stay prose", () => {
  assert.deepEqual(splitBlocks("a | b\nc | d"), [{ type: "md", text: "a | b\nc | d" }]);
});

test("a table without outer pipes is a table too", () => {
  assert.deepEqual(splitBlocks("x | y\n--|--\n1 | 2"), [{ type: "table", rows: [["x", "y"], ["1", "2"]], align: [null, null] }]);
});

test("plain text is one prose block", () => {
  assert.deepEqual(splitBlocks("Just **text**."), [{ type: "md", text: "Just **text**." }]);
  assert.deepEqual(splitBlocks(""), []);
});

// Since you left: what happened while the chat's tab wasn't shown (5 minutes or more).
const ROWS = [
  { kind: "user", text: "fix it" },
  { kind: "text", text: "On it." },
  { kind: "tool", name: "Edit", input: { file_path: "/w/src/a.js" } },
  { kind: "tool", name: "Bash", input: { command: "npm test" } },
  { kind: "tool", name: "Write", input: { file_path: "/w/README.md" } },
  { kind: "tool", name: "Edit", input: { file_path: "/w/src/a.js" } },
  { kind: "text", text: "Done." },
];

test("the summary counts Claude's messages, files edited once each, and commands", () => {
  assert.deepEqual(sinceFacts(ROWS, 1), { messages: 2, files: ["a.js", "README.md"], commands: 1 });
  assert.deepEqual(sinceFacts(ROWS, 7), { messages: 0, files: [], commands: 0 });
});

test("time away reads as minutes, hours or days", () => {
  assert.equal(awayText(5 * 60e3), "5 min");
  assert.equal(awayText(125 * 60e3), "2 h 5 min");
  assert.equal(awayText(3 * 3600e3), "3 h");
  assert.equal(awayText(50 * 3600e3), "2 days");
});

test("coming back after 5 minutes with new rows brings the card; a short look away doesn't", () => {
  const c = chat();
  const t0 = 1_000_000;
  c.noteShown(true, t0, 3);
  c.noteShown(false, t0 + 1000, 3);
  c.noteShown(true, t0 + 1000 + 4 * 60e3, 6);          // 4 minutes: no card
  assert.equal(c.since ?? null, null);
  c.noteShown(false, t0 + 10 * 60e3, 6);
  c.noteShown(true, t0 + 20 * 60e3, 9);                // 10 minutes, 3 new rows
  assert.deepEqual(c.since, { away: 10 * 60e3, from: 6, jumped: false });
});

test("coming back to nothing new brings no card", () => {
  const c = chat();
  c.noteShown(true, 0, 4);
  c.noteShown(false, 1000, 4);
  c.noteShown(true, 1000 + 30 * 60e3, 4);
  assert.equal(c.since ?? null, null);
});

test("time away counts from the first check that found the tab hidden", () => {
  const c = chat();
  c.noteShown(true, 0, 2);
  for (let t = 2000; t <= 10 * 60e3; t += 2000) c.noteShown(false, t, 2 + Math.floor(t / 60e3));
  c.noteShown(true, 10 * 60e3 + 2000, 12);
  assert.deepEqual(c.since, { away: 10 * 60e3, from: 2, jumped: false });
});

// Since you left: where the marker goes, and how far the jump goes back.
const talk = (n) => Array.from({ length: n }, (_, i) => (i % 2 ? { kind: "text", text: `r${i}` } : { kind: "user", text: `q${i}` }));
const bash = (id) => ({ kind: "tool", id, name: "Bash", input: {}, result: {} });
const read = (id) => ({ kind: "tool", id, name: "Read", input: {}, result: {} });

test("the marker goes before the first drawn row with something new", () => {
  assert.equal(sinceRow(talk(4), 2, false), 2);
  // Steps from before and after leaving fold into one run: the marker goes before the run.
  const items = [{ kind: "user", text: "go" }, bash("1"), read("2"), bash("3"), read("4"), { kind: "text", text: "done" }];
  assert.equal(sinceRow(items, 3, false), 1);
  // Only the reply is new: the marker goes after the run.
  assert.equal(sinceRow(items, 5, false), 2);
  assert.equal(sinceRow(items, 6, false), -1);
});

test("the jump shows the new rows and one read row above them, not 40", () => {
  assert.equal(sinceShown([...talk(100), ...talk(3)], 100, false), 4);
  // Counted in drawn rows: four tool calls after leaving are one run.
  assert.equal(sinceShown([...talk(100), bash("a"), read("b"), bash("c"), read("d")], 100, false), 2);
});

test("jumping shows from the row before the marker; the marker stays, the pill goes", () => {
  const c = chat();
  const items = [...talk(100), ...talk(3)];
  c.model = () => ({ items, working: false });
  c.scroll = { scroll_to_item() {} };
  c.since = { away: 10 * 60e3, from: 100 };
  c.jumpToSince(cx);
  assert.equal(c.shown, 4);
  assert.equal(c.stick, false);
  assert.equal(c.since?.jumped, true);
});

test("sending anything takes the pill and the marker away", () => {
  const away = () => ({ away: 10 * 60e3, from: 2 });
  const scx = { notify() {}, spawn() {} };
  for (const text of ["hello", "!ls", "/fork"]) {
    const c = chat();
    c.meta = { backend: "claude" };
    c.history = () => ({ shellOk: true, rows: [] });
    c.send = async () => {};
    c.since = away();
    c.input = composer(text);
    c.submit(scx);
    assert.equal(c.since ?? null, null, text);
  }
});

test("a message sent before the 2-second check saw the tab again brings no card after it", () => {
  const c = chat();
  c.send = async () => {};
  c.noteShown(true, 0, 3);
  c.noteShown(false, 1000, 3);
  c.input = composer("back, and replying at once");
  c.submit(cx);
  c.noteShown(true, 1000 + 10 * 60e3, 6);
  assert.equal(c.since ?? null, null);
});

test("a message that couldn't be handed over comes back into the composer", async () => {
  const c = chat();
  c.input = composer("please fix the tests");
  c.send = () => Promise.reject(new Error("disk full"));
  c.submit(cx);
  assert.equal(c.input.state.text, "");          // cleared at once, as on success
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(c.input.state.text, "please fix the tests");
  assert.deepEqual(c.pending, []);
});

test("a message whose write never ends comes back into the composer after the limit", async () => {
  // 2026-12-10: Herdr's write hung, so the message showed as sent with "Thinking…" for good.
  const c = chat();
  const timers = [];
  const tcx = { notify() {}, timer: { after: (ms, f) => timers.push([ms, f]) } };
  const notes = [];
  globalThis.__notify = (n) => notes.push(n);
  try {
    c.input = composer("what next?");
    c.send = () => new Promise(() => {});
    c.submit(tcx);
    assert.equal(c.pending.length, 1);
    assert.deepEqual(timers.map(([ms]) => ms), [5000]);
    timers[0][1](tcx);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(c.input.state.text, "what next?");
    assert.deepEqual(c.pending, []);
    assert.equal(notes[0]?.title, "Message not sent");
  } finally { delete globalThis.__notify; }
});

test("a ! command whose write never ends comes back into the composer after the limit", async () => {
  const c = chat();
  const timers = [];
  const tcx = { notify() {}, timer: { after: (ms, f) => timers.push([ms, f]) } };
  c.history = () => ({ shellOk: true });
  c.input = composer("");
  c.send = () => new Promise(() => {});
  c.input.state.text = "!ls";
  c.runShell("ls", tcx);
  timers[0][1](tcx);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(c.input.state.text, "!ls");
});

test("a write that ends in time is not undone by the limit", async () => {
  let fire;
  const tcx = { timer: { after: (_ms, f) => { fire = f; } } };
  const done = handedOver(Promise.resolve("ok"), tcx);
  assert.equal(await done, "ok");
  fire(tcx); // the limit passing afterwards changes nothing
  assert.equal(await done, "ok");
});

test("text typed meanwhile stays after the returned message", async () => {
  const c = chat();
  c.input = composer("first");
  let fail;
  c.send = () => new Promise((_, reject) => { fail = reject; });
  c.submit(cx);
  c.input.state.text = "second";
  fail(new Error("no"));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(c.input.state.text, "first\nsecond");
});

test("a new waiting card fades in: drawn clear first, then shown", async () => {
  reset();
  const c = chat();
  const timers = [];
  const tcx = { notify() {}, timer: { after: (ms, f) => timers.push([ms, f]) } };
  files.set(view(1), line({ k: "permission", request: "p1", tool: "Bash", input: { command: "ls" } }));
  await c.load(tcx);
  assert.equal(c.appeared?.has("p1") ?? false, false);
  assert.equal(timers.length, 1);
  timers[0][1](tcx);
  assert.equal(c.appeared.has("p1"), true);
});

test("a table's separator row sets each column's alignment", () => {
  const [table] = splitBlocks("| a | b | c | d |\n|:--|--:|:-:|---|\n| 1 | 2 | 3 | 4 |");
  assert.deepEqual(table.align, ["left", "right", "center", null]);
});

// Usage windows (usage.json from Claude Code's rate_limit_event).
const NOW = Date.UTC(2026, 10, 30, 10, 0) ;
const USAGE = { five_hour: { used: 0.81, resets: NOW / 1000 + 3600, status: "allowed" },
                seven_day: { used: 0.53, resets: NOW / 1000 + 4 * 86400, status: "allowed" } };

test("the usage line shows each window's share used", () => {
  assert.equal(usageLine(USAGE, NOW).text, "5h 81% · 7d 53%");
  assert.equal(usageLine(USAGE, NOW).warn, false);
});

test("a window at 90% or flagged by Claude Code warns", () => {
  assert.equal(usageLine({ ...USAGE, five_hour: { ...USAGE.five_hour, used: 0.9 } }, NOW).warn, true);
  assert.equal(usageLine({ ...USAGE, seven_day: { ...USAGE.seven_day, status: "allowed_warning" } }, NOW).warn, true);
});

test("a window past its reset time counts as fresh", () => {
  const old = { ...USAGE, five_hour: { used: 1, resets: NOW / 1000 - 60, status: "rejected" } };
  assert.equal(usageLine(old, NOW).text, "5h 0% · 7d 53%");
  assert.equal(usageLine(old, NOW).warn, false);
});

test("the tooltip says when each window resets", () => {
  const tip = usageLine(USAGE, NOW).tip;
  assert.match(tip, /^5-hour window: 81% used, resets in 1 h\n7-day window: 53% used, resets in 4 days$/);
});

test("no usage, no line", () => {
  assert.equal(usageLine(null, NOW), null);
  assert.equal(usageLine({}, NOW), null);
});

// Pasting files and images (Cmd+V / Ctrl+V with no text on the clipboard).
async function pasteWith(platform, answer) {
  const calls = [];
  globalThis.__window = { platform };
  globalThis.__exec = async (cmd, args) => { calls.push([cmd, ...(args ?? [])]); return answer(cmd, args ?? []); };
  const c = chat();
  c.input = composer("");
  try { await c.pasteFiles(cx); } finally { delete globalThis.__exec; delete globalThis.__window; }
  return { c, calls };
}

test("on macOS, files copied in Finder paste as references", async () => {
  const { c, calls } = await pasteWith("macos", () => ({ code: 0, stdout: JSON.stringify({ files: ["/Users/n/a b.png", "/Users/n/c.txt"] }) }));
  // The pasted/ folder is made first (for an image), then osascript reads the clipboard.
  const osa = calls.find(([cmd]) => cmd === "osascript");
  assert.deepEqual(osa.slice(1, 3), ["-l", "JavaScript"]);
  assert.equal(c.input.state.text, '@"/Users/n/a b.png" @/Users/n/c.txt ');
});

test("on macOS, an image alone is saved in the chat's folder and pasted as a reference", async () => {
  let out;
  const { c, calls } = await pasteWith("macos", (cmd, args) => {
    if (cmd === "osascript") { out = args.at(-1); return { code: 0, stdout: JSON.stringify({ image: out }) }; }
    return { code: 0, stdout: "" };
  });
  assert.ok(out.startsWith(`${DIR}/pasted/`) && out.endsWith(".png"), out);
  assert.equal(c.input.state.text, `@${out} `);
  assert.ok(calls.some(([cmd, ...a]) => cmd === "mkdir" && a.includes(`${DIR}/pasted`)));
});

test("on macOS, nothing usable pastes nothing", async () => {
  const { c } = await pasteWith("macos", () => ({ code: 0, stdout: "{}" }));
  assert.equal(c.input.state.text, "");
});

test("on Linux, pasting still asks wl-paste", async () => {
  const { c, calls } = await pasteWith("linux", (cmd, args) =>
    args.includes("--list-types") ? { code: 0, stdout: "text/uri-list\n" } : { code: 0, stdout: "file:///home/n/My%20File.png\r\n" });
  assert.equal(calls[0][0], "wl-paste");
  assert.equal(c.input.state.text, '@"/home/n/My File.png" ');
});

// Switching a Claude Code tab to a chat changes the view, never the session: the chat continues
// the session the tab's Claude Code runs. Herdr's terminal runs a login shell (hc get: its pid);
// Claude Code is a process under it and writes ~/.claude/sessions/<pid>.json (2.1.332).
// Before (2026-11-30): the folder's most recent session, so a new tab in ~/Claude/Repos (no
// sessions there yet) failed, and one in a folder with older sessions continued someone else's.
const PS = "  1687 75019\n  2017  1687\n  2018  2017\n  9999     1\n";
function tabWorld({ sessionId = "b04a-session", cwd = "/a/b", saved = true } = {}) {
  files.set("/home/test/.claude/sessions/2017.json", JSON.stringify({ pid: 2017, sessionId, cwd, kind: "interactive" }));
  globalThis.__hc = async (args) => (args[0] === "get" && args[1] === "t13"
    ? { code: 0, stdout: JSON.stringify({ address: "t13", pid: 1687, argv: ["/bin/zsh", "-l"] }) } : { code: 1, stdout: "" });
  globalThis.__exec = async (cmd, args) => {
    if (cmd === "ps") return { code: 0, stdout: PS };
    if (cmd === "test") return { code: saved && args.at(-1) === `/home/test/.claude/projects/${cwd.replace(/[^A-Za-z0-9]/g, "-")}/${sessionId}.jsonl` ? 0 : 1, stdout: "" };
    throw new Error(`unexpected ${cmd}`);
  };
}
function leaveWorld() {
  files.delete("/home/test/.claude/sessions/2017.json");
  globalThis.__hc = undefined; globalThis.__exec = undefined;
}

test("the chat continues the session the tab's Claude Code runs, in its folder", async () => {
  tabWorld({ sessionId: "b04a-session", cwd: "/Users/n/Claude" });
  try {
    assert.deepEqual(await sessionFor("t13", "an-older-chat"), { session: "b04a-session", cwd: "/Users/n/Claude", resume: true });
  } finally { leaveWorld(); }
});

test("a tab whose terminal runs Claude Code itself (no shell) continues its session", async () => {
  // An automation started `claude …` as the terminal's own process (Herdr's "Email Triage",
  // 2026-12-02): the record is the terminal's pid, not a child's. The switch refused the tab.
  files.set("/home/test/.claude/sessions/1687.json", JSON.stringify({ pid: 1687, sessionId: "auto-1", cwd: "/a/b", kind: "interactive" }));
  globalThis.__hc = async (args) => (args[0] === "get" && args[1] === "t13"
    ? { code: 0, stdout: JSON.stringify({ address: "t13", pid: 1687, argv: ["claude", "--model", "sonnet"] }) } : { code: 1, stdout: "" });
  globalThis.__exec = async (cmd) => {
    if (cmd === "ps") return { code: 0, stdout: "  1687 75019 claude\n  1700  1687 Python\n" };
    if (cmd === "test") return { code: 0, stdout: "" };
    throw new Error(`unexpected ${cmd}`);
  };
  try {
    assert.deepEqual(await sessionFor("t13", null), { session: "auto-1", cwd: "/a/b", resume: true });
  } finally {
    files.delete("/home/test/.claude/sessions/1687.json");
    globalThis.__hc = undefined; globalThis.__exec = undefined;
  }
});

test("a session with nothing saved yet keeps its id and starts empty", async () => {
  tabWorld({ sessionId: "fresh-1", cwd: "/Users/n/Claude/Repos", saved: false });
  try {
    assert.deepEqual(await sessionFor("t13", null), { session: "fresh-1", cwd: "/Users/n/Claude/Repos", resume: false });
  } finally { leaveWorld(); }
});

test("without Claude Code's record, a tab that was a chat keeps its chat's session", async () => {
  tabWorld();
  files.delete("/home/test/.claude/sessions/2017.json");
  try {
    assert.deepEqual(await sessionFor("t13", "known-session"), { session: "known-session", cwd: null, resume: true });
  } finally { leaveWorld(); }
});

test("a tab whose session can't be told is refused, not given another session", async () => {
  tabWorld();
  files.delete("/home/test/.claude/sessions/2017.json");
  try {
    await assert.rejects(sessionFor("t13", null), /Couldn't tell which Claude Code session/);
  } finally { leaveWorld(); }
});

test("a dropped file goes out with the message where value() leaves its token out (macOS)", () => {
  const c = chat();
  let sent = null;
  c.send = (obj) => { sent = obj; return Promise.resolve(); };
  c.input = macComposer("");
  c.dropFiles(["/Users/n/Desktop/Screenshot 2026-11-30 at 09.13.00.png"], cx);
  c.input.replace("are these icons correct?");
  assert.equal(c.input.value().trim(), "are these icons correct?"); // what went out before
  c.submit(cx);
  assert.equal(sent.message.content, '@"/Users/n/Desktop/Screenshot 2026-11-30 at 09.13.00.png" are these icons correct?');
});

test("where value() has the token's text already, it isn't doubled (Linux)", () => {
  const c = chat();
  let sent = null;
  c.send = (obj) => { sent = obj; return Promise.resolve(); };
  c.input = composer("see");
  c.dropFiles(["/work/x.png"], cx);
  c.submit(cx);
  assert.equal(sent.message.content, "see @/work/x.png");
});

// Logseq block references, ((uuid)), as Logseq's "Copy block ref" writes them. Display only: the
// message keeps ((uuid)) for Claude; the chat shows the block, children included, from Logseq's
// local API (logseq.Editor.getBlock with includeChildren, 2026-11-30, Logseq on 127.0.0.1:12315).
const U1 = "6750a1b2-0c3d-4e5f-8a9b-0123456789ab", U2 = "6750a1b2-0c3d-4e5f-8a9b-ba9876543210";

// In a sent message, a block reference shows where it was written, as the composer's chip does:
// a link with the block's text, which the bubble highlights (TextView.highlight_range on the link's
// source). Before (2026-11-30): a card above the bubble and an empty "()" left where it was.
test("a message's block references become highlighted links in place", () => {
  const blocks = new Map([[U1, { state: "ok", title: "Returning readers fell [by] 20%" }], [U2, { state: "loading" }]]);
  const { markdown, spans } = chipMarkdown(`the notes (((${U1}))) and ((${U2}))`, blocks);
  assert.equal(markdown, `the notes ([Returning readers fell \\[by\\] 20%](logseq-block:${U1})) and [Logseq block…](logseq-block:${U2})`);
  assert.deepEqual(spans.map((x) => [markdown.slice(x.start, x.end), x.uuid]),
    [[`[Returning readers fell \\[by\\] 20%](logseq-block:${U1})`, U1], [`[Logseq block…](logseq-block:${U2})`, U2]]);
});

test("a block that couldn't be fetched shows its reference as written", () => {
  const { markdown, spans } = chipMarkdown(`see ((${U1}))`, new Map([[U1, { state: "error", error: "Logseq isn't running" }]]));
  assert.equal(markdown, `see [((${U1}))](logseq-block:${U1})`);
  assert.equal(spans.length, 1);
  assert.deepEqual(chipMarkdown("no refs here", new Map()), { markdown: "no refs here", spans: [] });
});

test("a block's outline drops property lines and nests its children", () => {
  const block = { content: "Speaker notes\ncollapsed:: true\nid:: 6750a1b2-0c3d-4e5f-8a9b-0123456789ab", children: [
    { content: "First point\nsecond line", children: [{ content: "detail", children: [] }] },
    { content: "Second point", children: [] }] };
  assert.equal(blockOutline(block), "Speaker notes\n\n- First point\n  second line\n  - detail\n- Second point");
});

function logseqWorld(answers) {
  const asked = [];
  globalThis.__exec = async (cmd, args) => {
    assert.equal(cmd, "sh");
    const req = JSON.parse(args.at(-1));
    asked.push(req);
    assert.ok(!args.join(" ").match(/Bearer [^%]/), "the token never goes on the command line");
    const a = answers[req.method];
    return typeof a === "function" ? a(req) : a;
  };
  return asked;
}

test("a block is fetched with its children and its page's name, once", async () => {
  const asked = logseqWorld({
    "logseq.Editor.getBlock": { code: 0, stdout: JSON.stringify({ content: "Hello", page: { id: 7 }, children: [] }) },
    "logseq.Editor.getPage": { code: 0, stdout: JSON.stringify({ originalName: "Nov 30th, 2026" }) },
  });
  try {
    const c = chat();
    const first = c.logseqBlock(U1, cx);
    assert.equal(first.state, "loading");
    await first.done;
    const got = c.logseqBlock(U1, cx);
    assert.deepEqual({ state: got.state, page: got.page, outline: got.outline }, { state: "ok", page: "Nov 30th, 2026", outline: "Hello" });
    assert.deepEqual(asked.map((r) => r.method), ["logseq.Editor.getBlock", "logseq.Editor.getPage"]);
    assert.deepEqual(asked[0].args, [U1, { includeChildren: true }]);
  } finally { globalThis.__exec = undefined; }
});

test("Logseq closed, no token, a refused token or an unknown block each say why", async () => {
  const cases = [
    [{ code: 7, stdout: "", stderr: "curl: (7) Failed to connect" }, /isn't running|API server/],
    [{ code: 3, stdout: "", stderr: "no-token" }, /token/],
    [{ code: 22, stdout: "", stderr: "curl: (22) The requested URL returned error: 401" }, /refused/],
    [{ code: 0, stdout: "null" }, /not found/],
  ];
  try {
    for (const [answer, why] of cases) {
      logseqWorld({ "logseq.Editor.getBlock": answer });
      const c = chat();
      await c.logseqBlock(U1, cx).done;
      const got = c.logseqBlock(U1, cx);
      assert.equal(got.state, "error");
      assert.match(got.error, why);
    }
  } finally { globalThis.__exec = undefined; }
});

test("a pasted block reference becomes a chip and is still sent as the reference", async () => {
  logseqWorld({
    "logseq.Editor.getBlock": { code: 0, stdout: JSON.stringify({ content: "Plan the **EOY** email for [[Donors]], with a\nsecond line well past forty-eight characters\nid:: x",
      page: { id: 1 }, children: [{ content: "a child, not in the chip", children: [] }] }) },
    "logseq.Editor.getPage": { code: 0, stdout: JSON.stringify({ originalName: "EOY" }) },
  });
  try {
    const c = chat();
    let sent = null;
    c.send = (obj) => { sent = obj; return Promise.resolve(); };
    c.input = composer("");
    c.input.replace(`look at ((${U1})) please`);
    await c.blockRefsToChips(cx);
    const chips = c.input.state.tokens.map((x) => x.token);
    // The chip has the block's own text in full, on one line, without Markdown or its children.
    assert.deepEqual(chips.map((x) => [x.text, x.label]),
      [[`((${U1}))`, "Plan the EOY email for Donors, with a second line well past forty-eight characters"]]);
    assert.ok(chips[0].id.startsWith("logseq-"));
    await c.blockRefsToChips(cx); // nothing new to turn into a chip
    assert.equal(c.input.state.tokens.length, 1);
    c.submit(cx);
    assert.equal(sent.message.content, `look at ((${U1})) please`);
  } finally { globalThis.__exec = undefined; }
});

test("plain text drops Markdown and Logseq markup but keeps the words", () => {
  assert.equal(plainText("## **Bold** and *it* and __u__ and ~~gone~~ and `code`"), "Bold and it and u and gone and code");
  assert.equal(plainText("[[Page name]] [label](https://x.y) #tag #[[two words]] ==mark=="), "Page name label tag two words mark");
  assert.equal(plainText("TODO call\n  back   later"), "TODO call back later");
});

// Dragging macOS's screenshot preview hands over a file in a protected temporary folder that is
// deleted soon after; Claude Code couldn't read it (2026-11-30). Such a drop is copied into the
// chat's folder first, as a pasted image is, and the copy goes into the message.
test("a dropped screenshot preview is copied into the chat's folder first", async () => {
  const tmp = "/var/folders/61/x/T/TemporaryItems/NSIRD_screencaptureui_NrSneD/Screenshot 2026-11-30 at 10.52.33.png";
  const calls = [];
  globalThis.__exec = async (cmd, args) => { calls.push([cmd, ...args]); return { code: 0, stdout: "" }; };
  try {
    const c = chat();
    c.input = composer("");
    await c.dropFiles([tmp, "/work/demo/b.png"], cx);
    const copy = calls.find(([cmd]) => cmd === "cp");
    assert.ok(copy, "copied");
    const dest = copy.at(-1);
    assert.ok(dest.startsWith(`${DIR}/pasted/`) && dest.endsWith("Screenshot 2026-11-30 at 10.52.33.png"), dest);
    assert.equal(copy.at(-2), tmp);
    assert.equal(c.input.state.text, `@"${dest}" @b.png `);
  } finally { globalThis.__exec = undefined; }
});

// The composer's chip didn't stop at the end of its line with a long block (2026-11-30: a width cap
// on the chip didn't hold in Herdr's field), so the label itself is cut to what fits: about 7 px a
// character at the chip's 13.5 px text, after its bullet and padding; 60 characters when the
// field reports no width.
test("a chip's label is cut to the width left on its line", () => {
  const long = "Two moments stand out: a lasting step down in the week of 20 July, and the Google News tab collapsing";
  assert.equal(fitLabel("short", 300), "short");
  const cut = fitLabel(long, 300);
  assert.ok(cut.endsWith("…") && cut.length <= Math.floor((300 - 28) / 7.5), cut);
  assert.ok(long.startsWith(cut.slice(0, -1).trimEnd()));
  assert.equal(fitLabel(long, undefined).length, 60);
  assert.equal(fitLabel(long, 10), "…");
});

// Turn state (system/session_state_changed, recorded by the bridge as {k:"state"}).
test("with session states, a result alone doesn't end working; idle does", async () => {
  reset();
  const c = chat();
  files.set(view(1), line({ k: "bridge", event: "start" }) + line({ k: "state", state: "running" })
    + line({ k: "user", text: "hi" }) + line({ k: "result", subtype: "success" }));
  await c.load(cx);
  assert.equal(c.model().working, true);                 // a queued turn may follow
  files.set(view(1), line({ k: "bridge", event: "start" }) + line({ k: "state", state: "running" })
    + line({ k: "user", text: "hi" }) + line({ k: "result", subtype: "success" }) + line({ k: "state", state: "idle" }));
  await c.load(cx);
  assert.equal(c.model().working, false);
});

test("without session states (older bridges), the result ends working as before", async () => {
  reset();
  const c = chat();
  files.set(view(1), line({ k: "bridge", event: "start" }) + line({ k: "user", text: "hi" }) + line({ k: "result", subtype: "success" }));
  await c.load(cx);
  assert.equal(c.model().working, false);
});

// Herdr rebuilds its keymap whenever keys.json is written and drops every mod's bindings
// (ChmaraX/herdr-chat's finding); the chat binds again once per change of keys.json's text.
test("the keys are bound again once per change of keys.json, by one chat", () => {
  delete globalThis.__herdrChatKeysText5;
  const a = chat(), b = chat();
  assert.equal(a.claimKeys('{"a":1}'), true);    // first look: bind
  assert.equal(b.claimKeys('{"a":1}'), false);   // same text: another chat leaves it
  assert.equal(b.claimKeys('{"a":2}'), true);    // keys.json changed: bind again
  assert.equal(a.claimKeys('{"a":2}'), false);
});

test("binding asks Herdr once for the whole set", () => {
  const calls = [];
  const c = chat();
  assert.equal(c.bindKeys({ bind_keys: (list) => { calls.push(list); } }), true);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].some((k) => k.keystroke === "shift-tab" && k.context === "HerdrChat"));
  assert.ok(calls[0].some((k) => k.keystroke === "escape" && k.context === "HerdrChatSlash > Input"));
  assert.equal(c.bindKeys({ bind_keys: () => { throw new Error("bad chord"); } }), false);
});

// Permission suggestions as Claude Code 2.1.332 sends them for `touch marker.txt` (2026-11-30):
// a rule saved to the project's local settings, the folder, and a switch to Accept edits.
const SUGGESTIONS = [
  { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "touch marker.txt" }], behavior: "allow", destination: "localSettings" },
  { type: "addDirectories", directories: ["/w/proj"], destination: "session" },
  { type: "setMode", mode: "acceptEdits", destination: "session" },
];

test("allowing for this chat keeps only rules and folders, scoped to the session", () => {
  assert.deepEqual(chatRules(SUGGESTIONS), [
    { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "touch marker.txt" }], behavior: "allow", destination: "session" },
    { type: "addDirectories", directories: ["/w/proj"], destination: "session" },
  ]);
  assert.deepEqual(chatRules([{ type: "setMode", mode: "acceptEdits", destination: "session" }]), []);
  assert.deepEqual(chatRules(undefined), []);
});

test("the rule reads as Claude Code writes rules", () => {
  assert.equal(ruleText(SUGGESTIONS), "Bash(touch marker.txt) · /w/proj");
  assert.equal(ruleText([{ type: "addRules", rules: [{ toolName: "WebFetch" }] }]), "WebFetch");
});

function answered(c) { const out = sent(c); return () => out.map((o) => o.response.response); }

test("Allow for this chat sends the session-scoped rules, and isn't offered when suppressed", () => {
  const c = chat();
  const got = answered(c);
  c.answer({ request: "p1", input: { command: "touch marker.txt" }, suggestions: SUGGESTIONS }, "allow", true);
  assert.deepEqual(got()[0].updatedPermissions, chatRules(SUGGESTIONS));
  const keyed = chat(); const k = answered(keyed);
  keyed.cardKey({ kind: "permission", tool: "Bash", request: "p2", input: {}, suggestions: SUGGESTIONS, suppress: true }, { key: "2" }, cx);
  assert.equal(k()[0].behavior, "deny");          // 2 is Decline when there is no "for this chat"
});

test("a decline sends the typed reason, or a plain one", () => {
  const c = chat();
  const got = answered(c);
  c.reasonInput = composer("check the folder first");
  c.cardKey({ kind: "permission", tool: "Bash", request: "p1", input: {}, suggestions: [] }, { key: "2" }, cx);
  assert.deepEqual(got()[0], { behavior: "deny", message: "check the folder first" });
  c.reasonInput = composer("");
  c.cardKey({ kind: "permission", tool: "Bash", request: "p2", input: {}, suggestions: [] }, { key: "2" }, cx);
  assert.equal(got()[1].message, "The user declined this.");
});

test("a plan: 1 approves into Auto, 2 approves and accepts edits, 3 keeps planning with the feedback", () => {
  const plan = { kind: "permission", tool: "ExitPlanMode", request: "x", input: { plan: "do it" } };
  const c = chat();
  const got = answered(c);
  c.reasonInput = composer("");
  c.cardKey(plan, { key: "1" }, cx);
  c.cardKey(plan, { key: "2" }, cx);
  c.reasonInput = composer("also add tests");      // typed before 3 (approving clears the field)
  c.cardKey(plan, { key: "3" }, cx);
  const [a, b, k] = got();
  assert.deepEqual(a.updatedPermissions, [{ type: "setMode", mode: "auto", destination: "session" }]);
  assert.deepEqual(b.updatedPermissions, [{ type: "setMode", mode: "acceptEdits", destination: "session" }]);
  assert.equal(k.behavior, "deny");
  assert.match(k.message, /also add tests/);
});

test("an approved plan's mode shows at once, until Claude Code's status confirms it", async () => {
  reset();
  const c = chat();
  answered(c);
  c.reasonInput = composer("");
  files.set(view(1), line({ k: "bridge", event: "start" }) + line({ k: "init", session: "s1", mode: "plan" }));
  await c.load(cx);
  c.model();
  assert.equal(c.mode, "plan");
  c.approvePlan({ kind: "permission", tool: "ExitPlanMode", request: "x", input: {} }, "auto");
  c.model();
  assert.equal(c.mode, "auto");                    // the mode button reads Auto before the status event
  files.set(view(1), files.get(view(1)) + line({ k: "mode", mode: "auto" }));
  await c.load(cx);
  c.model();
  assert.equal(c.mode, "auto");
  assert.equal(c.pendingMode ?? null, null);       // confirmed: Claude Code's own status rules again
});

test("an Antigravity plan approves into Ask first: agy refuses Auto", () => {
  const plan = { kind: "permission", tool: "ExitPlanMode", request: "x", input: { plan: "do it" } };
  const c = chat();
  c.backend = "antigravity";
  const got = answered(c);
  c.reasonInput = composer("");
  c.cardKey(plan, { key: "1" }, cx);
  assert.deepEqual(got()[0].updatedPermissions, [{ type: "setMode", mode: "default", destination: "session" }]);
  assert.equal(c.pendingMode, "default");
});

test("a withdrawn request's card says so", async () => {
  reset();
  const c = chat();
  files.set(view(1), line({ k: "permission", request: "p9", tool: "Bash", input: { command: "ls" } })
    + line({ k: "answer", request: "p9", behavior: "cancelled" }));
  await c.load(cx);
  assert.equal(c.model().items[0].answer, "cancelled");
});

// Steering and queueing while Claude works (Claude Code 2.1.332, 2026-11-30): a user message with
// priority "next" folds into the running turn, "later" runs after it; both carry a uuid so they can
// be taken back (cancel_async_message). Echoes carry Claude Code's own uuid, so pending messages
// are matched to echoes by their text.
async function workingChat() {
  reset();
  const c = chat();
  files.set(view(1), line({ k: "bridge", event: "start" }) + line({ k: "state", state: "running" }) + line({ k: "user", text: "do the thing" }));
  await c.load(cx);
  c.model();
  return c;
}

test("while Claude works, Enter steers and Alt+Enter queues; idle sends plainly", async () => {
  const c = await workingChat();
  const out = sent(c);
  c.input = composer("also add tests");
  c.submit(cx);
  c.input = composer("then update the README");
  c.submit(cx, "queue");
  assert.equal(out[0].priority, "next");
  assert.equal(out[1].priority, "later");
  assert.ok(out[0].uuid && out[1].uuid && out[0].uuid !== out[1].uuid);
  reset();
  const idle = chat();
  const sentIdle = sent(idle);
  idle.input = composer("hello");
  idle.submit(cx);
  assert.equal(sentIdle[0].priority, undefined);
  assert.equal(sentIdle[0].uuid, undefined);
});

test("pending messages end when their own echo arrives, in any order", async () => {
  const c = await workingChat();
  sent(c);
  c.input = composer("queued first"); c.submit(cx, "queue");
  c.input = composer("steered second"); c.submit(cx);
  files.set(view(1), line({ k: "bridge", event: "start" }) + line({ k: "state", state: "running" }) + line({ k: "user", text: "do the thing" })
    + line({ k: "user", text: "steered second" }));            // the steer arrives before the queued one
  await c.load(cx);
  const texts = c.model().items.map((i) => i.text);
  assert.deepEqual(texts, ["do the thing", "steered second", "queued first"]);
  assert.deepEqual(c.pending.map((p) => p.text), ["queued first"]);
});

test("taking a message back asks Claude Code; it goes only if that was in time", async () => {
  const c = await workingChat();
  const out = sent(c);
  c.input = composer("never mind this"); c.submit(cx, "queue");
  const uuid = out[0].uuid;
  c.takeBack(c.pending[0], cx);
  assert.deepEqual(out[1].request, { subtype: "cancel_async_message", message_uuid: uuid });
  files.set(view(1), line({ k: "bridge", event: "start" }) + line({ k: "state", state: "running" }) + line({ k: "user", text: "do the thing" })
    + line({ k: "unqueued", uuid, ok: false }));
  await c.load(cx);
  assert.equal(c.model().items.at(-1).text, "never mind this");  // too late: it stays
  files.set(view(1), line({ k: "bridge", event: "start" }) + line({ k: "state", state: "running" }) + line({ k: "user", text: "do the thing" })
    + line({ k: "unqueued", uuid, ok: true }));
  await c.load(cx);
  assert.deepEqual(c.model().items.map((i) => i.text), ["do the thing"]);
  assert.deepEqual(c.pending, []);
});

// Edits as diffs: Edit (old_string/new_string), MultiEdit (edits[]), Write (content: all added).
test("an edit reads as removed and added lines, with counts", () => {
  const d = editLines("Edit", { file_path: "/w/a.js", old_string: "a\nb", new_string: "a\nc\nd" });
  assert.deepEqual(d.lines, [["-", "a"], ["-", "b"], ["+", "a"], ["+", "c"], ["+", "d"]]);
  assert.deepEqual([d.added, d.removed], [3, 2]);
});

test("several edits and a new file read the same way; other tools have none", () => {
  const m = editLines("MultiEdit", { edits: [{ old_string: "x", new_string: "y" }, { old_string: "p", new_string: "" }] });
  assert.deepEqual(m.lines, [["-", "x"], ["+", "y"], ["-", "p"]]);
  const w = editLines("Write", { content: "one\ntwo\n" });
  assert.deepEqual(w.lines, [["+", "one"], ["+", "two"]]);
  assert.equal(editLines("Bash", { command: "ls" }), null);
});

test("a long new file is cut, and says how much more there is", () => {
  const w = editLines("Write", { content: Array.from({ length: 250 }, (_, i) => `l${i}`).join("\n") });
  assert.equal(w.lines.length, 200);
  assert.equal(w.more, 50);
  assert.equal(w.added, 250);
});

// Up / Down in an empty composer walk the messages you sent (as a shell's history does).
test("Up recalls sent messages, newest first; Down walks back to an empty field", async () => {
  reset();
  const c = chat();
  files.set(view(1), line({ k: "user", text: "first" }) + line({ k: "assistant", id: "m", blocks: [{ type: "text", text: "ok" }] })
    + line({ k: "user", text: "second" }));
  await c.load(cx);
  c.model();
  c.input = composer("");
  c.recallMove(-1, cx); assert.equal(c.input.state.text, "second");
  c.recallMove(-1, cx); assert.equal(c.input.state.text, "first");
  c.recallMove(-1, cx); assert.equal(c.input.state.text, "first");     // the oldest stays
  c.recallMove(1, cx); assert.equal(c.input.state.text, "second");
  c.recallMove(1, cx); assert.equal(c.input.state.text, "");          // past the newest: empty again
  assert.equal(c.recall ?? null, null);
});

test("recall is on in an empty field and on an untouched recalled message, off once edited", async () => {
  reset();
  const c = chat();
  files.set(view(1), line({ k: "user", text: "hello" }));
  await c.load(cx);
  c.model();
  c.input = composer("");
  c.slashText = "";
  assert.equal(c.recalling(), true);
  c.recallMove(-1, cx);
  c.slashText = "hello";
  assert.equal(c.recalling(), true);
  c.slashText = "hello there";
  assert.equal(c.recalling(), false);
});

// The @ file picker.
test("the @ query is the word being typed after an @ at the cursor", () => {
  assert.deepEqual(mentionAt("look at @src/ma", 15), { at: 8, query: "src/ma" });
  assert.deepEqual(mentionAt("@", 1), { at: 0, query: "" });
  assert.equal(mentionAt("mail me@example", 15), null);       // not after a space or the start
  assert.equal(mentionAt("@src/a.js done", 14), null);         // the cursor is past it
  assert.equal(mentionAt("@done ", 6), null);
  assert.equal(mentionAt("@src/a.js", 4), null);              // the cursor is inside a word: picking would split it
});

test("files rank by name start, then name, then path", () => {
  const files = ["docs/readme-old.md", "src/main.js", "README.md", "tests/main.test.mjs", "lib/domain.js"];
  assert.deepEqual(fileMatches(files, "ma"), ["src/main.js", "tests/main.test.mjs", "lib/domain.js"]);
  assert.deepEqual(fileMatches(files, "readme"), ["README.md", "docs/readme-old.md"]);
  assert.deepEqual(fileMatches(files, "docs/"), ["docs/readme-old.md"]);
  assert.equal(fileMatches(files, "").length, 5);
});

// Claude Code reads @"…" up to the next quote, with no escapes (its pattern is @"([^"]*)", checked
// in 2.1.335): the chat's old \" made a path with a quote in it end at the backslash (audit
// 2026-12-03, CodeQL js/incomplete-sanitization).
test("a file reference is quoted only when it must be, and never escaped", () => {
  assert.equal(mentionText("src/main.js"), "@src/main.js");
  assert.equal(mentionText("my notes/a b.md"), '@"my notes/a b.md"');
  assert.equal(mentionText("back\\slash.txt"), "@back\\slash.txt");      // a backslash is just a character
  assert.equal(mentionText("it's.md"), "@it's.md");
  assert.equal(mentionText('say "hi".txt'), 'say "hi".txt');           // no @ form holds both: the path as text
  assert.equal(mentionText('a"b.txt'), '@a"b.txt');                    // unquoted: runs to whitespace
});

test("picking a file puts its chip where the @query was", () => {
  const c = chat();
  c.input = composer("look at @src/ma please", 15);
  c.mention = { at: 8, query: "src/ma" };
  c.pickFile("src/main.js", cx);
  assert.equal(c.input.state.text, "look at @src/main.js please");
  assert.deepEqual(c.input.state.tokens.map((t) => t.token.label), ["main.js"]);
});

// A table wider than the chat scrolled sideways, with nothing on screen to say so: its last column
// read as cut off (2026-11-30, a 4-column table with one long cell). Columns now fit the width
// there is: the widest give way first (their text wraps), the narrow keep theirs.
test("table columns fit the width there is, the widest giving way first", () => {
  assert.deepEqual(fitColumns([200, 120, 120, 400], 1000), [200, 120, 120, 400]); // fits: unchanged
  const fit = fitColumns([240, 140, 140, 400], 700);
  assert.equal(fit.reduce((a, b) => a + b, 0), 700);
  assert.deepEqual(fit.slice(1, 3), [140, 140]);           // narrow columns keep their width
  assert.ok(fit[3] <= 400 && fit[0] <= 240 && fit[3] >= fit[0] - 1, String(fit));
  assert.deepEqual(fitColumns([400, 400, 400], 150), [400, 400, 400]); // can't fit at 64 each: scrolls
  assert.deepEqual(fitColumns([200, 300], undefined), [200, 300]);    // width not known yet
});

// Option+Enter sent the message on macOS (it was Alt+Enter, "queue", which sends plainly when
// Claude is idle), where it means a new line in most apps (2026-11-30). On macOS it now starts a
// new line and Cmd+Enter queues; Linux keeps Alt+Enter for queueing.
test("on macOS Option+Enter starts a new line and Cmd+Enter queues; Linux keeps Alt+Enter", () => {
  const keys = (platform, keystroke) => [...new Set(keyBindings(platform)
    .filter((b) => b.keystroke === keystroke && /^HerdrChat(Composer|Recall) > /.test(b.context)).map((b) => b.action))];
  assert.deepEqual(keys("macos", "alt-enter"), ["herdr-chat-newline"]);
  assert.deepEqual(keys("macos", "cmd-enter"), ["herdr-chat-queue"]);
  assert.deepEqual(keys("linux", "alt-enter"), ["herdr-chat-queue"]);
  assert.deepEqual(keys("linux", "cmd-enter"), []);
});

test("a new line goes in at the cursor, the message stays unsent", () => {
  const c = chat();
  let sentAny = false;
  c.send = () => { sentAny = true; return Promise.resolve(); };
  c.input = composer("first second", 5);
  c.newline(cx);
  assert.equal(c.input.state.text, "first\n second");
  assert.equal(sentAny, false);
});

// Shift+Enter sent the message on macOS (2026-11-30): the field puts in its own line break and still
// reports "submit" with shift. The chat leaves that one alone (adding a break doubled it).
test("Shift+Enter is left to the field; plain Enter sends", () => {
  const c = chat();
  const out = [];
  c.send = (obj) => { out.push(obj); return Promise.resolve(); };
  c.input = composer("line one\n", 9);   // the field's own break, already in
  c.onSubmit({ shift: true }, cx);
  assert.equal(c.input.state.text, "line one\n");
  assert.equal(out.length, 0);
  c.input.replace("line two");
  c.onSubmit({}, cx);
  assert.equal(out.length, 1);
  assert.equal(out[0].message.content, "line one\nline two");
});

// Table cells drawn with Herdr's TextView didn't wrap in a narrowed column: the text ran on over
// the next one (2026-11-30). Cells are plain text now, which wraps: a cell that is all bold stays
// bold, other Markdown gives its words.
test("a table cell's Markdown becomes plain text, bold when the whole cell is", () => {
  assert.deepEqual(tableCell("**−33,220**"), { text: "−33,220", bold: true, parts: [{ text: "−33,220" }] });
  assert.deepEqual(tableCell("23 impressions, 2 clicks (8.7% CTR), $6.73"),
    { text: "23 impressions, 2 clicks (8.7% CTR), $6.73", bold: false, parts: [{ text: "23 impressions, 2 clicks (8.7% CTR), $6.73" }] });
  assert.deepEqual(tableCell("`main.js` and [docs](https://x.y)"),
    { text: "main.js and docs", bold: false, parts: [{ text: "main.js and " }, { text: "docs", url: "https://x.y" }] });
  assert.deepEqual(tableCell(""), { text: "", bold: false, parts: [] });
});

// URLs in table cells weren't clickable (2026-12-04): the cell was plain text and its links were
// dropped. A cell's http(s) links ([label](url), <url>, a bare URL, a URL in `code`) are parts with
// their url, which the table draws as links; the rest of the cell stays plain text.
test("a table cell's http(s) links are parts with their url", () => {
  assert.deepEqual(tableCell("https://www.occrp.org/en/news").parts, [{ text: "https://www.occrp.org/en/news", url: "https://www.occrp.org/en/news" }]);
  assert.deepEqual(tableCell("<https://x.y/a>").parts, [{ text: "https://x.y/a", url: "https://x.y/a" }]);
  assert.deepEqual(tableCell("`https://x.y/a`").parts, [{ text: "https://x.y/a", url: "https://x.y/a" }]);
  assert.deepEqual(tableCell("**[Report](https://x.y/r)**"), { text: "Report", bold: true, parts: [{ text: "Report", url: "https://x.y/r" }] });
  assert.deepEqual(tableCell("[**Bold** label](https://x.y/b) and [two](http://x.y/2)").parts,
    [{ text: "Bold label", url: "https://x.y/b" }, { text: " and " }, { text: "two", url: "http://x.y/2" }]);
});

// Markup-stripping took underscores and asterisks out of URLs (…/a_b_c became …/abc): a URL is
// kept whole, and punctuation after a bare URL (or a closing parenthesis it didn't open) is text.
test("a URL in a table cell keeps its underscores, and trailing punctuation stays text", () => {
  const u = "https://x.y/utm_source=a_b&c=*d*e";
  assert.deepEqual(tableCell(u).parts, [{ text: u, url: u }]);
  assert.deepEqual(tableCell("see https://x.y/a_b_c.").parts, [{ text: "see " }, { text: "https://x.y/a_b_c", url: "https://x.y/a_b_c" }, { text: "." }]);
  assert.deepEqual(tableCell("(https://x.y/a), https://en.wikipedia.org/wiki/A_(b)").parts,
    [{ text: "(" }, { text: "https://x.y/a", url: "https://x.y/a" }, { text: "), " },
      { text: "https://en.wikipedia.org/wiki/A_(b)", url: "https://en.wikipedia.org/wiki/A_(b)" }]);
  assert.deepEqual(tableCell("_see https://x.y/q_").parts, [{ text: "see " }, { text: "https://x.y/q", url: "https://x.y/q" }]);
});

// A cell with a link is drawn as words that wrap (a TextView in a cell ran on over the next
// column): a word is its pieces, so punctuation stays against the link it follows.
test("a linked cell splits into words, a word keeping its link and its punctuation", () => {
  assert.deepEqual(cellWords(tableCell("see [the report](https://x.y/r), then https://x.y/a.").parts), [
    [{ text: "see" }],
    [{ text: "the", url: "https://x.y/r" }],
    [{ text: "report", url: "https://x.y/r" }, { text: "," }],
    [{ text: "then" }],
    [{ text: "https://x.y/a", url: "https://x.y/a" }, { text: "." }],
  ]);
  assert.deepEqual(cellWords([]), []);
});

// Every reply kept an empty Copy row under it (2026-12-04): a turn of short replies between
// folded steps showed a 48 px gap under each. Only a turn's last reply keeps the row; the others
// show Copy over their corner. A turn's last reply: no step or reply follows it before the next
// message, and Claude has stopped if it is the last row.
test("only the last reply of a turn is marked as the turn's end", () => {
  const user = (x) => ({ kind: "user", text: x }), reply = (x) => ({ kind: "text", text: x, id: x });
  const run = { kind: "run", rows: [] }, tool = { kind: "tool", name: "Bash" };
  const rows = [user("go"), reply("a"), run, reply("b"), tool, reply("c"), user("next"), reply("d"), { kind: "permission" }];
  const ends = (r, working) => markTurnEnds(r, working).flatMap((x) => (x.kind === "text" && x.turnEnd ? [x.text] : []));
  assert.deepEqual(ends(rows, false), ["c", "d"]);
  // Still working: the last reply may yet be followed by more steps.
  assert.deepEqual(ends(rows, true), ["c"]);
  assert.deepEqual(ends([reply("a"), reply("b")], false), ["b"]);
  assert.deepEqual(ends([], false), []);
  // Rows are copied, not changed.
  const r = [reply("x")];
  markTurnEnds(r, false);
  assert.equal(r[0].turnEnd, undefined);
});

// Only http(s) opens in the browser (Herdr's open_url refuses anything else): other links keep
// their label as plain text.
test("a table cell's non-http links stay plain text", () => {
  assert.deepEqual(tableCell("[notes](./notes.md) and [mail](mailto:a@b.c)"),
    { text: "notes and mail", bold: false, parts: [{ text: "notes and mail" }] });
});

// Plain-text cells can't be selected (2026-12-03), so a click copies a cell and "Copy table" copies
// the whole table: tab-separated plain text, which pastes into a spreadsheet as a grid and reads
// as a table anywhere else. A tab or line break inside a cell would split it, so it becomes a space.
test("a table copies as tab-separated plain text, one line a row", () => {
  const rows = [["", "Subject", "Preheader"], ["**A ★**", "The judges picked a `fugitive` oligarch.", "OCCRP's 2026 [Person](https://x.y)"], ["B", "Fugitive.\tOligarch."]];
  assert.equal(tableText(rows),
    "\tSubject\tPreheader\nA ★\tThe judges picked a fugitive oligarch.\tOCCRP's 2026 Person\nB\tFugitive. Oligarch.\t");
  assert.equal(tableText([]), "");
});

// Code boxes, tool input and output, and a permission's detail are drawn as a Markdown code fence in
// a selectable TextView, so any part can be selected (plain text can't be, 2026-12-01). The fence is
// one backtick longer than the longest run inside, so the text shows as it is, backticks included.
test("a code fence holds any text as it is", () => {
  assert.equal(codeFence("print(1)"), "```\nprint(1)\n```");
  assert.equal(codeFence("a ```b``` and `c`"), "````\na ```b``` and `c`\n````");
  assert.equal(codeFence("````\nx"), "`````\n````\nx\n`````");
  assert.equal(codeFence(""), "```\n\n```");
  assert.equal(codeFence(null), "```\n\n```");
  assert.equal(codeFence("a\tb"), "```\na    b\n```");
});

// ! commands (2026-12-01): a message starting with ! runs in the chat's folder through the bridge
// (it never goes to Claude as a message); it shows as a row with its output, and Up brings it back.
test("a ! message runs as a shell command, not a message to Claude", () => {
  const c = chat();
  c.recs = [{ k: "bridge", event: "start", shell: true }];
  const out = [];
  c.send = (obj) => { out.push(obj); return Promise.resolve(); };
  c.input = composer("!  git status ", 14);
  c.onSubmit({}, cx);
  assert.equal(out.length, 1);
  assert.equal(out[0].type, "herdr_shell");
  assert.equal(out[0].command, "git status");
  assert.match(out[0].id, /^[0-9a-f-]{36}$/);
  assert.equal(c.input.state.text, "");
  assert.equal((c.pending ?? []).length, 0, "no message waits for Claude's echo");
});

test("a lone ! sends nothing", () => {
  const c = chat();
  const out = [];
  c.send = (obj) => { out.push(obj); return Promise.resolve(); };
  c.input = composer("!  ", 3);
  c.onSubmit({}, cx);
  assert.equal(out.length, 0);
});

test("a shell command and its output become one row, in order, and Up recalls it", async () => {
  reset();
  const c = chat();
  files.set(view(1), [
    { k: "bridge", event: "start" }, { k: "user", text: "hi" },
    { k: "shell", id: "a", command: "ls" },
    { k: "shell", id: "b", command: "sleep 9" },
    { k: "shell_done", id: "a", code: 0, stopped: false, stdout: "x\n", stderr: "" },
  ].map(line).join(""));
  await c.load(cx);
  const rows = c.history().rows;
  assert.deepEqual(rows.map((r) => r.kind), ["user", "shell", "shell"]);
  assert.equal(rows[1].command, "ls");
  assert.equal(rows[1].result.stdout, "x\n");
  assert.equal(rows[2].result, null, "still running");
  c.built = c.history();
  assert.deepEqual(c.sentPrompts(), ["hi", "!ls", "!sleep 9"]);
});

test("a chat whose bridge predates ! commands doesn't send one", () => {
  const c = chat();
  c.recs = [{ k: "bridge", event: "start" }]; // an older bridge: no "shell"
  const out = [];
  c.send = (obj) => { out.push(obj); return Promise.resolve(); };
  c.input = composer("!ls", 3);
  c.onSubmit({}, cx);
  assert.equal(out.length, 0);
  assert.equal(c.input.state.text, "!ls", "kept in the composer");
});

// A second switch of a tab to the chat (a second click while the first switch ran) started a second
// bridge, which saved itself as the chat's bridge; switching back to the terminal then stopped only
// that one, and the first bridge's Claude Code stayed on the session (2026-12-01). The switch now
// also stops the bridge in bridge.json, the one that actually started Claude Code, when ps shows
// it is still that chat's bridge.
test("the bridge in bridge.json is stopped only when it still runs that chat's session", () => {
  const json = JSON.stringify({ pid: 49321, claude_pid: 49348, session: "s1" });
  const ps = "/usr/bin/python3 /Users/x/.config/herdr-app/mods/herdr-chat/bridge.py --state /s --session s1 --cwd /w --resume";
  assert.equal(bridgeToStop(json, ps, "s1"), 49321);
  assert.equal(bridgeToStop(json, ps, "s2"), null, "another session's bridge");
  assert.equal(bridgeToStop(json, "/usr/bin/vim notes.txt", "s1"), null, "a reused pid");
  assert.equal(bridgeToStop(json, "", "s1"), null, "not running");
  assert.equal(bridgeToStop("{broken", ps, "s1"), null);
  assert.equal(bridgeToStop(null, ps, "s1"), null);
  assert.equal(bridgeToStop(JSON.stringify({ pid: "1; rm -rf /", session: "s1" }), ps, "s1"), null, "a pid must be a number");
});

// Dragging a file from the files panel (files-md) onto the chat did nothing (2026-12-01): Herdr's
// drag_paths drag reaches terminals only, a mod's on_drop takes drops from outside the app. The
// panel shares the pressed row's path; a release over the chat after a press elsewhere is the drop.
test("a press on a files-panel row released over the chat drops that file", () => {
  const drag = { paths: ["/work/demo/a.md"], on: null, at: 1000 };
  assert.deepEqual(panelDrop(drag, 500, 2000), ["/work/demo/a.md"]);
});

test("no panel drop after a press in the chat itself, from another machine, stale or malformed", () => {
  const drag = { paths: ["/work/demo/a.md"], on: null, at: 1000 };
  assert.equal(panelDrop(drag, 1500, 2000), null);                          // the press was in the chat
  assert.equal(panelDrop({ ...drag, on: "server" }, 500, 2000), null);      // a remote machine's path
  assert.equal(panelDrop(drag, 500, 1000 + 61000), null);                   // pressed a minute ago
  assert.equal(panelDrop(null, 500, 2000), null);
  assert.equal(panelDrop({ paths: [], at: 1000 }, 500, 2000), null);
  assert.equal(panelDrop({ paths: [42, ""], at: 1000 }, 500, 2000), null);
  assert.equal(panelDrop({ paths: ["/a"] }, 500, 2000), null);              // no time
});

// ---- folding repeated tool rows ------------------------------------------------------------

test("MCP tool names read as server · tool", () => {
  assert.equal(mcpLabel("mcp__youtube-analytics__youtube_analytics_overview"), "Youtube Analytics · overview");
  assert.equal(mcpLabel("mcp__plugin_claude-for-nonprofits_kindora__search_funders"), "Kindora · search funders");
  assert.equal(mcpLabel("mcp__claude_ai_Slack__authenticate"), "Slack · authenticate");
  assert.equal(mcpLabel("mcp__stripe__stripe_api_read"), "Stripe · api read");
  assert.equal(mcpLabel("Bash"), null);
});

test("calls of one tool are told apart by the inputs that differ", () => {
  assert.deepEqual(inputDiffs([{ a: 1, b: "x" }, { a: 1, b: "x" }]), ["", ""]);
  assert.deepEqual(inputDiffs([{ a: 1, id: "v1", n: { x: 1 } }, { a: 1, id: "v2", n: { x: 2 } }]),
    ["id: v1 · n: {\"x\":1}", "id: v2 · n: {\"x\":2}"]);
  assert.deepEqual(inputDiffs([{ q: "a".repeat(60) }, { q: "b" }]), [`q: ${"a".repeat(39)}…`, "q: b"]);
  assert.deepEqual(inputDiffs([{ a: 1, b: 2, c: 3, d: 4 }, {}]), ["a: 1 · b: 2 · c: 3", ""]);
});

const call = (id, name = "mcp__yt__overview", result = { text: "ok" }) => ({ kind: "tool", id, name, input: { id }, result });
const thought = (id) => ({ kind: "thinking", id, text: "hm" });

test("repeated calls group, a thought splits groups, and the steps fold into one run", () => {
  const rows = foldRows([{ kind: "user", text: "go" }, call("1"), call("2"), thought("t"), call("3"), call("4"), call("5"),
    { kind: "text", id: "x", text: "done" }], false);
  assert.deepEqual(rows.map((r) => r.kind), ["user", "run", "text"]);
  const run = rows[1];
  assert.deepEqual(run.rows.map((r) => r.kind), ["tools", "thinking", "tools"]);
  assert.equal(run.rows[2].calls.length, 3);
  assert.equal(run.id, "1");
  assert.equal(runSummary(run), "Used 5 tools · thought once");
});

test("text, permissions, user and ! rows split runs; one step alone isn't folded", () => {
  const rows = foldRows([call("1"), { kind: "permission", request: "r" }, call("2", "Read"), thought("t"),
    { kind: "shell", id: "s" }, call("3")], false);
  assert.deepEqual(rows.map((r) => r.kind), ["tool", "permission", "run", "shell", "tool"]);
});

test("while Claude works the last steps stay unfolded, groups still form", () => {
  const items = [call("1", "A"), call("2", "Z"), { kind: "text", id: "x", text: "now" }, call("3", "A"), thought("t"), call("4", "B"), call("5", "B")];
  const rows = foldRows(items, true);
  assert.deepEqual(rows.map((r) => r.kind), ["run", "text", "tool", "thinking", "tools"]);
  // A longer stretch: all but its last 3 steps fold while it goes on.
  const long = [call("1", "A"), thought("a"), call("2", "B"), thought("b"), call("3", "C"), thought("c"), call("4", "D")];
  const live = foldRows(long, true);
  assert.deepEqual(live.map((r) => r.kind), ["run", "tool", "thinking", "tool"]);
  assert.equal(live[0].tools, 2);
  assert.deepEqual(live.slice(1).map((r) => r.id), ["3", "c", "4"]);
  assert.deepEqual(foldRows(items, false).map((r) => r.kind), ["run", "text", "run"]);
});

test("a run counts failures and calls still running", () => {
  const [run] = foldRows([call("1", "A", { error: true, text: "no" }), thought("t"), call("2", "B", null), thought("u"), call("3", "C"), thought("v")], false);
  assert.equal(run.failed, 1);
  assert.equal(run.running, true);
  assert.equal(runSummary(run), "Used 3 tools · thought 3 times · 1 failed");
  assert.equal(runSummary(foldRows([thought("a"), call("1"), thought("b")], false)[0]), "Used 1 tool · thought twice");
});

test("one group alone is one row already, not folded into a run", () => {
  assert.deepEqual(foldRows([call("1"), call("2"), call("3")], false).map((r) => r.kind), ["tools"]);
});

test("thoughts in a row become one; a streaming thought stays apart", () => {
  const rows = foldRows([thought("a"), { kind: "thinking", id: "b", text: "two" }, call("1")], false);
  assert.equal(rows[0].rows[0].text, "hm\n\n---\n\ntwo");
  assert.equal(rows[0].rows.length, 2);
});

test("a group says what its calls did together", () => {
  assert.equal(groupLine("Bash", 5, "x"), "Ran 5 commands");
  assert.equal(groupLine("Read", 2, "x"), "Read 2 files");
  assert.equal(groupLine("mcp__yt__overview", 10, "Yt · overview"), "Yt · overview ×10");
});

test("a terminal's title names the chat's tab when it tells something", () => {
  const prog = { name: "Claude Code", key: "claude", agent: true };
  assert.equal(liveTitle({ title: "✳ Fix the tab names", program: prog }), "Fix the tab names");
  assert.equal(liveTitle({ title: "✳ Claude Code", program: prog }), null);
  assert.equal(liveTitle({ title: "~/Repos/x", program: prog }), null);
  assert.equal(liveTitle({ title: "me@host: ~", program: prog }), null);
  assert.equal(liveTitle({ title: "", program: prog }), null);
});

test("only a name the person gave counts as theirs", () => {
  assert.equal(namedByPerson({ named: false, name: "2" }, null), false);
  assert.equal(namedByPerson({ named: true, name: "Chat" }, null), false);
  assert.equal(namedByPerson({ named: true, name: "Fix the tab names" }, "Fix the tab names"), false);
  assert.equal(namedByPerson({ named: true, name: "Fundraising" }, "Fix the tab names"), true);
});

test("a chat's name is its first message's first line, not a command", () => {
  assert.equal(firstTitle([{ kind: "user", text: "/clear" }, { kind: "user", text: "\n  Plan the   launch\nmore" }]), "Plan the launch");
  assert.equal(firstTitle([{ kind: "user", text: "x".repeat(80) }]).length, 60);
  assert.equal(firstTitle([{ kind: "text", text: "hi" }]), null);
});

// ---- Gemini chats (Antigravity as the agent) ---------------------------------------------------

test("a Gemini chat's bridge runs Antigravity; a plain one stays Claude Code", () => {
  const base = { session: "s1", cwd: "/w", resume: false, mode: "plan", model: "gemini-4-neon", effort: "high" };
  const g = bridgeArgs("/app/bridge.py", { ...base, backend: "antigravity" }, "/st/s1");
  assert.deepEqual(g.slice(g.indexOf("--backend"), g.indexOf("--backend") + 2), ["--backend", "antigravity"]);
  assert.deepEqual(g.slice(0, 3), ["python3", "/app/bridge.py", "--state"]);
  for (const [flag, value] of [["--mode", "plan"], ["--model", "gemini-4-neon"], ["--effort", "high"], ["--session", "s1"]]) {
    assert.equal(g[g.indexOf(flag) + 1], value);
  }
  assert.ok(!bridgeArgs("/app/bridge.py", base, "/st/s1").includes("--backend"));
  assert.ok(!bridgeArgs("/app/bridge.py", { ...base, backend: "claude" }, "/st/s1").includes("--backend"));
});

test("a Gemini chat taking over agy's conversation shows its history", () => {
  const g = bridgeArgs("/b.py", { session: "s1", cwd: "/w", importing: true, conversation: "21df59a7", backend: "antigravity" }, "/st");
  assert.equal(g[g.indexOf("--conversation") + 1], "21df59a7");
  assert.ok(g.includes("--import"));
  // Only a Gemini chat takes a conversation of agy's.
  assert.ok(!bridgeArgs("/b.py", { session: "s1", cwd: "/w", conversation: "21df59a7" }, "/st").includes("--conversation"));
});

test("names and the terminal app follow the chat's agent", () => {
  assert.deepEqual(agentNames("antigravity"), { name: "Gemini", agent: "Antigravity", terminal: true });
  assert.deepEqual(agentNames(undefined), { name: "Claude", agent: "Claude Code", terminal: true });
  assert.deepEqual(agentNames("something-else"), agentNames("claude"));
});

test("a Gemini chat remembers its own last model, apart from Claude's", () => {
  assert.equal(settingKey("model", "claude"), "herdr-chat.model");
  assert.equal(settingKey("model"), "herdr-chat.model");
  assert.equal(settingKey("effort", "antigravity"), "herdr-chat.antigravity.effort");
  // The mode too: Claude's Auto isn't Antigravity's (agy refused it, 2026-12-02).
  assert.equal(settingKey("mode", "antigravity"), "herdr-chat.antigravity.mode");
  assert.equal(settingKey("mode", "claude"), "herdr-chat.mode");
});

test("a Gemini chat's init record says Antigravity runs it", async () => {
  reset();
  const c = chat();
  files.set(view(1), line({ k: "bridge", event: "start", backend: "antigravity" }) + line({ k: "init", session: "s1", model: "gemini-3.1-pro", backend: "antigravity" }));
  await c.load(cx);
  assert.equal(c.model().init.backend, "antigravity");
});

test("a Gemini chat switches to Antigravity's terminal app, a Claude chat to Claude Code's", () => {
  // 2026-12-02: it used to run `claude --resume <gemini chat id>`: "No conversation found".
  assert.equal(switchPlan({ backend: "antigravity", mode: "chat" }, true, null), "to-agy");
  assert.equal(switchPlan({ mode: "chat" }, true, null), "to-terminal");
  assert.equal(switchPlan({ backend: "claude", mode: "chat" }, true, null), "to-terminal");
});

test("a terminal tab becomes a chat of the agent it runs", () => {
  assert.equal(switchPlan(undefined, false, "agy"), "agy-to-chat");
  assert.equal(switchPlan({ backend: "antigravity", mode: "terminal" }, false, "agy"), "agy-to-chat");
  assert.equal(switchPlan(undefined, false, "claude"), "to-chat");
  // A Gemini chat an older version left as a terminal (Claude Code found nothing, the shell remains).
  assert.equal(switchPlan({ backend: "antigravity", mode: "terminal" }, false, null), "reopen");
  assert.equal(switchPlan(undefined, false, null), "to-chat"); // says "isn't running Claude Code"
});

test("agy tabs are told apart from Claude Code's and plain shells", () => {
  assert.equal(runsAgy({ terminal: "t1", app: "antigravity", program: { key: "shell" } }), true);
  assert.equal(runsAgy({ terminal: "t1", app: null, program: { key: "antigravity" } }), true);
  assert.equal(runsAgy({ terminal: "t1", app: null, program: { key: "program", name: "agy" } }), true);
  assert.equal(runsAgy({ terminal: "t1", app: "claude-code", program: { key: "claude" } }), false);
  assert.equal(runsAgy({ terminal: null, mod: "herdr-chat", program: {} }), false);
});

test("Antigravity's terminal app opens the chat's conversation with the org key, which stays out of argv", () => {
  const argv = agyTerminal("21df59a7-c801-46ad-9ec2-004a40acc6a0");
  assert.equal(argv[0], "/bin/sh");
  assert.equal(argv[1], "-c");
  assert.match(argv[2], /gemini-api-key/);
  assert.match(argv[2], /"modelProvider":"gemini"/);
  assert.match(argv[2], /exec agy/);
  assert.deepEqual(argv.slice(3), ["sh", "--conversation", "21df59a7-c801-46ad-9ec2-004a40acc6a0"]);
  assert.deepEqual(agyTerminal(null).slice(3), ["sh"]); // no conversation yet: a fresh one
});

test("Antigravity's terminal app keeps the chat's model and mode", () => {
  // Without --model agy's terminal app took its own (Gemini 4 Neon), which the key is refused (2026-12-02).
  const argv = agyTerminal("c1", { model: "gemini-3.1-pro", mode: "accept-edits" });
  assert.deepEqual(argv.slice(3), ["sh", "--conversation", "c1", "--model", "gemini-3.1-pro", "--mode", "accept-edits"]);
  assert.deepEqual(agyTerminal("c1", { model: "gemini-3.1-pro", mode: "default" }).slice(3), ["sh", "--conversation", "c1", "--model", "gemini-3.1-pro"]);
  assert.deepEqual(agyTerminal("c1", { model: "--evil" }).slice(3), ["sh", "--conversation", "c1"]); // never a flag
});

test("the conversation an agy runs is the last its log names", () => {
  // Lines as agy 1.5.21 writes them (2026-12-02).
  const log = [
    "I1202 14:06:58.578117       1 server.go:1255] Created conversation a1a5f3da-ff42-4a10-bf50-c402c979605f (backend=BACKEND_TYPE_UNSPECIFIED)",
    "I1202 14:06:58.578654       1 server.go:3630] GetConversationDetail: found conversation a1a5f3da-ff42-4a10-bf50-c402c979605f (active=true)",
    "I1202 14:28:54.546212       1 server.go:1887] Sending user message to conversation 21df59a7-c801-46ad-9ec2-004a40acc6a0 ",
    "I1202 14:28:58.902410     140 server.go:1337] Stream goroutine exited for 21df59a7-c801-46ad-9ec2-004a40acc6a0, sending",
  ].join("\n");
  assert.equal(conversationInLog(log), "21df59a7-c801-46ad-9ec2-004a40acc6a0");
  assert.equal(conversationInLog("I1202 nothing here"), null);
  assert.equal(conversationInLog(null), null);
});

// A block reference the inbox panel's link icon sends to the chat shown beside it (herdr-inbox,
// 2026-12-02), under the shared key herdr-chat.insert: {text, tab, at}.
test("the chat whose tab the inbox named takes its block reference, once and while fresh", () => {
  const ref = "((6650f2a1-1b2c-4d5e-8f90-a1b2c3d4e5f6))";
  const req = { text: ref, tab: "tb1", at: 10_000 };
  assert.equal(takeInsert(req, "tb1", 0, 10_500), ref);
  assert.equal(takeInsert(req, "tb2", 0, 10_500), null);       // another chat
  assert.equal(takeInsert(req, "tb1", 10_000, 10_500), null);  // taken already
  assert.equal(takeInsert(req, "tb1", 0, 10_000 + 60_000), null); // stale (the chat opened later)
  assert.equal(takeInsert(null, "tb1", 0, 10_500), null);
});

test("only Logseq block references are taken from the inbox, never other text", () => {
  const at = { tab: "tb1", at: 10_000 };
  assert.equal(takeInsert({ ...at, text: "rm -rf ~" }, "tb1", 0, 10_500), null);
  assert.equal(takeInsert({ ...at, text: "((not-a-uuid))" }, "tb1", 0, 10_500), null);
  const two = "((6650f2a1-1b2c-4d5e-8f90-a1b2c3d4e5f6)) ((7750f2a1-1b2c-4d5e-8f90-a1b2c3d4e5f6))";
  assert.equal(takeInsert({ ...at, text: two }, "tb1", 0, 10_500), null); // one reference per click
});

// Live output of a running Bash command (the bridge's tasks.json: {tool_use_id: {text, lines}}).
test("a running command's last lines show under its row, with how many came before", () => {
  const tasks = { toolu_1: { text: "line23\nline24\nline25\nline26\nline27\nline28\nline29\nline30", lines: 30 } };
  const live = liveOutput(tasks, { id: "toolu_1", name: "Bash" });
  assert.deepEqual(live.lines, ["line23", "line24", "line25", "line26", "line27", "line28", "line29", "line30"]);
  assert.equal(live.earlier, 22);
});

test("no live output for a finished tool, another tool's id, or nothing printed yet", () => {
  const tasks = { toolu_1: { text: "a", lines: 1 }, toolu_2: { text: "", lines: 0 } };
  assert.equal(liveOutput(tasks, { id: "toolu_1", result: { text: "a" } }), null);
  assert.equal(liveOutput(tasks, { id: "toolu_9" }), null);
  assert.equal(liveOutput(tasks, { id: "toolu_2" }), null);
  assert.equal(liveOutput(null, { id: "toolu_1" }), null);
  assert.equal(liveOutput(tasks, { id: "toolu_1" }).earlier, 0);
});

// A tool row drawn while its input still streams in (an empty input): its verb, never "undefined".
test("a tool row without its input yet says what it does, not undefined", () => {
  for (const name of ["Read", "Write", "Edit", "MultiEdit", "Glob", "Grep", "WebFetch", "WebSearch", "Bash", "Task"]) {
    const [line] = toolLine(name, {}, "/w");
    assert.ok(!/undefined|null/.test(line), `${name}: ${line}`);
    assert.ok(line.trim().length > 0, name);
  }
  assert.equal(toolLine("Read", {}, "/w")[0], "Read");
  assert.equal(toolLine("Read", { file_path: "/w/a.js" }, "/w")[0], "Read a.js");
  assert.equal(toolLine("Grep", { pattern: "foo" }, "/w")[0], "Searched for foo");
});

// ---- /fork and /resume (the chat's own commands) ----------------------------------------------

test("/fork and /resume are the chat's own, in a Claude chat only", () => {
  assert.equal(chatCommand("/fork"), "fork");
  assert.equal(chatCommand("  /resume  "), "resume");
  assert.equal(chatCommand("/fork now please"), null);
  assert.equal(chatCommand("/forkx"), null);
  assert.equal(chatCommand("/fork", "antigravity"), null);
  assert.equal(chatCommand("/resume", "claude"), "resume");
  assert.equal(chatCommand("/voice"), "voice");
  assert.equal(chatCommand("/voice", "antigravity"), "voice", "dictation works in Gemini chats too");
});

test("the / menu lists them first, once; a Gemini chat gets /voice only", () => {
  const cc = [{ name: "compact", description: "x" }, { name: "resume", description: "Claude Code's" }];
  const got = withOwnCommands(cc).map((c) => c.name);
  assert.deepEqual(got, ["fork", "resume", "remote-control", "voice", "compact"]);
  assert.match(withOwnCommands(cc).find((c) => c.name === "resume").description, /earlier conversation/);
  assert.deepEqual(withOwnCommands(cc, "antigravity").map((c) => c.name), ["voice", "compact", "resume"]);
  assert.deepEqual(withOwnCommands([]).map((c) => c.name), ["fork", "resume", "remote-control", "voice"]);
});

test("/resume's rows: the first message and how long ago", () => {
  const now = Date.parse("2026-12-02T12:00:00Z");
  const rows = resumeItems([{ session: "a", title: "Plan the launch", at: now - 3 * 3600e3 }, { session: "b", title: "Fix", at: now - 90e3 }], now);
  assert.deepEqual(rows.map((r) => [r.session, r.name]), [["a", "Plan the launch"], ["b", "Fix"]]);
  assert.match(rows[0].description, /3h ago/);
  assert.match(rows[1].description, /1m ago/);
});

test("a fork switched to the terminal before its first message starts there as a copy too", () => {
  assert.deepEqual(terminalArgv({ session: "new", forkFrom: "old" }, false), ["claude", "--resume", "old", "--fork-session", "--session-id", "new"]);
  assert.deepEqual(terminalArgv({ session: "new", forkFrom: "old" }, true), ["claude", "--resume", "new"]);
  assert.deepEqual(terminalArgv({ session: "s" }, true), ["claude", "--resume", "s"]);
});

// A chat switched to the terminal before its first message has no transcript yet: `claude --resume`
// on it fails ("No conversation found with session ID", 2026-12-04). It starts the session instead.
test("a chat switched to the terminal before its first message starts its session there", () => {
  assert.deepEqual(terminalArgv({ session: "s" }, false), ["claude", "--session-id", "s"]);
});

test("a failed turn's banner names why it failed, not \"success\"", () => {
  assert.equal(turnErrorText({ subtype: "success", error: true, reason: "api_error" }), "The turn ended with an error (api_error).");
  assert.equal(turnErrorText({ subtype: "error_max_turns", error: true, reason: null }), "The turn ended with an error (error_max_turns).");
  assert.equal(turnErrorText({ subtype: "success", error: true, reason: null }), "The turn ended with an error.");
});

test("a fork's bridge is told what it copies", () => {
  const a = bridgeArgs("/b.py", { session: "new", cwd: "/w", forkFrom: "old", importing: true }, "/st");
  assert.equal(a[a.indexOf("--fork-from") + 1], "old");
  assert.ok(!bridgeArgs("/b.py", { session: "s", cwd: "/w" }, "/st").includes("--fork-from"));
  assert.ok(!bridgeArgs("/b.py", { session: "s", cwd: "/w", forkFrom: "old", backend: "antigravity" }, "/st").includes("--fork-from"));
});

// Enter in the "/" menu goes to the chat itself: /resume's picker opens over an empty composer,
// whose own submit doesn't fire (2026-12-02: picking a conversation did nothing).
test("Enter in the / menu is the chat's, on both systems", () => {
  for (const platform of ["linux", "macos"]) {
    const b = keyBindings(platform).find((x) => x.keystroke === "enter" && x.context.startsWith("HerdrChatSlash > "));
    assert.ok(b, platform);
    assert.equal(b.action, "herdr-chat-slash-enter");
  }
});

// ---- Remote Control (/remote-control, /rc; recorded 2026-12-02, Claude Code 2.1.334) -----------

test("/remote-control and /rc are the chat's own, in a Claude chat only", () => {
  assert.equal(chatCommand("/remote-control"), "remote");
  assert.equal(chatCommand(" /rc "), "remote");
  assert.equal(chatCommand("/rc now"), null);
  assert.equal(chatCommand("/rc", "antigravity"), null);
  const names = withOwnCommands([{ name: "rc" }, { name: "remote-control" }, { name: "compact" }]).map((c) => c.name);
  assert.equal(names.filter((n) => n === "remote-control").length, 1);
  assert.ok(!names.includes("rc"));
});

const URL1 = "https://claude.ai/code/session_01A", URL2 = "https://claude.ai/code/session_01B";
const start = { k: "bridge", event: "start" };
const cardsOf = (recs) => [...remoteCards(recs).entries()].map(([i, c]) => [i, { ...c }]);

test("turning Remote Control on puts a card with its link where it happened; off turns that card off", () => {
  const recs = [start, { k: "remote_state", state: "ready" }, { k: "remote", on: true, url: URL1 }, { k: "remote_state", state: "connected" }];
  assert.deepEqual(cardsOf(recs), [[2, { on: true, url: URL1, connected: true }]]);
  recs.push({ k: "remote", on: false });
  assert.deepEqual(cardsOf(recs), [[2, { on: false, url: URL1, connected: false, ended: "off" }]]);
});

test("on again: a new link is a new card; the same link (asked twice) moves the card down to it", () => {
  const recs = [start, { k: "remote", on: true, url: URL1 }, { k: "remote_state", state: "connected" }, { k: "remote", on: true, url: URL1 }];
  // One card, now where it was asked for again, still connected (2026-12-02: the old card was far up).
  assert.deepEqual(cardsOf(recs), [[3, { on: true, url: URL1, connected: true }]]);
  recs.splice(2, 1);
  recs.push({ k: "remote", on: false }, { k: "remote", on: true, url: URL2 });
  const cards = cardsOf(recs);
  assert.deepEqual(cards.map(([i, c]) => [i, c.on, c.url]), [[2, false, URL1], [4, true, URL2]]);
});

test("a restart or a failure turns the card off and says why; a refusal is a card of its own", () => {
  const restarted = cardsOf([start, { k: "remote", on: true, url: URL1 }, { k: "bridge", event: "exit" }, start]);
  assert.equal(restarted[0][1].on, false);
  assert.equal(restarted[0][1].ended, "restart");
  const failed = cardsOf([start, { k: "remote", on: true, url: URL1 }, { k: "remote_state", state: "failed", detail: "network lost" }]);
  assert.equal(failed[0][1].on, false);
  assert.equal(failed[0][1].error, "network lost");
  const refused = cardsOf([start, { k: "remote", on: false, error: "not inside a remote session" }]);
  assert.deepEqual(refused, [[1, { on: false, error: "not inside a remote session", ended: "refused" }]]);
});

test("a request closed while Remote Control is on was answered on another device", () => {
  const recs = [start, { k: "permission", request: "p1" }, { k: "answer", request: "p1", behavior: "cancelled" },
    { k: "remote", on: true, url: URL1 }, { k: "permission", request: "p2" }, { k: "answer", request: "p2", behavior: "cancelled" },
    { k: "permission", request: "p3" }, { k: "answer", request: "p3", behavior: "allow" },
    { k: "remote", on: false }, { k: "permission", request: "p4" }, { k: "answer", request: "p4", behavior: "cancelled" }];
  assert.deepEqual([...elsewhere(recs)], ["p2"]);
  // A restart ends Remote Control: a request closed after it was withdrawn, not answered elsewhere.
  const restarted = [start, { k: "remote", on: true, url: URL1 }, start, { k: "permission", request: "p5" }, { k: "answer", request: "p5", behavior: "cancelled" }];
  assert.deepEqual([...elsewhere(restarted)], []);
});

test("/rc asks Claude Code to turn Remote Control on, named after the chat, and waits for its answer", () => {
  const c = chat(), sent = [];
  c.send = (m) => { sent.push(m); return Promise.resolve(); };
  c.setRemote(true, cx);
  assert.equal(sent.length, 0); // not running (no bridge started): nothing sent
  c.recs = [start]; c.version++;
  c.meta = { tab: "tb1", autoName: "Plan the launch" };
  c.setRemote(true, cx);
  assert.equal(sent.length, 1);
  assert.match(sent[0].request_id, /^herdr-chat-remote-/);
  assert.deepEqual(sent[0].request, { subtype: "remote_control", enabled: true, name: "Plan the launch" });
  assert.equal(c.remoteWaiting(), true);
  c.recs.push({ k: "remote", on: true, url: URL1 }); c.version++;
  assert.equal(c.remoteWaiting(), false);
  assert.equal(c.model().remote.on, true);
  c.setRemote(false, cx);
  assert.deepEqual(sent[1].request, { subtype: "remote_control", enabled: false });
});

test("only claude.ai links are opened", async () => {
  const calls = [];
  globalThis.__exec = async (cmd, args) => { calls.push([cmd, ...args]); return { code: 0, stdout: "", stderr: "" }; };
  try {
    const c = chat();
    c.openRemote("https://evil.example/claude.ai/");
    c.openRemote("javascript:alert(1)");
    c.openRemote(URL1);
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(calls.map((x) => x.at(-1)), [URL1]);
  } finally { globalThis.__exec = undefined; }
});

test("the chat's rows: the card where it was turned on, a request answered on the phone says so", () => {
  const c = chat();
  c.recs = [start, { k: "remote", on: true, url: URL1 }, { k: "permission", request: "p1", tool: "Write", input: {} },
    { k: "answer", request: "p1", behavior: "cancelled" }];
  c.version++;
  const m = c.model();
  assert.equal(m.items.find((x) => x.kind === "remote").card.url, URL1);
  assert.equal(m.items.find((x) => x.kind === "permission").answer, "elsewhere");
});

// The "/" menu by name or alias (2026-12-02: /rc listed commands whose descriptions contain "rc",
// deep-research first, and Enter sent that).
test("an exact name or alias comes first in the / menu, then prefixes", () => {
  const cmds = [{ name: "deep-research", description: "many sources" }, { name: "remote-control", aliases: ["rc"] },
    { name: "__remote-workflow" }, { name: "usage", aliases: ["cost", "stats"] }, { name: "forklift" }, { name: "fork" }];
  assert.equal(slashMatches(cmds, "rc")[0].name, "remote-control");
  assert.equal(slashMatches(cmds, "remote")[0].name, "remote-control");
  assert.equal(slashMatches(cmds, "cost")[0].name, "usage");
  assert.equal(slashMatches(cmds, "co")[0].name, "usage"); // an alias's prefix
  assert.deepEqual(slashMatches(cmds, "fork").map((c) => c.name).slice(0, 2), ["fork", "forklift"]);
  assert.ok(slashMatches(cmds, "rc").some((c) => c.name === "deep-research")); // descriptions still count, after
  // An exact alias beats another command's name that only starts with it.
  assert.equal(slashMatches([{ name: "rcx" }, { name: "remote-control", aliases: ["rc"] }], "rc")[0].name, "remote-control");
});

test("the chat's /remote-control answers to /rc in the menu", () => {
  assert.deepEqual(withOwnCommands([]).find((c) => c.name === "remote-control").aliases, ["rc"]);
});

// The composer's hairline: the accent colour while its field has the cursor (Nils, 2026-12-02), as
// in shell mode; the plain border otherwise.
test("the composer's border is the accent while it has the cursor or a ! command", () => {
  const t = { accent: "ACCENT", border: "BORDER" };
  assert.equal(composerBorder(t, { focused: true }), "ACCENT");
  assert.equal(composerBorder(t, { shell: true }), "ACCENT");
  assert.equal(composerBorder(t, {}), "BORDER");
});

// The "/" menu closes once a command is sent or filled in: set_value fires no "change", and a stale
// slashText kept the menu open over the emptied composer (/clear, 2026-12-03).
test("the / menu closes after a command is sent, filled in, or Esc", () => {
  const menuChat = (text) => {
    const c = chat();
    c.commands = [{ name: "clear", description: "Start a new session" }, { name: "compact", description: "Summarize" }];
    c.input = composer(text);
    c.input.focus = () => {};
    c.slashText = text; c.slashSel = 0; c.slashTop = 0;
    c.meta = {}; c.send = () => Promise.resolve(); c.model = () => ({ working: false });
    return c;
  };
  const sent = menuChat("/cl");
  assert.ok(sent.slashList(), "open while /cl is typed");
  sent.submit(cx);
  assert.equal(sent.input.value(), "");
  assert.equal(sent.slashList(), null, "closed after Enter sent /clear");

  const filled = menuChat("/cl");
  filled.slashFill(filled.slashList()[0], cx);
  assert.equal(filled.input.value(), "/clear ");
  assert.equal(filled.slashList(), null, "closed after Tab filled it in");

  const stale = menuChat("/cl");
  stale.input.set_value(""); // emptied from code, no "change"
  assert.equal(stale.slashList(), null, "follows the field, not a stale slashText");

  const esc = menuChat("/cl");
  esc.slashClose(cx);
  assert.equal(esc.slashList(), null, "Esc closes it");
});

// Esc stopped nothing in the chat (2026-12-06): it only closed the "/" menu, and in the composer the
// text field kept it. As in Claude Code's terminal app, Esc now interrupts Claude while it works,
// from the composer (typing or recalling) and from anywhere else in the chat; the "/" menu and the
// @ picker keep their own Esc (close).
test("Esc reaches the chat's escape action from the chat and the composer; the menus keep theirs", () => {
  for (const platform of ["linux", "macos"]) {
    const esc = (ctx) => keyBindings(platform).filter((x) => x.keystroke === "escape" && ctx(x.context)).map((x) => x.action);
    assert.deepEqual(esc((c) => c === "HerdrChat"), ["herdr-chat-escape"], platform);
    for (const field of ["Input", "TextArea", "Textarea", "Editor"]) {
      assert.deepEqual(esc((c) => c === `HerdrChatComposer > ${field}`), ["herdr-chat-escape"], `${platform} composer ${field}`);
      assert.deepEqual(esc((c) => c === `HerdrChatRecall > ${field}`), ["herdr-chat-escape"], `${platform} recall ${field}`);
      assert.deepEqual(esc((c) => c === `HerdrChatSlash > ${field}`), ["herdr-chat-slash-close"], `${platform} menu ${field}`);
      assert.deepEqual(esc((c) => c === `HerdrChatFiles > ${field}`), ["herdr-chat-file-close"], `${platform} picker ${field}`);
    }
  }
});

test("Esc interrupts Claude while it works, closes an open menu first, and passes on when idle", () => {
  const escChat = (text, working) => {
    const c = chat();
    const out = [];
    c.commands = [{ name: "clear", description: "Start a new session" }];
    c.input = composer(text);
    c.input.focus = () => {};
    c.slashText = text; c.slashSel = 0; c.slashTop = 0;
    c.meta = {}; c.send = (obj) => { out.push(obj); return Promise.resolve(); };
    c.model = () => ({ working });
    return { c, out };
  };
  const passed = (f) => { let p = false; f({ notify() {}, propagate() { p = true; } }); return p; };

  const busy = escChat("half a thought", true);
  assert.equal(passed((ecx) => busy.c.escape(ecx)), false);
  assert.deepEqual(busy.out.map((m) => m.request?.subtype), ["interrupt"], "the Stop button's interrupt");
  assert.equal(busy.c.input.value(), "half a thought", "what was typed stays");

  const menu = escChat("/cl", true);
  assert.ok(menu.c.slashList(), "menu open");
  assert.equal(passed((ecx) => menu.c.escape(ecx)), false);
  assert.equal(menu.c.slashList(), null, "the first Esc closes the menu");
  assert.deepEqual(menu.out, [], "and stops nothing");
  menu.c.escape(cx);
  assert.deepEqual(menu.out.map((m) => m.request?.subtype), ["interrupt"], "the next Esc interrupts");

  const idle = escChat("", false);
  assert.equal(passed((ecx) => idle.c.escape(ecx)), true, "nothing to stop: Esc goes on to Herdr");
  assert.deepEqual(idle.out, []);
});

// Hold-Space dictation (bridge.py --dictate).
const SPACE = { key: "space", keystroke: "space", key_char: " ", modifiers: { shift: false, control: false, alt: false, platform: false, function: false } };
const held = { ...SPACE, is_held: true };

test("only a plain Space starts dictation", () => {
  assert.equal(isDictationKey(SPACE), true);
  assert.equal(isDictationKey({ ...SPACE, modifiers: { ...SPACE.modifiers, shift: true } }), false);
  assert.equal(isDictationKey({ ...SPACE, modifiers: { ...SPACE.modifiers, platform: true } }), false);
  assert.equal(isDictationKey({ ...SPACE, key: "a", keystroke: "a" }), false);
  assert.equal(isDictationKey(null), false);
});

test("dictation runs on macOS and Linux only", () => {
  assert.equal(dictationOn("macos"), true);
  assert.equal(dictationOn("linux"), true);
  assert.equal(dictationOn("windows"), false);
  assert.equal(dictationOn(undefined), false);
});

test("dictated words go where the cursor was, with spaces around them as needed", () => {
  const snap = (value, start, end = start) => ({ value, range: { start, end } });
  assert.deepEqual(insertDictation(snap("", 0), "", null, "Hello there."), { value: "Hello there.", cursor: 12 });
  assert.deepEqual(insertDictation(snap("Please", 6), "Please", null, "fix it"), { value: "Please fix it", cursor: 13 });
  assert.deepEqual(insertDictation(snap("Please now", 6), "Please now", null, "fix it"), { value: "Please fix it now", cursor: 13 });
  assert.deepEqual(insertDictation(snap("Please ", 7), "Please ", null, "fix it"), { value: "Please fix it", cursor: 13 });
  assert.deepEqual(insertDictation(snap("start", 0), "start", null, "Now"), { value: "Now start", cursor: 3 });
  // A selection is replaced, as typing would.
  assert.deepEqual(insertDictation(snap("say XYZ please", 4, 7), "say XYZ please", null, "hello"), { value: "say hello please", cursor: 9 });
});

test("text typed while Whisper worked is kept; the words go at the cursor instead", () => {
  const snap = { value: "Fix ", range: { start: 4, end: 4 } };
  const now = { value: "Fix the bug. ", range: { start: 13, end: 13 } };
  assert.deepEqual(insertDictation(snap, "Fix ", now, "It crashes."), { value: "Fix the bug. It crashes.", cursor: 24 });
  // Unchanged since release: the snapshot's place, even if the cursor moved.
  const moved = { value: "Fix ", range: { start: 0, end: 0 } };
  assert.deepEqual(insertDictation(snap, "Fix ", moved, "it"), { value: "Fix it", cursor: 6 });
});

test("nothing heard inserts nothing", () => {
  assert.equal(insertDictation({ value: "a", range: { start: 1, end: 1 } }, "a", null, ""), null);
  assert.equal(insertDictation({ value: "a", range: { start: 1, end: 1 } }, "a", null, "  "), null);
});

function dictChat(text = "", platform = "macos") {
  const calls = [];
  const answers = { start: { code: 0, stdout: "", stderr: "" }, stop: { code: 0, stdout: "Hello there.\n", stderr: "" }, cancel: { code: 0, stdout: "", stderr: "" } };
  globalThis.__window = { platform };
  globalThis.__exec = async (cmd, args) => {
    calls.push([cmd, ...(args ?? [])]);
    if (cmd === "wc") return { code: 0, stdout: "  6400 x\n", stderr: "" };
    const i = (args ?? []).indexOf("--dictate");
    return i >= 0 ? answers[args[i + 1]] : { code: 0, stdout: "", stderr: "" };
  };
  const c = chat();
  c.input = composer(text);
  c.voice = { ready: true };
  const tasks = [];
  const dcx = { notify() {}, sleep: async () => {}, stop_propagation() { this.stopped = (this.stopped ?? 0) + 1; }, spawn(f) { const p = f(dcx); tasks.push(p); return p; } };
  const done = () => Promise.all(tasks.splice(0));
  const end = () => { delete globalThis.__exec; delete globalThis.__window; };
  return { c, calls, answers, dcx, done, end };
}
const dictateCalls = (calls) => calls.filter((x) => x.includes("--dictate")).map((x) => x.slice(x.indexOf("--dictate") + 1));

test("hold Space: listen, release: the words land at the cursor, unsent", async () => {
  const { c, calls, dcx, done, end } = dictChat("Please");
  try {
    c.composerKeyDown(SPACE, dcx);        // the tap's space goes into the field as usual...
    c.input.replace(" ");
    assert.equal(dcx.stopped, undefined);
    c.composerKeyDown(held, dcx);         // ...the first repeat starts dictation
    c.composerKeyDown(held, dcx);         // later repeats type nothing
    assert.equal(dcx.stopped, 2);
    await done();
    assert.equal(c.dictation.phase, "listening");
    c.composerKeyUp(SPACE, dcx);
    assert.equal(c.input.value(), "Please", "the stray space is gone at once");
    await done();
    assert.equal(c.input.value(), "Please Hello there.");
    assert.deepEqual(c.input.selected_range(), { start: 19, end: 19 });
    assert.equal(c.slashText, "Please Hello there.");
    assert.equal(c.dictation, null);
    assert.deepEqual(dictateCalls(calls).map((x) => [x[0], x[2]]), [["start", "1"], ["stop", "1"]]);
    assert.equal(dictateCalls(calls)[0][1], DIR);
    assert.equal(c.sent ?? 0, 0);
  } finally { end(); }
});

test("a short tap is only a space", async () => {
  const { c, calls, dcx, done, end } = dictChat("a");
  try {
    c.composerKeyDown(SPACE, dcx);
    c.composerKeyUp(SPACE, dcx);
    await done();
    assert.equal(c.dictation ?? null, null); // the test chat skips init, which sets it to null
    assert.deepEqual(dictateCalls(calls), []);
  } finally { end(); }
});

test("holding Space while the last words are still being transcribed starts nothing", async () => {
  const { c, calls, dcx, done, end } = dictChat("");
  try {
    c.composerKeyDown(SPACE, dcx); c.composerKeyDown(held, dcx);
    await done();
    c.composerKeyUp(SPACE, dcx);          // transcribing now (not awaited)
    c.composerKeyDown(SPACE, dcx); c.composerKeyDown(held, dcx);
    await done();
    assert.deepEqual(dictateCalls(calls).map((x) => x[0]), ["start", "stop"]);
  } finally { end(); }
});

test("Esc while listening cancels and restores the text; Esc otherwise still closes the / menu", async () => {
  const { c, calls, dcx, done, end } = dictChat("note");
  try {
    c.composerKeyDown(SPACE, dcx); c.input.replace(" "); c.composerKeyDown(held, dcx);
    await done();
    c.slashClose(dcx);
    await done();
    assert.equal(c.dictation, null);
    assert.equal(c.input.value(), "note");
    assert.deepEqual(dictateCalls(calls).map((x) => x[0]), ["start", "cancel"]);
    c.composerKeyUp(SPACE, dcx);          // the release after Esc does nothing more
    await done();
    assert.deepEqual(dictateCalls(calls).map((x) => x[0]), ["start", "cancel"]);
  } finally { end(); }
});

// Leaving the field used to cancel, which threw the recording away: a question card in another
// chat took the keyboard 58 s into a hold-Space dictation and the words were lost (2026-12-03). It
// now finishes instead, as releasing Space would: the words land in this composer, unsent. Only
// Esc and closing the chat throw a recording away.
test("leaving the field while listening finishes the words, as a release would; closing the chat cancels", async () => {
  const { c, calls, dcx, done, end } = dictChat("note");
  try {
    c.composerKeyDown(SPACE, dcx); c.input.replace(" "); c.composerKeyDown(held, dcx);
    await done();
    c.dictationBlur(dcx);
    await done();
    assert.deepEqual(dictateCalls(calls).map((x) => x[0]), ["start", "stop"]);
    assert.equal(c.input.value(), "note Hello there.");
    assert.equal(c.dictation, null);
    c.composerKeyUp(SPACE, dcx);          // the release, wherever it lands, changes nothing more
    await done();
    assert.equal(c.input.value(), "note Hello there.");
    c.composerKeyDown(SPACE, dcx); c.composerKeyDown(held, dcx);
    await done();
    await c.close(dcx);
    assert.deepEqual(dictateCalls(calls).map((x) => x[0]), ["start", "stop", "start", "cancel"]);
  } finally { end(); }
});

// A new card took the keyboard whenever its chat's composer was empty, even from another chat (and
// from a dictation there, which then stopped; 2026-12-03). It now takes it only from its own chat,
// and never while that chat dictates.
test("a new card takes the keyboard only from its own chat, and not while it dictates", async () => {
  const focusCalls = [];
  const setup = (focused) => {
    reset();
    const c = chat();
    c.input = composer("");
    c.composerFocused = focused.composer ?? false;
    c.focus = { is_focused: () => focused.chat ?? false };
    c.cardFocus = { focus: () => focusCalls.push("card"), is_focused: () => false };
    c.dictation = focused.dictation ?? null;
    return c;
  };
  const arrive = async (c, id) => {
    files.set(view(1), line({ k: "permission", request: id, tool: "Bash", input: { command: "ls" } }));
    await c.load(cx);
  };
  await arrive(setup({}), "q1");
  assert.deepEqual(focusCalls, [], "the keyboard is in another chat: it stays there");
  await arrive(setup({ composer: true }), "q2");
  assert.deepEqual(focusCalls, ["card"], "this chat's empty composer: the card takes it");
  await arrive(setup({ chat: true }), "q3");
  assert.deepEqual(focusCalls, ["card", "card"], "this chat itself has it: the card takes it");
  await arrive(setup({ composer: true, dictation: { phase: "listening" } }), "q4");
  assert.deepEqual(focusCalls, ["card", "card"], "dictating here: the composer keeps it");
});

test("a dictation that can't start says why and leaves the text alone", async () => {
  const { c, answers, dcx, done, end } = dictChat("x");
  const notes = [];
  globalThis.__notify = (n) => notes.push(n);
  answers.start = { code: 1, stdout: "", stderr: "Dictation: no Whisper model: download one" };
  try {
    c.composerKeyDown(SPACE, dcx); c.input.replace(" "); c.composerKeyDown(held, dcx);
    await done();
    assert.equal(c.dictation, null);
    assert.equal(c.input.value(), "x");
    assert.match(notes[0]?.body ?? "", /no Whisper model/);
  } finally { end(); delete globalThis.__notify; }
});

test("no dictation on Windows: held Space types as before", async () => {
  const { c, calls, dcx, done, end } = dictChat("", "windows");
  try {
    c.composerKeyDown(SPACE, dcx); c.composerKeyDown(held, dcx);
    await done();
    assert.equal(dcx.stopped, undefined);
    assert.deepEqual(dictateCalls(calls), []);
  } finally { end(); }
});

test("Space starts nothing until a voice model works", async () => {
  const { c, calls, dcx, done, end } = dictChat("");
  try {
    c.voice = { ready: false, problem: "no voice model is installed" };
    c.composerKeyDown(SPACE, dcx); c.composerKeyDown(held, dcx);
    await done();
    assert.equal(dcx.stopped, undefined);
    assert.deepEqual(dictateCalls(calls), []);
    c.voice = null; // not known yet
    c.composerKeyDown(SPACE, dcx); c.composerKeyDown(held, dcx);
    await done();
    assert.deepEqual(dictateCalls(calls), []);
  } finally { end(); }
});

test("the mic button: click to listen, click again to put the words at the cursor", async () => {
  const { c, calls, dcx, done, end } = dictChat("Note:", "linux");
  try {
    c.micClick(dcx);
    await done();
    assert.equal(c.dictation.phase, "listening");
    c.input.replace(" typed meanwhile"); // typing while listening is kept (no Space to undo)
    c.composerKeyDown(SPACE, dcx); c.composerKeyDown(held, dcx);
    assert.equal(dcx.stopped, undefined, "Space types normally while the mic listens");
    c.dictationBlur(dcx);
    assert.equal(c.dictation?.phase, "listening", "clicking elsewhere doesn't stop the mic");
    c.micClick(dcx);
    await done();
    assert.equal(c.input.value(), "Note: typed meanwhile Hello there.");
    assert.deepEqual(dictateCalls(calls).map((x) => x[0]), ["start", "stop"]);
  } finally { end(); }
});

const STATUS = {
  ready: false, active: "parakeet-v3", problem: "no voice model is installed: type /voice in a chat to download one", download: null,
  models: [
    { id: "parakeet-v3", name: "Parakeet v3", languages: "25 European languages, found by itself", size: 487211443, installed: false, active: true, needs: null, downloading: null },
    { id: "whisper-large-v3-turbo", name: "Whisper large-v3-turbo", languages: "99 languages", size: 574041195, installed: true, active: false, needs: "needs whisper.cpp: brew install whisper-cpp", downloading: null },
    { id: "parakeet-en-small", name: "Parakeet small (English)", languages: "English only", size: 108035095, installed: true, active: false, needs: null, downloading: null },
  ],
};

test("/voice's rows: in use, downloaded, needs something, or to download, with sizes", () => {
  const rows = voiceItems(STATUS, null);
  assert.deepEqual(rows.map((r) => r.voice), ["parakeet-v3", "whisper-large-v3-turbo", "parakeet-en-small"]);
  assert.match(rows[0].description, /Download · 487 MB · 25 European/);
  assert.match(rows[1].description, /brew install whisper-cpp/);
  assert.match(rows[2].description, /Downloaded · Enter uses it/);
  const ready = { ...STATUS, models: STATUS.models.map((m) => (m.id === "parakeet-en-small" ? { ...m, active: true } : { ...m, active: false })) };
  assert.match(voiceItems(ready, null)[2].description, /^In use/);
  assert.equal(voiceItems(ready, null)[2].active, true);
  const rowsDl = voiceItems(STATUS, { id: "parakeet-v3", phase: "model", done: 243700000, total: 487211443 } /* just over half: rounds down to 50 */);
  assert.match(rowsDl[0].description, /Downloading 50% of 487 MB/);
  assert.match(voiceItems(STATUS, { id: "parakeet-v3", phase: "runtime", done: 1, total: 20e6 })[0].description, /Downloading sherpa-onnx/);
  assert.match(voiceItems(STATUS, { id: "parakeet-v3", phase: "unpacking" })[0].description, /Unpacking/);
});

function voiceChat(status) {
  const calls = [];
  let current = status;
  globalThis.__exec = async (cmd, args) => {
    calls.push([cmd, ...(args ?? [])]);
    const i = (args ?? []).indexOf("--voice");
    if (i >= 0 && args[i + 1] === "status") return { code: 0, stdout: JSON.stringify(current), stderr: "" };
    if (i >= 0 && args[i + 1] === "use") { current = { ...current, ready: true, active: args[i + 2] }; return { code: 0, stdout: "", stderr: "" }; }
    return { code: 0, stdout: "", stderr: "" };
  };
  const notes = [];
  globalThis.__notify = (n) => notes.push(n);
  globalThis.__window = { platform: "macos" };
  const c = chat();
  c.input = composer("/voice");
  c.input.focus = () => {};
  c.meta = { backend: "claude" };
  const tasks = [];
  const vcx = { notify() {}, sleep: async () => {}, stop_propagation() {}, spawn(f) { const p = f(vcx); tasks.push(p); return p; } };
  const done = async () => { while (tasks.length) await Promise.all(tasks.splice(0)); };
  const end = () => { delete globalThis.__exec; delete globalThis.__notify; delete globalThis.__window; files.clear(); };
  const voiceCalls = () => calls.filter((x) => x.includes("--voice")).map((x) => x.slice(x.indexOf("--voice") + 1));
  return { c, vcx, done, end, notes, voiceCalls, setStatus: (s) => { current = s; } };
}

test("/voice opens its models in the / menu's place", async () => {
  const { c, vcx, done, end } = voiceChat(STATUS);
  try {
    c.slashText = "/voice";
    c.submit(vcx);
    await done();
    assert.equal(c.picker.kind, "voice");
    assert.deepEqual(c.slashList().map((r) => r.voice), ["parakeet-v3", "whisper-large-v3-turbo", "parakeet-en-small"]);
    assert.equal(c.input.value(), "");
  } finally { end(); }
});

test("choosing a downloaded model uses it", async () => {
  const { c, vcx, done, end, voiceCalls } = voiceChat(STATUS);
  try {
    c.slashText = "/voice"; c.submit(vcx); await done();
    c.slashSel = 2; c.submit(vcx); await done();
    assert.deepEqual(voiceCalls().filter((x) => x[0] === "use"), [["use", "parakeet-en-small"]]);
    assert.equal(c.voice.ready, true);
    assert.equal(c.picker.kind, "voice", "stays open, showing the change");
  } finally { end(); }
});

test("choosing a model that needs a program says what to install", async () => {
  const { c, vcx, done, end, notes, voiceCalls } = voiceChat(STATUS);
  try {
    c.slashText = "/voice"; c.submit(vcx); await done();
    c.slashSel = 1; c.submit(vcx); await done();
    assert.deepEqual(voiceCalls().filter((x) => x[0] === "use" || x[0] === "download"), []);
    assert.match(notes[0].body, /brew install whisper-cpp/);
  } finally { end(); }
});

test("choosing a model to download starts it and follows its progress to the end", async () => {
  const { c, vcx, done, end, notes, voiceCalls, setStatus } = voiceChat(STATUS);
  try {
    c.slashText = "/voice"; c.submit(vcx); await done();
    const progress = "/home/test/.local/share/herdr-chat/voice/download.json";
    let polls = 0;
    files.set(progress, JSON.stringify({ id: "parakeet-v3", phase: "model", done: 100, total: 487211443 }));
    vcx.sleep = async () => {
      polls += 1;
      if (polls === 2) {
        files.set(progress, JSON.stringify({ id: "parakeet-v3", phase: "done", done: 487211443, total: 487211443 }));
        setStatus({ ...STATUS, ready: true, problem: null, models: STATUS.models.map((m) => (m.id === "parakeet-v3" ? { ...m, installed: true } : m)) });
      }
    };
    c.slashSel = 0; c.submit(vcx);
    await done();
    assert.deepEqual(voiceCalls().filter((x) => x[0] === "download"), [["download", "parakeet-v3"]]);
    assert.equal(c.voice.ready, true);
    assert.equal(c.voiceDownload, null);
    assert.match(notes.at(-1).title, /Parakeet v3 is ready/);
  } finally { end(); }
});

test("a failed download says why", async () => {
  const { c, vcx, done, end, notes } = voiceChat(STATUS);
  try {
    c.slashText = "/voice"; c.submit(vcx); await done();
    files.set("/home/test/.local/share/herdr-chat/voice/download.json", JSON.stringify({ id: "parakeet-v3", phase: "error", error: "checksum mismatch for x" }));
    c.slashSel = 0; c.submit(vcx);
    await done();
    assert.match(notes.at(-1).body, /checksum mismatch/);
    assert.equal(c.voiceDownload, null);
  } finally { end(); }
});

test("↑↓ move through /voice's rows", async () => {
  const { c, vcx, done, end } = voiceChat(STATUS);
  try {
    c.slashText = "/voice"; c.submit(vcx); await done();
    const start = c.slashSel;
    c.slashMove(1, vcx);
    assert.equal(c.slashSel, (start + 1) % 3);
    c.slashMove(-1, vcx);
    assert.equal(c.slashSel, start);
  } finally { end(); }
});

// A chat with tables spent most of Herdr's ~50 ms redraw budget parsing them again on every redraw
// (2026-12-05: "This view could not be re-rendered · interrupted"): a reply's blocks and each table
// cell are parsed once per text.
test("a reply's blocks and its table cells are parsed once, then reused on the next redraw", () => {
  const text = "Names:\n\n| Name | Note |\n|---|---|\n| **Readback** | [repo](https://github.com/a/b), taken |\n";
  const first = splitBlocks(text);
  assert.equal(splitBlocks(text), first, "the same blocks object again");
  const cell = first[1].rows[1][1];
  assert.equal(tableCell(cell), tableCell(cell), "the same cell object again");
  assert.deepEqual(tableCell(cell).parts.map((p) => p.url ?? null), ["https://github.com/a/b", null]);
});

test("the parse caches stay bounded: past their size they start over", () => {
  let calls = 0;
  const parse = memo((s) => { calls++; return { s }; }, 2);
  parse("a"); parse("a"); parse("b");
  assert.equal(calls, 2);
  parse("c"); // full: starts over with "c"
  parse("a");
  assert.equal(calls, 4);
  assert.equal(parse(undefined).s, "", "undefined parses as empty text, as before");
});

// ---- "Thinking…" while a card waits for the person --------------------------------------------
// A plan (or permission, or question) card waiting for an answer kept the "Thinking…" spinner
// under it, though Claude was waiting for the person, not thinking (2026-12-10).

test("Thinking… shows while a turn runs with nothing streaming, and not while a card waits", () => {
  assert.equal(thinkingShown(true, 0, null), true);
  assert.equal(thinkingShown(true, 2, null), false); // text or a tool is streaming instead
  assert.equal(thinkingShown(false, 0, null), false); // no turn running
  assert.equal(thinkingShown(true, 0, { kind: "permission", tool: "ExitPlanMode" }), false);
  assert.equal(thinkingShown(true, 0, { kind: "permission", tool: "Bash" }), false);
});

// The step a card asks about has no result yet, so its row and its folded run kept spinning while
// the plan waited for approval (2026-12-29). A step still running beside it spins on.
const spinners = (node) => !node || typeof node !== "object" ? 0
  : (node.calls ?? []).filter(([name]) => name === "spin").length + (node.kids ?? []).reduce((n, k) => n + spinners(k), 0);
function drawnSteps(extra) {
  const c = chat();
  c.recs = [{ k: "bridge", event: "start" }, { k: "user", text: "plan it" },
    { k: "assistant", id: "m1", blocks: [{ type: "tool_use", id: "w", name: "Write", input: { file_path: "/p.md", content: "x" } }] },
    { k: "tool_result", id: "w", text: "ok" }, ...extra];
  const { rows, working } = c.history();
  const row = foldRows(rows, working).find((r) => r.kind === "run");
  c.open = new Set([`run-${row.id}`]);
  return { row, spins: spinners(c.workRun(row, "r", {})) };
}
const exitPlan = { k: "assistant", id: "m2", blocks: [{ type: "tool_use", id: "p", name: "ExitPlanMode", input: { plan: "do it" } }] };
const planAsked = { k: "permission", request: "q", tool: "ExitPlanMode", tool_use: "p", input: { plan: "do it" } };

test("no step spins while its plan waits for approval; it does again once answered", () => {
  const waiting = drawnSteps([exitPlan, planAsked]);
  assert.equal(waiting.row.running, false);
  assert.equal(waiting.spins, 0);
  const answered = drawnSteps([exitPlan, planAsked, { k: "answer", request: "q", behavior: "allow" }]);
  assert.equal(answered.row.running, true);
  assert.equal(answered.spins, 2); // the run's line and the step
});

test("a step running beside the one that waits still spins, also in a group", () => {
  const bash = (id) => ({ k: "assistant", id: `m-${id}`, blocks: [{ type: "tool_use", id, name: "Bash", input: { command: id } }] });
  const asked = (id) => ({ k: "permission", request: `q-${id}`, tool: "Bash", tool_use: id, input: { command: id } });
  assert.equal(drawnSteps([bash("a"), bash("b"), asked("b")]).spins, 2); // "a" runs: the run and its group
  assert.equal(drawnSteps([bash("a"), bash("b"), asked("a"), asked("b")]).spins, 0); // both wait
});

// ---- Resume ---------------------------------------------------------------------------------------
// A double-clicked Resume started two bridges on one session 130 ms apart; the chat then tracked the
// one that ended while the other held the session ("open in another chat", 2026-12-21).
async function resumeWith(state, clicks) {
  const starts = [];
  globalThis.__hc = async (args) => {
    if (args[0] === "run") { starts.push(args); await new Promise((r) => setTimeout(r, 20)); return { code: 0, stdout: JSON.stringify({ address: `t${starts.length + 1}` }), stderr: "" }; }
    if (args[0] === "get") return { code: 0, stdout: JSON.stringify({ state: state(args[1]) }), stderr: "" };
    return { code: 1, stdout: "", stderr: "" };
  };
  const c = chat();
  c.meta = { session: "s1", chat: "c1", cwd: "/w", bridge: "t1" };
  try { await Promise.all(Array.from({ length: clicks }, () => c.resume(cx))); } finally { delete globalThis.__hc; }
  return { c, starts };
}

test("a double-clicked Resume starts one bridge", async () => {
  const { c, starts } = await resumeWith(() => "exited", 2);
  assert.equal(starts.length, 1);
  assert.equal(c.meta.bridge, "t2");
});

test("Resume leaves a chat whose bridge still runs alone", async () => {
  const { c, starts } = await resumeWith((address) => (address === "t1" ? "live" : "exited"), 1);
  assert.equal(starts.length, 0);
  assert.equal(c.meta.bridge, "t1");
});

test("Resume works again once a start has finished", async () => {
  const { c, starts } = await resumeWith(() => "exited", 1);
  assert.equal(starts.length, 1);
  globalThis.__hc = async (args) => (args[0] === "run"
    ? { code: 0, stdout: JSON.stringify({ address: "t9" }), stderr: "" }
    : { code: 0, stdout: JSON.stringify({ state: "exited" }), stderr: "" });
  try { await c.resume(cx); } finally { delete globalThis.__hc; }
  assert.equal(c.meta.bridge, "t9");
});

// ---- the composer's buttons in a narrow chat (2026-12-29): they never push it over its margins ----

test("the button row gives up labels, then the usage line, then the model's name, as it narrows", () => {
  const all = { mode: "Auto", model: "Opus 5.6 · Medium", terminal: true, clear: "Clear", remote: true, usage: "5h 29% · 7d 32%", mic: true };
  assert.deepEqual(toolbarFit(0, all), { labels: true, usage: true, model: null, tools: true, mic: true }); // not measured yet
  assert.deepEqual(toolbarFit(900, all), { labels: true, usage: true, model: null, tools: true, mic: true });
  assert.deepEqual(toolbarFit(600, all), { labels: false, usage: true, model: null, tools: true, mic: true });
  assert.deepEqual(toolbarFit(480, all), { labels: false, usage: false, model: null, tools: true, mic: true });
  const cut = toolbarFit(380, all);
  assert.equal(cut.usage, false);
  assert.ok(cut.model >= 40 && cut.model < 119, String(cut.model));
  assert.deepEqual(toolbarFit(200, all), { labels: false, usage: false, model: 0, tools: false, mic: true });
  assert.equal(toolbarFit(120, all).mic, false);
  // What is not shown takes no room.
  assert.deepEqual(toolbarFit(480, { ...all, remote: false, usage: "", mic: false }), { labels: true, usage: true, model: null, tools: true, mic: true });
  // The question before clearing keeps its words, and their room is counted.
  assert.ok(toolbarFit(380, { ...all, clear: "Clear chat?" }).model < cut.model);
});
