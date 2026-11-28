// herdr-chat: Claude Code as a chat, in place of its terminal.
//
// Two roles, one mod:
// - Launcher (`mod.open herdr-chat`, an invisible overlay): makes a chat tab in the shown space.
//   The tab's only pane is this mod; a bridge (bridge.py) runs Claude Code headless as a
//   herdr-core terminal without a pane, and writes the chat's status to status.json for layouts'
//   agent lists. Then it closes itself.
// - Switch (the same overlay with props {switch: <tab>}): replaces that chat's tab by one running
//   Claude Code's terminal app (`claude --resume`), or a tab running Claude Code by a chat (its
//   transcript becomes the chat's history). One mode at a time, as in Orca.
// - Chat (a mod pane with props {session, cwd}): follows the bridge's compact view files and
//   draws the conversation; the composer, Stop and the permission buttons drop JSON messages
//   into the bridge's inbox. See docs/protocol.md.
//
// Everything is drawn from theme() colours, so it follows any layout's theme.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle, TextView, Textarea, TextareaState, Popover } from "gpui-base";
import { theme, props, panes, spaces, terminals, run, exec, hc, home, appHome, readTextFile, writeTextFile, watchFolder,
  closeOverlay, openOverlay, checking, settings, notify, nextCommand, shared, setShared } from "herdr";

const ICONS = "mods/workspace-chrome"; // Herdr's own icons, in every install
const MAX_WIDTH = 760;                  // the conversation's column, as Claude's apps keep it
// The switch runs in this mod as an invisible overlay, so it outlives the tab it replaces. 2x2px
// with no frame: Herdr reads a width or height up to 1 as a share of the window, so "1x1" was a
// window-sized overlay whose frame drew a grey line across the window while it worked.
const SWITCHER = (tab) => ({ mod: "herdr-chat", kind: "popup", width: 2, height: 2, frame: "none", props: { switch: tab } });
const tint = (hex, a) => String(hex ?? "#000000").slice(0, 7) + Math.round(a * 255).toString(16).padStart(2, "0");
const stateDir = (session) => `${home()}/.local/state/herdr-chat/${session}`;
const bridgePath = () => `${appHome()}/mods/herdr-chat/bridge.py`;
const sleep = (cx, ms) => cx.sleep(ms);

function uuid() {
  const h = [...Array(32)].map(() => Math.floor(Math.random() * 16).toString(16));
  h[12] = "4"; h[16] = "89ab"[Math.floor(Math.random() * 4)];
  const s = h.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

// Polls `test` until it's true or `ms` have passed.
async function until(cx, test, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(cx, 50)) if (test()) return true;
  return test();
}

// Starts the bridge as a herdr-core terminal outside Herdr's spaces and tabs: no herdr.space /
// herdr.tab labels, so it never gets a pane (adopting it into the tab and parking it after showed
// the tab split for a moment). Herdr's own agent lists don't see it either way; the bridge writes
// the chat's status to status.json, which layouts can show (Adwaita for Herdr does).
async function startBridge(cx, { session, cwd, resume, importing, mode }) {
  const args = ["run", "--bg", "--json", "--no-parent", "--label", `herdr-chat=${session}`,
    "--", "python3", bridgePath(), "--state", stateDir(session), "--session", session, "--cwd", cwd];
  if (resume) args.push("--resume");
  if (importing) args.push("--import");
  if (mode && mode !== "default") args.push("--mode", mode);
  const r = await hc(args);
  if (r.code !== 0) throw new Error(r.stderr || "Couldn't start the bridge");
  return JSON.parse(r.stdout).address;
}

// Writes a chat's record (writeTextFile replaces a file only given its current text).
async function saveMeta(session, meta) {
  const path = `${stateDir(session)}/meta.json`;
  await writeTextFile(path, JSON.stringify(meta), await readTextFile(path));
}

