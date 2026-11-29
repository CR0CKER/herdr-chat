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
const div = inert, svg = inert, v_flex = inert, h_flex = inert, TextView = {}, Textarea = {}, TextareaState = {}, Popover = {};
const ScrollHandle = { new: () => ({}) };
const theme = () => ({}), props = () => ({}), panes = () => [], spaces = () => [], terminals = () => [];
const run = inert, exec = inert, hc = inert, home = () => "/home/test", appHome = () => "/app";
const readTextFile = async (path) => (files.has(path) ? files.get(path) : null);
const writeTextFile = inert, watchFolder = inert;
`;
const body = source.replace(/^import[\s\S]*?from\s+"[^"]+";\s*$/gm, "");
const missing = [...source.matchAll(/^import\s*\{([\s\S]*?)\}\s*from/gm)].flatMap((m) => m[1].split(",").map((x) => x.trim()).filter(Boolean))
  .filter((name) => !new RegExp(`\\b(const|class)\\s+${name}\\b|\\b${name}\\s*=`).test(stubs));
const extra = missing.map((name) => `const ${name} = () => {};`).join("\n");
const dir = mkdtempSync(join(tmpdir(), "herdr-chat-view-"));
const modPath = join(dir, "main.mjs");
writeFileSync(modPath, `${stubs}\n${extra}\n${body}`);
const { default: Chat, splitFileRefs } = await import(modPath);
rmSync(dir, { recursive: true });

const DIR = "/state/s1";
const cx = { notify() {} };

function chat() {
  const c = Object.create(Chat.prototype);
  Object.assign(c, { dir: DIR, cwd: "/work/demo", chunks: [], recs: [], parsed: [], version: 0, bridges: 0, live: {}, stick: true });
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
  assert.equal(c.bridges, 1);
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

test("the rows are rebuilt only when new records arrived", async () => {
  reset();
  const c = chat();
  files.set(view(1), line({ k: "user", text: "hi" }));
  await c.load(cx);
  let builds = 0;
  const history = c.history;
  c.history = function () { builds++; return history.call(this); };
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
    focus: () => { state.focused = true; },
  };
}

test("dropped files become @ references, relative inside the chat's folder, quoted when needed", () => {
  const c = chat();
  c.input = composer("look at");
  c.dropFiles(["/work/demo/src/a.js", "/elsewhere/My File.png", '/x/a"b.txt'], cx);
  assert.equal(c.input.state.text, 'look at @src/a.js @"/elsewhere/My File.png" @"/x/a\\"b.txt" ');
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

test("escaped quotes in a quoted reference are read back", () => {
  assert.deepEqual(splitFileRefs('@"/x/a\\"b.txt"').files, [{ path: '/x/a"b.txt', name: 'a"b.txt' }]);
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