// The chats' records (meta.json), to find the one a tab holds.
async function metas() {
  const r = await exec("sh", ["-c", 'for f in "$1"/*/meta.json; do [ -f "$f" ] && cat "$f" && echo; done', "sh", `${home()}/.local/state/herdr-chat`]);
  return r.stdout.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
// A Herdr terminal (in terminals()), or the bridge (outside Herdr's world: asked of herdr-core).
const alive = (address) => terminals().some((t) => t.address === address && t.state === "live");
async function bridgeAlive(address) {
  if (!address) return false;
  try { const r = await hc(["get", address, "--json"]); return r.code === 0 && JSON.parse(r.stdout).state === "live"; } catch { return false; }
}
// Claude Code keeps a folder's sessions in ~/.claude/projects/<the path, non-alphanumerics as "-">.
const projectDir = (cwd) => `${home()}/.claude/projects/${cwd.replace(/[^A-Za-z0-9]/g, "-")}`;

// Claude Code's permission modes the chat offers (in Shift+Tab order, as the terminal app cycles).
// bypassPermissions is left out: Claude Code refuses it unless the session was started with
// --dangerously-skip-permissions.
const MODES = [
  { id: "default", label: "Ask first", detail: "Asks before editing files or running commands" },
  { id: "acceptEdits", label: "Accept edits", detail: "Edits files without asking; asks before commands" },
  { id: "auto", label: "Auto", detail: "A classifier approves or declines each step" },
  { id: "plan", label: "Plan", detail: "Explores and plans; changes nothing until you approve" },
];
const modeOf = (id) => MODES.find((m) => m.id === id) ?? MODES[0];
// New chats start in the mode chosen last.
const defaultMode = () => (MODES.some((m) => m.id === shared("herdr-chat.mode")) ? shared("herdr-chat.mode") : "default");

// Tool calls in a line, as Claude's apps word them.
function toolLine(name, input, cwd) {
  const rel = (p) => (p && cwd && String(p).startsWith(cwd + "/") ? String(p).slice(cwd.length + 1) : p);
  const first = (s) => String(s ?? "").split("\n")[0];
  switch (name) {
    case "Bash": return [input?.description || `Ran ${first(input?.command)}`, "terminal"];
    case "Read": return [`Read ${rel(input?.file_path)}`, "file-text"];
    case "Write": return [`Wrote ${rel(input?.file_path)}`, "square-pen"];
    case "Edit": case "MultiEdit": return [`Edited ${rel(input?.file_path)}`, "square-pen"];
    case "Glob": return [`Found files: ${input?.pattern}`, "search"];
    case "Grep": return [`Searched for ${input?.pattern}`, "search"];
    case "WebFetch": return [`Fetched ${input?.url}`, "search"];
    case "WebSearch": return [`Searched the web: ${input?.query}`, "search"];
    case "TodoWrite": return ["Updated the to-do list", "check"];
    case "Task": case "Agent": return [`Agent: ${input?.description ?? ""}`, "layers"];
    default: return [name, "square"];
  }
}

export default class Chat extends View {
  init(_props, cx) {
    const p = props() ?? {};
    if (p.switch) { if (!checking()) this.switchTab(p.switch, cx); return; }
    if (!p.session) { if (!checking()) this.launch(cx); return; }
    this.session = p.session;
    this.cwd = p.cwd;
    this.dir = stateDir(p.session);
    this.chunks = [];        // view files read so far (the last one may still grow)
    this.live = {};
    this.open = new Set();   // expanded tool rows
    this.sent = 0;
    this.scroll = ScrollHandle.new();
    this.input = TextareaState.new({ placeholder: "Reply to Claude…" });
    this.input.set_auto_grow(1, 10);
    this.input.on("submit", (_e, cx) => this.submit(cx));
    // Shift+Tab cycles the permission mode, as in Claude Code's terminal app. The text field
    // (gpui-component's Input, key context "Input") binds Shift+Tab to outdent itself, so a key
    // handler around it never hears it, and neither does Herdr's keys.json. A binding in the same
    // context, scoped to inputs inside this composer and added later, wins there; its action
    // travels outward from the field to the composer's on_action. Bound once per app (the keymap
    // is the application's).
    // The chat itself takes the keyboard when clicked outside the composer (track_focus below), so
    // Shift+Tab works there too: bound in the chat's own key context ("HerdrChat").
    this.focus = cx.focus_handle();
    if (!checking() && !globalThis.__herdrChatKeys3) {
      globalThis.__herdrChatKeys3 = true;
      // The field's own context name isn't documented: bound under the names it may have (2026-11-28:
      // one of them catches Shift+Tab with the cursor in the composer; "Parent > Child" is GPUI's
      // syntax, a space between them doesn't parse).
      try {
        cx.bind_keys([
          { keystroke: "shift-tab", action: "herdr-chat-cycle-mode", context: "HerdrChat" },
          ...["Input", "TextArea", "Textarea", "Editor"].map((c) => ({ keystroke: "shift-tab", action: "herdr-chat-cycle-mode", context: `HerdrChatComposer > ${c}` })),
        ]);
      } catch { globalThis.__herdrChatKeys3 = false; }
    }
    if (checking()) return;
    // A chat opened by a switch starts its bridge a moment later: the "not running" bar waits a
    // little rather than flash during that.
    this.openedAt = Date.now();
    cx.timer.after(4100, (cx) => cx.notify());
    this.load(cx);
    // Commands from keys.json (mod:herdr-chat) or herdr-app do: herdr-chat.mode (Shift+Tab: the
    // text field keeps Tab keys to itself, so the composer never hears them) cycles the permission
    // mode; herdr-chat.terminal continues this chat in the terminal app.
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "mode") this.cycleMode(cx);
        if (command === "terminal" && this.meta?.tab) openOverlay(SWITCHER(this.meta.tab));
      }
    });
    cx.spawn(async (cx) => {
      for (;;) {
        await watchFolder(this.dir);
        await this.load(cx);
      }
    });
  }

  // ---- launcher ----------------------------------------------------------------------------

  async launch(cx) {
    const overlay = props()?.overlay;
    try {
      const space = spaces().find((s) => s.active);
      if (!space) throw new Error("No space is shown");
      const focused = panes().find((x) => x.focused && x.cwd);
      const cwd = focused?.cwd || space.folder || home();
      const session = uuid();
      await exec("mkdir", ["-p", `${stateDir(session)}/inbox`]);
      const before = new Set((space.tabs ?? []).map((t) => t.id));
      run("tab.new", { name: "Chat", mod: "herdr-chat", props: { session, cwd }, focus: true });
      let tab = null;
      await until(cx, () => (tab = (spaces().find((s) => s.id === space.id)?.tabs ?? []).find((t) => !before.has(t.id))?.id ?? null), 4000);
      if (!tab) throw new Error("The chat tab didn't appear");
      const bridge = await startBridge(cx, { session, cwd, space: space.id, tab, resume: false, mode: defaultMode() });
      await saveMeta(session, { session, cwd, space: space.id, tab, bridge, mode: "chat" });
    } catch (e) {
      notify({ title: "Couldn't start a chat", body: String(e?.message ?? e), level: "error" });
    } finally {
      if (overlay) closeOverlay(overlay);
    }
  }

  // ---- switching a tab between chat and terminal ----------------------------------------------

  // Replaces a tab by a new one in the same place, holding `spec` (tab.new's argv or mod): the
  // content never shares a tab, which would show Herdr's split chrome (a grey line) for a moment.
  // A name the person gave the tab stays; otherwise `name` (or Herdr's own naming).
  async replaceTab(cx, oldTab, spec, name) {
    const space = spaces().find((sp) => (sp.tabs ?? []).some((t) => t.id === oldTab));
    if (!space) throw new Error("The tab is gone");
    const old = space.tabs.find((t) => t.id === oldTab);
    const keep = old.named && old.name !== "Chat" ? old.name : name;
    const before = new Set(space.tabs.map((t) => t.id));
    run("tab.new", { ...spec, space: space.id, focus: true, ...(keep ? { name: keep } : {}) });
    let fresh = null;
    await until(cx, () => (fresh = (spaces().find((sp) => sp.id === space.id)?.tabs ?? []).find((t) => !before.has(t.id))?.id ?? null), 4000);
    if (!fresh) throw new Error("The new tab didn't open");
    const at = (spaces().find((sp) => sp.id === space.id)?.tabs ?? []).findIndex((t) => t.id === oldTab);
    if (at >= 0) run("tab.move", { id: fresh, index: at + 1 }); // into the old tab's place (1-based)
    run("tab.close", { id: oldTab, confirmed: true });
    return { tab: fresh, space: space.id };
  }

  async switchTab(tab, cx) {
    const overlay = props()?.overlay;
    try {
      const inTab = panes().filter((x) => x.tab === tab);
      const chatPane = inTab.find((x) => x.mod === "herdr-chat");
      const meta = (await metas()).find((m) => m.tab === tab);
      if (chatPane) {
        // Chat → terminal: end the bridge (Claude Code saves the session), then replace the chat's
        // tab by one running the terminal app on the same session, in the chat's folder.
        if (!meta) throw new Error("This chat has no record");
        if (await bridgeAlive(meta.bridge)) {
          await hc(["kill", meta.bridge]);
          let gone = false;
          for (const end = Date.now() + 8000; Date.now() < end && !gone; await sleep(cx, 150)) gone = !(await bridgeAlive(meta.bridge));
          if (!gone) throw new Error("Claude Code didn't stop");
        }
        const fresh = await this.replaceTab(cx, tab, { folder: meta.cwd, argv: ["claude", "--resume", meta.session] }, null);
        await saveMeta(meta.session, { ...meta, ...fresh, mode: "terminal", bridge: null });
      } else {
        // Terminal → chat: only between turns. The session: this tab's chat record if it was a
        // chat before, else the folder's most recent Claude Code session.
        const cli = inTab.find((x) => x.terminal && (x.app === "claude-code" || x.program?.key === "claude"));
        if (!cli) throw new Error("This tab isn't running Claude Code");
        if (cli.status === "working" || cli.status === "blocked") throw new Error("Claude is busy: switch when it's done");
        const cwd = cli.cwd || meta?.cwd;
        let session = meta?.session;
        if (!session) {
          const r = await exec("sh", ["-c", 'ls -t "$1"/*.jsonl 2>/dev/null | head -1', "sh", projectDir(cwd)]);
          session = r.stdout.trim().split("/").pop().replace(/\.jsonl$/, "") || null;
        }
        if (!session) throw new Error("No Claude Code session found for this folder");
        await exec("mkdir", ["-p", `${stateDir(session)}/inbox`]);
        const fresh = await this.replaceTab(cx, tab, { mod: "herdr-chat", props: { session, cwd } }, "Chat");
        // Closing the old tab ended the terminal app; then the session is free to resume headless.
        await until(cx, () => !alive(cli.terminal), 5000);
        const bridge = await startBridge(cx, { session, cwd, ...fresh, resume: true, importing: true, mode: defaultMode() });
        await saveMeta(session, { session, cwd, ...fresh, bridge, mode: "chat" });
      }
    } catch (e) {
      notify({ title: "Couldn't switch", body: String(e?.message ?? e), level: "error" });
    } finally {
      if (overlay) closeOverlay(overlay);
    }
  }

  // ---- following the bridge -----------------------------------------------------------------

  async load(cx) {
    // Finished chunks never change: read only the last one again, and any new ones.
    for (let n = Math.max(1, this.chunks.length); ; n++) {
      const text = await readTextFile(`${this.dir}/view-${String(n).padStart(4, "0")}.jsonl`);
      if (text === null) break;
      this.chunks[n - 1] = text;
    }
    try { this.live = JSON.parse((await readTextFile(`${this.dir}/live.json`)) || "{}"); } catch { this.live = {}; }
    try { this.meta = JSON.parse((await readTextFile(`${this.dir}/meta.json`)) || "null"); } catch { /* keep */ }
    this.loaded = true;
    const count = this.chunks.reduce((n, c) => n + c.length, 0) + JSON.stringify(this.live).length;
    if (count !== this.seen) { this.seen = count; this.follow = true; }
    cx.notify();
  }

  records() {
    const out = [];
    for (const chunk of this.chunks) for (const line of chunk.split("\n")) {
      if (!line) continue;
      try { out.push(JSON.parse(line)); } catch { /* a line being written */ }
    }
    return out;
  }

  // Turns the records into what the chat shows, in order.
  model() {
    const items = [], results = new Map(), answers = new Map();
    let working = false, running = false, init = null, ended = null, mode = null;
    const recs = this.records();
    for (const r of recs) {
      if (r.k === "tool_result") results.set(r.id, r);
      if (r.k === "answer") answers.set(r.request, r.behavior);
    }
    for (const r of recs) {
      if (r.parent) continue; // a sub-agent's own steps: its Agent row stands for them
      // Everything before a start is finished history (imported transcripts have no turn results).
      if (r.k === "bridge" && r.event === "start") { running = true; ended = null; working = false; }
      if (r.k === "bridge" && r.event === "exit") { running = false; working = false; ended = r; }
      if (r.k === "bridge" && r.event === "error") items.push({ kind: "error", text: r.message });
      if (r.k === "init") { init = r; mode = r.mode ?? mode; }
      if (r.k === "mode") mode = r.mode;
      if (r.k === "user") { items.push({ kind: "user", text: r.text }); working = true; }
      if (r.k === "assistant") for (const b of r.blocks ?? []) {
        if (b.type === "text" && b.text.trim()) items.push({ kind: "text", text: b.text, id: `${r.id}-${items.length}` });
        if (b.type === "thinking" && b.text.trim()) items.push({ kind: "thinking", text: b.text, id: `${r.id}-${items.length}` });
        if (b.type === "tool_use") items.push({ kind: "tool", id: b.id, name: b.name, input: b.input, result: results.get(b.id) });
      }
      if (r.k === "permission") items.push({ kind: "permission", ...r, answer: answers.get(r.request) });
      if (r.k === "result") {
        working = false;
        if (r.error && r.reason !== "aborted_streaming") items.push({ kind: "error", text: `The turn ended with an error (${r.subtype}).` });
        if (r.reason === "aborted_streaming") items.push({ kind: "note", text: "Stopped" });
      }
    }
    // Sent messages Claude Code hasn't echoed yet: shown at the end, and the chat counts as working.
    // Claude Code echoes them in order, so each new echo retires the oldest pending one.
    this.userCount = recs.filter((r) => r.k === "user").length;
    if (this.pending?.length) {
      const arrived = Math.max(0, this.userCount - (this.echoBase ?? this.userCount));
      if (arrived) { this.pending.splice(0, arrived); this.echoBase += arrived; }
      if (!this.pending.length) this.echoBase = null;
    }
    for (const text of this.pending ?? []) { items.push({ kind: "user", text }); working = true; }
    this.mode = this.pendingMode ?? mode ?? "default";
    if (this.pendingMode && this.pendingMode === mode) this.pendingMode = null;
    return { items, working, running, init, ended };
  }

  // ---- sending ------------------------------------------------------------------------------

  async send(obj) {
    const name = `${Date.now()}-${String(this.sent++).padStart(4, "0")}.json`;
    await writeTextFile(`${this.dir}/inbox/${name}`, JSON.stringify(obj) + "\n", null);
  }

  submit(cx) {
    const text = this.input.value().trim();
    if (!text) return;
    this.input.set_value("");
    this.follow = true;
    // Shown at once, as Claude's apps do, until Claude Code echoes it back (then it's in the records).
    (this.pending ??= []).push(text);
    this.echoBase ??= this.userCount ?? 0; // user messages echoed before the first pending one
    this.send({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null });
    cx.notify();
  }

  setMode(id, cx) {
    this.menuOpen = false;
    this.pendingMode = id; // shown at once; Claude Code confirms with a status event
    setShared("herdr-chat.mode", id);
    this.send({ type: "control_request", request_id: `mode-${Date.now()}`, request: { subtype: "set_permission_mode", mode: id } });
    cx?.notify();
  }

  cycleMode(cx) {
    const at = MODES.findIndex((m) => m.id === this.mode);
    this.setMode(MODES[(at + 1) % MODES.length].id, cx);
  }

  stop() { this.send({ type: "control_request", request_id: `stop-${Date.now()}`, request: { subtype: "interrupt" } }); }

  answer(item, behavior, always, message) {
    const response = behavior === "allow"
      ? { behavior: "allow", updatedInput: item.input ?? {}, ...(always && item.suggestions?.length ? { updatedPermissions: item.suggestions } : {}) }
      : { behavior: "deny", message: message ?? "The user declined this." };
    this.send({ type: "control_response", response: { subtype: "success", request_id: item.request, response } });
  }

  async resume(cx) {
    const m = this.meta;
    if (!m) return;
    try { m.bridge = await startBridge(cx, { ...m, resume: true, mode: this.mode }); await saveMeta(this.session, m); }
    catch (e) { notify({ title: "Couldn't resume the chat", body: String(e?.message ?? e), level: "error" }); }
  }

  // ---- drawing ------------------------------------------------------------------------------

  render() {
    const t = theme();
    if (!this.session) return div();
    // Nothing until the history is read: an empty "What can I help with?" would flash first.
    if (!this.loaded) return div().size_full().bg(t.background);
    const { items, working, running, ended } = this.model();
    const live = (this.live?.blocks ?? []).filter((b) => (b.text ?? "").trim() || b.type === "tool_use");
    if (this.follow) { this.follow = false; this.scroll.scroll_to_bottom(); }
    const column = (el) => h_flex().w_full().justify_center().child(el.w_full().max_w(MAX_WIDTH));
    const rows = items.map((it, i) => this.item(it, i, t));
    for (const [i, b] of live.entries()) rows.push(this.item(
      b.type === "tool_use" ? { kind: "tool", id: b.id ?? `live-${i}`, name: b.name, input: {}, live: true }
        : { kind: b.type === "thinking" ? "thinking" : "text", text: b.text, id: `live-${i}`, live: true }, items.length + i, t));
    if (working && !live.length) rows.push(div().id("chat-wait").py(6).text_color(t.dim).child(
      h_flex().gap(8).items_center().child(svg(`${ICONS}/spinner.svg`).size(14).text_color(t.working).spin(900)).child("Thinking…")));
    const empty = !items.length && !live.length;
    return v_flex().id("chat").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(15)
      // A click outside the composer gives the chat the keyboard (the composer stops its own presses,
      // so its text field keeps the keyboard when clicked); Shift+Tab then reaches "HerdrChat".
      .track_focus(this.focus).key_context("HerdrChat")
      .on_mouse_down("left", () => this.focus.focus())
      .on_action("herdr-chat-cycle-mode", (_e, cx) => this.cycleMode(cx))
      .child(div().id("chat-scroll").flex_1().min_h(0).overflow_y_scroll().track_scroll(this.scroll)
        .child(empty
          ? v_flex().size_full().min_h(300).items_center().justify_center().gap(8)
              .child(div().text_size(22).font_bold().child("What can I help with?"))
              .child(div().text_color(t.dim).child(this.cwd ?? ""))
          : column(v_flex().px(24).pt(24).pb(32).gap(14).children(rows))))
      .when(Boolean(ended) && !running && Date.now() - (this.openedAt ?? 0) > 4000, (el) => el.child(column(h_flex().mx(24).mb(8).px(14).py(10).gap(10).items_center().rounded(10)
        .bg(t.raised).border_1().border_color(t.border)
        .child(div().flex_1().text_color(t.muted).child("Claude Code isn't running for this chat."))
        .child(this.button(t, "chat-resume", "Resume", false, (_e, cx) => this.resume(cx))))))
      .child(column(this.composer(t, working)));
  }

  button(t, id, label, primary, onClick) {
    return div().id(id).h(30).px(12).flex().items_center().rounded(8).cursor_pointer().text_size(13.5).font_bold()
      .bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
      .when(!primary, (el) => el.border_1().border_color(t.border))
      .hover((s) => s.opacity(0.88)).on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(onClick).child(label);
  }

  composer(t, working) {
    const roundButton = (id, icon, tip, onClick, filled) => div().id(id).size(32).flex_none().flex().items_center().justify_center().rounded_full()
      .cursor_pointer().bg(filled ? t.solid : tint(t.foreground, 0.08)).text_color(filled ? t.solid_foreground : t.foreground)
      .hover((s) => s.opacity(0.85)).tooltip(tip).on_click(onClick).child(icon);
    const current = modeOf(this.mode);
    const menu = v_flex().w(320).p(6).rounded(12).bg(t.popover).border_1().border_color(t.border).shadow_lg().text_size(14)
      .children(MODES.map((m) => h_flex().id(`chat-mode-${m.id}`).px(10).py(8).gap(10).rounded(8).items_center().cursor_pointer()
        .hover((s) => s.bg(tint(t.foreground, 0.08))).on_click((_e, cx) => this.setMode(m.id, cx))
        .child(v_flex().flex_1().min_w(0).child(div().font_bold().child(m.label)).child(div().text_size(12.5).text_color(t.dim).child(m.detail)))
        .child(m.id === current.id ? svg(`${ICONS}/check.svg`).size(14).text_color(t.accent) : div().w(14))))
      .child(div().px(10).pt(4).pb(2).text_size(12).text_color(t.dim).child("Shift+Tab switches modes"));
    const modeButton = Popover.new("chat-mode-menu").anchor("bottom_left")
      .open(Boolean(this.menuOpen)).on_open_change((open, cx) => { this.menuOpen = open; cx.notify(); })
      .trigger(div().id("chat-mode").flex_none().h(28).px(10).gap(6).flex().items_center().rounded(8).cursor_pointer()
        .text_size(12.5).text_color(this.mode === "default" ? t.muted : t.accent)
        .bg(this.mode === "default" ? tint(t.foreground, 0) : tint(t.accent, 0.12))
        .hover((s) => s.bg(tint(t.foreground, 0.08)))
        // The press stops here, so the popover doesn't also open itself on it (its toggle and this one
        // cancelled out: the menu closed again at once). This click alone opens and closes it.
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { this.menuOpen = !this.menuOpen; cx.notify(); })
        .child(current.label).child(svg(`${ICONS}/chevron-down.svg`).size(12)))
      .content(menu);
    return v_flex().id("chat-composer").mx(24).mb(16).p(10).gap(6).rounded(18).bg(t.raised).border_1().border_color(t.border)
      .key_context("HerdrChatComposer")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(Textarea.new(this.input).w_full().text_size(15))
      .child(h_flex().items_center().gap(8)
        .child(modeButton)
        .child(div().id("chat-to-terminal").flex_none().h(28).px(10).gap(6).flex().items_center().rounded(8).cursor_pointer()
          .text_size(12.5).text_color(t.muted).hover((s) => s.bg(tint(t.foreground, 0.08)).text_color(t.foreground))
          .tooltip("Continue this conversation in Claude Code's terminal app")
          .when(!working && Boolean(this.meta?.tab), (el) => el.on_click(() => openOverlay(SWITCHER(this.meta.tab))))
          .when(working, (el) => el.opacity(0.4))
          .child(svg(`${ICONS}/terminal.svg`).size(14)).child("Terminal"))
        .child(div().flex_1().text_size(12.5).text_color(t.dim).child(working ? "Claude is working…" : ""))
        .child(working
          ? roundButton("chat-stop", div().size(10).rounded(2).bg(t.foreground), "Stop", () => this.stop(), false)
          : roundButton("chat-send", svg(`${ICONS}/chevron-right.svg`).size(16), "Send", (_e, cx) => this.submit(cx), true)));
  }

  item(it, i, t) {
    const id = `chat-${i}`;
    if (it.kind === "user") return h_flex().id(id).w_full().justify_end()
      .child(div().max_w(560).px(16).py(10).rounded(18).bg(tint(t.foreground, 0.08))
        .child(TextView.markdown(`${id}-md`, it.text).selectable(true)));
    if (it.kind === "text") return div().id(id).w_full().child(TextView.markdown(`${id}-md`, it.text).selectable(true));
    if (it.kind === "thinking") {
      const open = this.open.has(`think-${it.id}`);
      return v_flex().id(id).gap(6)
        .child(h_flex().id(`${id}-head`).gap(6).items_center().cursor_pointer().text_color(t.dim).text_size(13.5)
          .on_click((_e, cx) => { open ? this.open.delete(`think-${it.id}`) : this.open.add(`think-${it.id}`); cx.notify(); })
          .child(svg(`${ICONS}/chevron-${open ? "down" : "right"}.svg`).size(12)).child(it.live ? "Thinking…" : "Thought"))
        .when(open, (el) => el.child(div().pl(18).text_color(t.muted).text_size(13.5).child(TextView.markdown(`${id}-md`, it.text))));
    }
    if (it.kind === "tool") return this.tool(it, id, t);
    if (it.kind === "permission") return this.permission(it, id, t);
    if (it.kind === "error") return div().id(id).px(14).py(10).rounded(10).bg(tint(t.ansi1, 0.12)).text_color(t.foreground).child(it.text);
    return div().id(id).text_size(13).text_color(t.dim).child(it.text);
  }

  // Plan mode's end: Claude's plan, to approve (it then works in the mode it asks to switch to) or
  // to send back.
  planCard(it, id, t) {
    if (it.answer) return h_flex().id(id).gap(8).items_center().text_size(13).text_color(t.dim)
      .child(svg(`${ICONS}/${it.answer === "allow" ? "check" : "x"}.svg`).size(13)).child(it.answer === "allow" ? "Plan approved" : "Kept planning");
    return v_flex().id(id).p(16).gap(12).rounded(12).bg(t.raised).border_1().border_color(tint(t.accent, 0.5))
      .child(div().font_bold().child("Claude's plan"))
      .child(TextView.markdown(`${id}-plan`, String(it.input?.plan ?? "")).selectable(true))
      .child(h_flex().gap(8)
        .child(this.button(t, `${id}-approve`, "Approve plan", true, () => this.answer(it, "allow", true)))
        .child(this.button(t, `${id}-keep`, "Keep planning", false, () => this.answer(it, "deny", false, "The user wants to keep planning: ask what to change, then revise the plan."))));
  }

  tool(it, id, t) {
    const [line, icon] = toolLine(it.name, it.input, this.cwd);
    const open = this.open.has(it.id), done = Boolean(it.result), failed = it.result?.error;
    const mono = settings()?.font_family;
    const block = (text) => div().w_full().px(12).py(8).rounded(8).bg(tint(t.foreground, 0.05)).font_family(mono).text_size(12.5)
      .text_color(t.muted).child(String(text ?? ""));
    const diff = (it.name === "Edit" && it.input?.old_string != null) ? v_flex().w_full().rounded(8).overflow_hidden().font_family(mono).text_size(12.5)
      .children([...String(it.input.old_string).split("\n").map((l, k) => div().id(`${id}-o${k}`).px(12).bg(tint(t.ansi1, 0.12)).child(`− ${l}`)),
        ...String(it.input.new_string ?? "").split("\n").map((l, k) => div().id(`${id}-n${k}`).px(12).bg(tint(t.ansi2, 0.12)).child(`+ ${l}`))]) : null;
    return v_flex().id(id).gap(6)
      .child(h_flex().id(`${id}-head`).gap(8).items_center().cursor_pointer().text_size(13.5).text_color(failed ? t.ansi1 : t.muted)
        .on_click((_e, cx) => { open ? this.open.delete(it.id) : this.open.add(it.id); cx.notify(); })
        .child(done ? svg(`${ICONS}/${icon}.svg`).size(14).flex_none() : svg(`${ICONS}/spinner.svg`).size(14).flex_none().text_color(t.working).spin(900))
        .child(div().flex_1().min_w(0).truncate().child(line))
        .child(svg(`${ICONS}/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim)))
      .when(open, (el) => el.child(v_flex().pl(22).gap(6)
        .when(Boolean(diff), (e) => e.child(diff))
        .when(!diff && it.input && Object.keys(it.input).length > 0, (e) => e.child(block(it.name === "Bash" ? it.input.command : JSON.stringify(it.input, null, 2))))
        .when(Boolean(it.result?.text), (e) => e.child(block(it.result.text)))));
  }

  permission(it, id, t) {
    if (it.tool === "ExitPlanMode") return this.planCard(it, id, t);
    const [line] = toolLine(it.tool, it.input, this.cwd);
    const mono = settings()?.font_family;
    const detail = it.tool === "Bash" ? it.input?.command : it.input?.file_path ?? JSON.stringify(it.input ?? {});
    if (it.answer) return h_flex().id(id).gap(8).items_center().text_size(13).text_color(t.dim)
      .child(svg(`${ICONS}/${it.answer === "allow" ? "check" : "x"}.svg`).size(13)).child(`${it.answer === "allow" ? "Allowed" : "Declined"}: ${line}`);
    return v_flex().id(id).p(14).gap(10).rounded(12).bg(t.raised).border_1().border_color(tint(t.blocked, 0.6))
      .child(div().font_bold().child(`Allow Claude to ${it.description ? it.description.charAt(0).toLowerCase() + it.description.slice(1) : line}?`))
      .child(div().px(12).py(8).rounded(8).bg(tint(t.foreground, 0.05)).font_family(mono).text_size(12.5).text_color(t.muted).child(String(detail ?? "")))
      .child(h_flex().gap(8)
        .child(this.button(t, `${id}-allow`, "Allow", true, () => this.answer(it, "allow", false)))
        .when(it.suggestions?.length > 0, (el) => el.child(this.button(t, `${id}-always`, "Allow for this chat", false, () => this.answer(it, "allow", true))))
        .child(this.button(t, `${id}-deny`, "Decline", false, () => this.answer(it, "deny"))));
  }
}
