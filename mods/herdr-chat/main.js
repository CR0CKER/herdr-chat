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
  closeOverlay, openOverlay, checking, settings, notify, nextCommand, shared, setShared, window } from "herdr";

const ICONS = "mods/workspace-chrome"; // Herdr's own icons, in every install
const OWN_ICONS = "mods/herdr-chat/icons"; // icons Herdr doesn't ship (copy)
// Rows drawn at once, from the end; "Show earlier messages" adds this many more (as Orca loads older
// history on request). Drawing a long history in full made every frame slow: typing lagged and Herdr
// cut redraws off ("This view could not be re-rendered").
const WINDOW = 40;
const KEEP_PLANNING = "The user wants to keep planning: ask what to change, then revise the plan.";
const MAX_WIDTH = 760;                  // the conversation's column, as Claude's apps keep it
// The switch runs in this mod as an invisible overlay, so it outlives the tab it replaces. 2x2px
// with no frame: Herdr reads a width or height up to 1 as a share of the window, so "1x1" was a
// window-sized overlay whose frame drew a grey line across the window while it worked.
const SWITCHER = (tab) => ({ mod: "herdr-chat", kind: "popup", width: 2, height: 2, frame: "none", props: { switch: tab } });
const tint = (hex, a) => String(hex ?? "#000000").slice(0, 7) + Math.round(a * 255).toString(16).padStart(2, "0");
const stateDir = (session) => `${home()}/.local/state/herdr-chat/${session}`;
// A chat's folder is named after the session it started with (`chat`); after a /clear, Claude Code
// goes on under a new session (`session`, what Resume and the terminal app continue).
const chatDir = (m) => stateDir(m.chat ?? m.session);
// /clear as typed, with its aliases (Claude Code's command list, 2.1.332).
const CLEAR = /^\/(clear|reset|new)(\s|$)/;
const bridgePath = () => `${appHome()}/mods/herdr-chat/bridge.py`;
const sleep = (cx, ms) => cx.sleep(ms);
// How long a message may take to reach the bridge's inbox before the chat gives up on it.
const SEND_LIMIT_MS = 5000;

// The write of a message, failing after `ms` if it hasn't settled: Herdr's writeTextFile can hang
// without failing (2026-12-10: "what next?" showed as sent, with "Thinking…", but never reached the
// inbox). A write that ends after the limit may still deliver it; the chat then shows the echo.
/** @template T @param {T | Promise<T>} write @param {{ timer?: { after(ms: number, f: () => void): unknown } } | null | undefined} cx @returns {Promise<T>} */
function handedOver(write, cx, ms = SEND_LIMIT_MS) {
  if (!cx?.timer?.after) return Promise.resolve(write);
  return new Promise((resolve, reject) => {
    cx.timer.after(ms, () => reject(new Error(`It didn't reach Claude Code within ${ms / 1000} s.`)));
    Promise.resolve(write).then(resolve, reject); // whichever comes first counts
  });
}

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
async function startBridge(cx, opts) {
  const { session, chat } = opts;
  const args = ["run", "--bg", "--json", "--no-parent", "--label", `herdr-chat=${chat ?? session}`,
    "--", ...bridgeArgs(bridgePath(), opts, chatDir({ session, chat }))];
  const r = await hc(args);
  if (r.code !== 0) throw new Error(r.stderr || "Couldn't start the bridge");
  return JSON.parse(r.stdout).address;
}

// The bridge's command line for a chat. A Gemini chat (backend "antigravity") runs Antigravity in
// Claude Code's place; it has no Claude Code transcript to import.
export function bridgeArgs(bridge, { session, cwd, resume, importing, mode, model, effort, backend, conversation, forkFrom }, state) {
  const args = ["python3", bridge, "--state", state, "--session", session, "--cwd", cwd];
  const gemini = backendOf(backend) === "antigravity";
  if (gemini) args.push("--backend", "antigravity");
  if (resume) args.push("--resume");
  // A Gemini chat taking over a conversation from Antigravity's terminal app (agyConversation).
  if (gemini && conversation) args.push("--conversation", conversation);
  if (importing) args.push("--import");
  // /fork: the conversation this chat copies (the bridge copies it until the copy is written).
  if (forkFrom && !gemini) args.push("--fork-from", forkFrom);
  if (mode && mode !== "default") args.push("--mode", mode);
  if (model) args.push("--model", model);
  if (effort) args.push("--effort", effort);
  return args;
}

// The chat's agent: Claude Code, or Google's Antigravity CLI for a Gemini chat (opened by the
// herdr-chat-gemini launcher). Each has a terminal app to switch to (claude, agy).
const BACKENDS = {
  claude: { name: "Claude", agent: "Claude Code", terminal: true },
  antigravity: { name: "Gemini", agent: "Antigravity", terminal: true },
};
const backendOf = (b) => (Object.prototype.hasOwnProperty.call(BACKENDS, b ?? "") ? b : "claude");
export function agentNames(backend) { return { ...BACKENDS[backendOf(backend)] }; }
// Shared choices per agent: a Gemini chat's last model is no Claude model (and back).
export function settingKey(name, backend) {
  const b = backendOf(backend);
  return b === "claude" ? `herdr-chat.${name}` : `herdr-chat.${b}.${name}`;
}

// What a switch of a tab does, from its chat record, whether the tab shows the chat and which
// agent's terminal app it runs ("claude", "agy" or null): a chat goes to its agent's terminal app
// (a Gemini chat's id means nothing to Claude Code: "No conversation found", 2026-12-02), a
// terminal app to a chat of its agent, and a Gemini chat left as a bare shell reopens as its chat.
export function switchPlan(meta, showsChat, runs) {
  const gemini = backendOf(meta?.backend) === "antigravity";
  if (showsChat) return gemini ? "to-agy" : "to-terminal";
  if (runs === "agy") return "agy-to-chat";
  if (runs === "claude") return "to-chat";
  return gemini ? "reopen" : "to-chat";
}

// Whether a pane runs Antigravity's terminal app (agy): Herdr names it by the agent's report or
// the program it runs.
export function runsAgy(x) {
  if (!x?.terminal) return false;
  return x.app === "antigravity" || x.program?.key === "antigravity" || x.program?.name === "agy";
}
const runsClaude = (x) => Boolean(x?.terminal) && (x.app === "claude-code" || x.program?.key === "claude");

// Antigravity's terminal app on a chat's conversation (none: a new one), with the chat's model and
// mode (acp.json; without --model agy takes its own, which the key may be refused: Gemini 4 Neon,
// 2026-12-02). It signs in with the org key from the Keychain, as the chat does (gemini-api-key;
// without it, agy's own Google sign-in): the key goes into agy's environment only, never into
// argv. --settings applies to this run only.
export function agyTerminal(conversation, { model, mode } = {}) {
  const word = (v) => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v);
  const extra = [...(word(model) ? ["--model", model] : []), ...(word(mode) && mode !== "default" ? ["--mode", mode] : [])];
  const script = 'k="${GEMINI_API_KEY:-$(/usr/bin/security find-generic-password -s gemini-api-key -w 2>/dev/null)}"; ' +
    'if [ -n "$k" ]; then export GEMINI_API_KEY="$k"; exec agy --settings \'{"modelProvider":"gemini"}\' "$@"; fi; exec agy "$@"';
  return ["/bin/sh", "-c", script, "sh", ...(conversation ? ["--conversation", conversation] : []), ...extra];
}

// The conversation an agy runs: the last its log names (agy 1.5.21: "Created conversation <id>",
// "Sending user message to conversation <id>", ...), or null.
export function conversationInLog(text) {
  const ids = [...String(text ?? "").matchAll(/conversation ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/g)];
  return ids.length ? ids[ids.length - 1][1] : null;
}

// The tabs being switched between chat and terminal, shared by every copy of the mod (each switch
// runs in its own overlay): a second click while a switch runs is ignored. A second switch of the
// same tab used to start a second bridge on the session and leave the first running (2026-12-01).
const switching = () => (globalThis.__herdrChatSwitching ??= new Set());

// The pid of the bridge a chat's bridge.json names, when `ps` (its command line) shows it is still
// that chat's bridge on `session`; else null. bridge.json is written by the bridge that started
// Claude Code, so it names the one running even when the chat's record names a later one.
export function bridgeToStop(text, ps, session) {
  let rec;
  try { rec = JSON.parse(text ?? ""); } catch { return null; }
  if (!Number.isInteger(rec?.pid) || rec.pid <= 1 || rec.session !== session) return null;
  const cmd = String(ps ?? "");
  return cmd.includes("herdr-chat/bridge.py") && cmd.includes(`--session ${session}`) ? rec.pid : null;
}

// Stops the bridge in a chat's bridge.json if it still runs (see bridgeToStop): it ends its Claude
// Code first, as on any SIGTERM. Throws when it hasn't stopped after 8 s.
async function stopRecordedBridge(cx, meta) {
  const text = await readTextFile(`${chatDir(meta)}/bridge.json`).catch(() => null);
  let pid = null;
  try { pid = JSON.parse(text ?? "")?.pid; } catch { return; }
  if (!Number.isInteger(pid)) return;
  const ps = await exec("ps", ["-o", "command=", "-p", String(pid)]).catch(() => null);
  if (bridgeToStop(text, ps?.stdout, meta.session) === null) return;
  await exec("kill", ["-TERM", String(pid)]);
  for (const end = Date.now() + 8000; Date.now() < end; await sleep(cx, 150)) {
    if ((await exec("kill", ["-0", String(pid)]).catch(() => ({ code: 1 }))).code !== 0) return;
  }
  throw new Error("Claude Code didn't stop");
}

// Writes a chat's record (writeTextFile replaces a file only given its current text).
async function saveMeta(meta) {
  const path = `${chatDir(meta)}/meta.json`;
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

// The session a Claude Code tab switched to a chat continues: the one its Claude Code runs, so the
// switch changes the view, never the session. Herdr's terminal runs a login shell (hc get gives its
// pid) and Claude Code is a process under it, which keeps ~/.claude/sessions/<pid>.json with its
// sessionId and the folder it started in (2.1.332; the session's transcripts are kept by that
// folder, so the chat runs there). Claude Code saves a transcript only once something is sent: a
// session without one starts empty under the same id. Without Claude Code's record, a tab that was
// a chat before keeps that chat's session (`known`); otherwise it is refused rather than guessed.
// Returns { session, cwd (null: not known), resume }.
async function sessionFor(terminal, known) {
  const found = await runningSession(terminal);
  if (found) {
    const saved = await exec("test", ["-f", `${projectDir(found.cwd)}/${found.sessionId}.jsonl`]);
    return { session: found.sessionId, cwd: found.cwd, resume: saved.code === 0 };
  }
  if (known) return { session: known, cwd: null, resume: true };
  throw new Error("Couldn't tell which Claude Code session this tab is running");
}

// A Herdr terminal's process and those under it, breadth first (its own children before theirs:
// an agent's helpers run under it), as { pid, command }. The terminal's own process counts: it is
// usually a login shell, but an automation may start the agent itself (`claude …` with no shell,
// 2026-12-02), and then the agent is the terminal's process.
async function processesUnder(terminal) {
  const t = await hc(["get", terminal, "--json"]);
  if (t?.code !== 0) return [];
  const root = JSON.parse(t.stdout).pid;
  const ps = await exec("ps", ["-A", "-o", "pid=,ppid=,comm="]);
  const children = new Map();
  const command = new Map();
  for (const line of ps.stdout.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s*(.*)$/);
    if (!m) continue;
    const [pid, ppid] = [Number(m[1]), Number(m[2])];
    command.set(pid, m[3]);
    children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  }
  const out = [];
  for (let queue = [root]; queue.length;) {
    const pid = queue.shift();
    out.push({ pid, command: command.get(pid) ?? "" });
    queue.push(...(children.get(pid) ?? []));
  }
  return out;
}

// Claude Code's record ({ sessionId, cwd }) for the process under a Herdr terminal's shell, or null.
async function runningSession(terminal) {
  try {
    for (const { pid } of await processesUnder(terminal)) {
      const text = await readTextFile(`${home()}/.claude/sessions/${pid}.json`);
      const rec = text ? JSON.parse(text) : null;
      if (rec?.sessionId && rec?.cwd) return { sessionId: rec.sessionId, cwd: rec.cwd };
    }
  } catch { /* no record: the caller decides */ }
  return null;
}

// The conversation the agy under a Herdr terminal runs, or null (none yet: agy creates one with
// the first message). agy keeps no record per process, but each run writes a log whose first line
// names its pid (~/.gemini/antigravity-cli/log/cli-<start>.log, 1.5.21: "Starting language server
// process with pid <pid>"); without one, the --conversation it was started with.
async function agyConversation(terminal) {
  try {
    const agy = (await processesUnder(terminal)).find((p) => /(^|\/)agy$/.test(p.command));
    if (!agy) return null;
    const dir = `${home()}/.gemini/antigravity-cli/log`;
    const r = await exec("sh", ["-c", 'for f in $(ls -t "$1"/cli-*.log 2>/dev/null); do head -1 "$f" | grep -q "with pid $2$" && cat "$f" && exit 0; done; exit 1', "sh", dir, String(agy.pid)]);
    const fromLog = r.code === 0 ? conversationInLog(r.stdout) : null;
    if (fromLog) return fromLog;
    const args = await exec("ps", ["-o", "args=", "-p", String(agy.pid)]);
    return String(args.stdout).match(/--conversation[= ]([0-9a-f-]{36})/)?.[1] ?? null;
  } catch { return null; }
}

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
// The model and effort chosen last, per agent (shared state, as the mode); none: the agent's own default.
const lastModel = (b) => (typeof shared(settingKey("model", b)) === "string" ? shared(settingKey("model", b)) : null);
const lastEffort = (b) => (typeof shared(settingKey("effort", b)) === "string" ? shared(settingKey("effort", b)) : null);
// The mode is kept per agent too: Claude Code's Auto isn't Antigravity's (agy refused it, 2026-12-02).
const defaultMode = (b) => (MODES.some((m) => m.id === shared(settingKey("mode", b))) ? shared(settingKey("mode", b)) : "default");
// The mode an approved plan switches to: Auto, but Ask first for Antigravity (agy refused Auto).
const planApproveMode = (b) => (backendOf(b) === "antigravity" ? "default" : "auto");

// Tool calls in a line, as Claude's apps word them.
// The "/" menu: the commands whose name matches what follows the "/", best first: a name that
// starts with it, then one whose part after a ":" (a plugin's skill) does, then a name that
// contains it, then a description that does; alphabetical within each.
function slashMatches(commands, query) {
  const q = query.toLowerCase();
  // An exact name or alias first (/rc is /remote-control, /cost is /usage), then a name or alias
  // that starts with it, then a namespaced part, a name containing it, a description mentioning it.
  const rank = (c) => {
    const n = c.name.toLowerCase(), aliases = (c.aliases ?? []).map((a) => String(a).toLowerCase());
    if (n === q || aliases.includes(q)) return 0;
    if (n.startsWith(q) || aliases.some((a) => a.startsWith(q))) return 1;
    if (n.split(":").some((part) => part.startsWith(q))) return 2;
    if (n.includes(q)) return 3;
    return (c.description ?? "").toLowerCase().includes(q) ? 4 : -1;
  };
  return commands.map((c) => [rank(c), c]).filter(([r]) => r >= 0)
    .sort((a, b) => a[0] - b[0] || a[1].name.localeCompare(b[1].name)).map(([, c]) => c);
}
// The chat's own commands, answered here rather than sent: /fork (a copy of this conversation in a
// new tab), /resume (an earlier conversation of this folder in a new tab) and /remote-control, in
// Claude chats; /voice (dictation's models) in every chat.
const OWN_COMMANDS = [
  { name: "fork", description: "Continue a copy of this conversation in a new tab" },
  { name: "resume", description: "Open an earlier conversation from this folder in a new tab" },
  { name: "remote-control", aliases: ["rc"], description: "Continue this chat on your phone or in a browser (also /rc)" },
];
const VOICE_COMMAND = { name: "voice", description: "Dictation: choose, download and switch speech-to-text models" };
const OWN_NAMES = { fork: "fork", resume: "resume", "remote-control": "remote", rc: "remote" };
function chatCommand(text, backend) {
  const t = String(text ?? "").trim();
  if (t === "/voice") return "voice";
  if (backendOf(backend) !== "claude") return null;
  const m = /^\/(fork|resume|remote-control|rc)$/.exec(t);
  return m ? OWN_NAMES[m[1]] : null;
}
function withOwnCommands(commands, backend) {
  const list = commands ?? [];
  const claude = backendOf(backend) === "claude";
  const own = new Set(claude ? [...Object.keys(OWN_NAMES), "voice"] : ["voice"]);
  return [...(claude ? OWN_COMMANDS : []), VOICE_COMMAND, ...list.filter((c) => !own.has(c.name))];
}
// Remote Control's cards: {record index: card}, a card where it was turned on (or refused). Later
// records change the card: off ("off"), a failure ("failed", with Claude Code's detail), a restart
// of Claude Code, which ends it ("restart"). On again with the same link (asked twice) moves the
// card down to where it was asked for; a new link is a new card. (Recorded 2026-12-02, 2.1.334.)
function remoteCards(recs) {
  const cards = new Map();
  let card = null;
  const end = (why, error) => { if (card?.on) Object.assign(card, { on: false, connected: false, ended: why, ...(error ? { error } : {}) }); };
  for (const [i, r] of (recs ?? []).entries()) {
    if (r.k === "bridge" && r.event === "start") end("restart");
    else if (r.k === "remote" && r.error) { card = { on: false, error: r.error, ended: "refused" }; cards.set(i, card); }
    else if (r.k === "remote" && r.on) {
      if (card?.on && card.url === r.url) {
        // Asked again while on (the same link): the card moves down to where it was asked for.
        for (const [k, c] of cards) if (c === card) cards.delete(k);
      } else card = { on: true, url: r.url };
      cards.set(i, card);
    } else if (r.k === "remote") end("off");
    else if (r.k === "remote_state" && card?.on) {
      if (r.state === "connected") card.connected = true;
      if (r.state === "failed" || r.state === "policy_disabled") end("failed", r.detail || r.state);
    }
  }
  return cards;
}

// Permission requests Claude Code closed while Remote Control was on: answered on another device
// (an answer there reaches the chat as control_cancel_request, seen 2026-12-02), not withdrawn.
function elsewhere(recs) {
  const out = new Set();
  let on = false;
  for (const r of recs ?? []) {
    if (r.k === "bridge" && r.event === "start") on = false;
    if (r.k === "remote") on = Boolean(r.on);
    if (r.k === "remote_state" && (r.state === "failed" || r.state === "policy_disabled")) on = false;
    if (r.k === "answer" && r.behavior === "cancelled" && on) out.add(r.request);
  }
  return out;
}

// What fits in the composer's button row at `width` (the field's, px; 0 = not measured yet: all of
// it). Tight, the labels of Terminal, Clear and Remote go first (their icons and tooltips stay), then
// the usage line, then the model's name is cut to `model` px (0: no model button); in a sliver of a chat
// Terminal, Clear and Remote go too (`tools`), then the mic, so Send always fits. Sizes as drawn:
// text at 12.5px about 7px a character, 8px between buttons.
/** @param {number} width */
function toolbarFit(width, { mode = "", model = "", terminal = false, clear = "", remote = false, usage = "", mic = false } = {}) {
  const text = (/** @type {string} */ s) => s.length * 7, GAP = 8;
  const row = (/** @type {boolean} */ labels, /** @type {boolean} */ line) => [
    text(mode) + 38, // padding, chevron
    terminal ? 34 + (labels ? 6 + text("Terminal") : 0) : 0,
    // "Clear chat?" keeps its label: it asks for a second click.
    clear ? 34 + (labels || clear !== "Clear" ? 6 + text(clear) : 0) : 0,
    remote ? 30 + (labels ? 6 + text("Remote") : 0) : 0,
    line && usage ? 12 + text(usage) : 0,
    mic ? 32 : 0,
    32, // Send or Stop
  ].filter(Boolean).reduce((n, w) => n + w + GAP, 0);
  const MODEL = 38 + GAP, full = model ? text(model) + MODEL : 0;
  if (!(width > 0)) return { labels: true, usage: true, model: null, tools: true, mic: true };
  if (row(true, true) + full <= width) return { labels: true, usage: true, model: null, tools: true, mic: true };
  if (row(false, true) + full <= width) return { labels: false, usage: true, model: null, tools: true, mic: true };
  if (row(false, false) + full <= width) return { labels: false, usage: false, model: null, tools: true, mic: true };
  const left = width - row(false, false) - MODEL;
  const bare = text(mode) + 38 + GAP + 32 + GAP; // the mode and Send
  return { labels: false, usage: false, model: left >= 40 ? Math.floor(left) : 0,
    tools: row(false, false) <= width, mic: bare + 32 + GAP <= width };
}

// The composer's 1 px border: the theme's accent while its field has the cursor or holds a !
// command (shell mode), its plain border otherwise.
function composerBorder(t, { shell, focused } = {}) {
  return shell || focused ? t.accent : t.border;
}

// Hold-Space dictation: hold Space in the composer, speak, release; the words land at the cursor,
// unsent. bridge.py --dictate records (ffmpeg) and transcribes (whisper.cpp, local). macOS and
// Linux: ffmpeg's microphone input exists for those (README, "Dictation").
function dictationOn(platform) {
  return platform === "macos" || platform === "linux";
}

// The composer's line while dictating: a dot while the microphone is on, a spinner while Whisper works.
function dictationLine(t, d) {
  const busy = d.phase === "transcribing" || (d.released && d.phase === "starting");
  const icon = busy
    ? svg(`${ICONS}/spinner.svg`).size(12).flex_none().text_color(t.working).spin(900)
    : div().size(8).flex_none().rounded(4).bg(d.live ? t.blocked : t.dim);
  const text = busy ? "Transcribing…" : !d.live ? "Starting the microphone…"
    : d.byClick ? "Listening… click the mic to finish, Esc to cancel" : "Listening… release Space to finish, Esc to cancel";
  return h_flex().id("chat-dictation").px(4).gap(8).items_center().text_size(12.5).text_color(t.dim).child(icon).child(text);
}

// /voice's rows, from `bridge.py --voice status` and the download in progress (download.json).
function voiceItems(status, download) {
  const mb = (n) => `${Math.round((n ?? 0) / 1e6)} MB`;
  return (status?.models ?? []).map((m) => {
    const dl = download && download.id === m.id && !["done", "error"].includes(download.phase) ? download : m.downloading && { ...m.downloading, phase: "model" };
    let description;
    if (dl) {
      const pct = dl.total ? Math.min(99, Math.floor((100 * (dl.done ?? 0)) / dl.total)) : 0;
      description = dl.phase === "unpacking" ? "Unpacking…"
        : dl.phase === "runtime" ? `Downloading sherpa-onnx (its program), ${pct}%`
        : dl.phase === "starting" ? "Starting the download…"
        : `Downloading ${pct}% of ${mb(m.size)}`;
    } else if (m.installed && m.needs) description = `Downloaded, but ${m.needs}`;
    else if (!m.installed && m.needs) description = `Download · ${mb(m.size)} · ${m.languages} · then ${m.needs}`;
    else if (m.installed) description = `${m.active ? "In use" : "Downloaded · Enter uses it"} · ${m.languages}`;
    else description = `Download · ${mb(m.size)} · ${m.languages}`;
    return { voice: m.id, name: m.name, description, active: Boolean(m.active && m.installed && !m.needs), installed: m.installed, needs: m.needs, busy: Boolean(dl) };
  });
}

// A plain Space: no modifier held (Shift+Space and the like stay what they are).
function isDictationKey(e) {
  const m = e?.modifiers ?? {};
  return e?.key === "space" && !m.shift && !m.control && !m.alt && !m.platform && !m.function;
}

// Where dictated words go: the composer as it was when Space went down (snap: {value, range}),
// replacing a selection as typing would, if the text is still as left at release (afterRelease);
// at the cursor otherwise (now: {value, range}), so text typed while Whisper worked is kept.
// Spaces are added on either side as needed. {value, cursor}, or null when nothing was heard.
function insertDictation(snap, afterRelease, now, text) {
  const words = String(text ?? "").trim();
  if (!words) return null;
  const same = !now || now.value === afterRelease;
  const value = same ? snap.value : now.value;
  const range = same ? snap.range : { start: now.range.end, end: now.range.end };
  const before = value.slice(0, range.start), after = value.slice(range.end);
  const lead = before && !/\s$/.test(before) ? " " : "";
  const trail = after && !/^\s/.test(after) ? " " : "";
  const head = before + lead + words;
  return { value: head + trail + after, cursor: head.length };
}

// "5m ago", "3h ago", "2d ago".
function ago(at, now = Date.now()) {
  const m = Math.max(0, Math.floor((now - at) / 60000));
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : m < 48 * 60 ? `${Math.floor(m / 60)}h ago` : `${Math.floor(m / 1440)}d ago`;
}
// /resume's picker rows (the bridge's list: {session, title, at}), shown in the "/" menu.
function resumeItems(list, now = Date.now()) {
  return (list ?? []).map((x) => ({ name: x.title, description: ago(x.at, now), session: x.session }));
}
// Whether Claude Code has a transcript of the session (a fork has none until its first message).
async function transcriptExists(session, cwd) {
  const path = `${home()}/.claude/projects/${String(cwd ?? "").replace(/[^A-Za-z0-9]/g, "-")}/${session}.jsonl`;
  try { return (await exec("test", ["-e", path])).code === 0; } catch { return false; }
}

// The banner under a turn that ended with an error. Claude Code calls a turn that failed before
// reaching the model (not logged in, an API error) a "success" with is_error set, so its reason
// says more than its subtype ("The turn ended with an error (success)", 2026-12-04).
/** @param {{ subtype?: string | null, reason?: string | null } | null | undefined} r */
function turnErrorText(r) {
  const why = r?.subtype && r.subtype !== "success" ? r.subtype : r?.reason;
  return why ? `The turn ended with an error (${why}).` : "The turn ended with an error.";
}

// The terminal app's command line for a chat, given whether Claude Code has saved its transcript
// (only once something is sent). A fork not yet written starts there as a copy too; any other chat
// not yet written starts its session there, as `--resume` on it fails ("No conversation found with
// session ID", 2026-12-04).
function terminalArgv(meta, saved) {
  if (saved) return ["claude", "--resume", meta.session];
  return meta.forkFrom
    ? ["claude", "--resume", meta.forkFrom, "--fork-session", "--session-id", meta.session]
    : ["claude", "--session-id", meta.session];
}

const SLASH_ROWS = 8; // rows the menu shows at once; the list slides to keep the choice in view

// Files dragged from the files panel (herdr-macos-theme's files-md). Herdr's drag_paths drag is
// taken by terminals only, and a mod's on_drop hears drops from outside the app alone (checked
// 2026-12-01), so the panel shares the row it was pressed on ({paths, on, at}) under PANEL_DRAG.
// A release over the chat after that press, with no press in the chat since, is the drop: its
// paths, or null. Paths on another machine are left out (Claude Code here couldn't read them).
const PANEL_DRAG = "herdr-chat.panel-drag";
const PANEL_DRAG_MS = 60000;
function panelDrop(drag, pressedAt, now) {
  if (!drag || typeof drag.at !== "number" || drag.on) return null;
  if (drag.at <= (pressedAt ?? 0) || now - drag.at > PANEL_DRAG_MS) return null;
  const paths = Array.isArray(drag.paths) ? drag.paths.filter((p) => typeof p === "string" && p.startsWith("/")) : [];
  return paths.length ? paths : null;
}

// A Logseq block reference sent to the chat by another panel: herdr-inbox's link icon on a TODO
// (2026-12-02) shares {text, tab, at} under INSERT, naming the chat tab shown beside it. That chat
// takes it into its composer, as a chip: once, while fresh (a chat opened later doesn't), and only
// a single ((uuid)) (shared state is open to every mod; nothing else may type into the composer).
const INSERT = "herdr-chat.insert";
const INSERT_MS = 15000;
const ONE_BLOCK_REF = /^\(\([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\)\)$/i;
export function takeInsert(req, tab, takenAt, now) {
  if (!req || typeof req.text !== "string" || typeof req.at !== "number" || !tab || req.tab !== tab) return null;
  if (req.at <= (takenAt ?? 0) || now - req.at > INSERT_MS) return null;
  return ONE_BLOCK_REF.test(req.text) ? req.text : null;
}

// A user message's @ file references (as the composer writes them for dropped and pasted files:
// @path, or @"path" up to the next quote, with no escapes: as Claude Code reads them, see
// mentionText), split from its text: the bubble shows them as cards. Only
// a reference at the start or after a space, and naming something with a "/" or "." in it, counts
// (an e-mail address or "@claude" stays text).
const FILE_REF = /(^|\s)@(?:"([^"]+)"|([^\s"]\S*))/g;
function splitFileRefs(text) {
  const files = [];
  const rest = String(text ?? "").replace(FILE_REF, (all, space, quoted, bare) => {
    const path = quoted ?? bare;
    if (!/[/.]/.test(path)) return all;
    files.push({ path, name: path.replace(/\/+$/, "").split("/").pop() || path });
    return space;
  });
  return { files, text: files.length ? rest.replace(/[ \t]{2,}/g, " ").trim() : String(text ?? "") };
}

// Logseq block references, ((uuid)), as Logseq's "Copy block ref" writes them. The chat shows the
// block from Logseq's local API, as a chip; the message keeps the reference for Claude.
const BLOCK_REF = /\(\(([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)\)/gi;
// A message's Markdown with each block reference as a link (logseq-block:<uuid>) showing the
// block's own text where the reference was written; `spans` are the links' places in the Markdown,
// which the bubble highlights so they read as the composer's chips. While Logseq is asked:
// "Logseq block…"; when it couldn't answer: the reference as written.
function chipMarkdown(text, blocks) {
  const spans = [];
  let out = "";
  let last = 0;
  const source = String(text ?? "");
  for (const m of source.matchAll(BLOCK_REF)) {
    const uuid = m[1].toLowerCase();
    const b = blocks?.get(uuid);
    const label = b?.state === "ok" ? b.title : b?.state === "error" ? m[0] : "Logseq block…";
    const link = `[${label.replace(/([\\[\]`*_])/g, "\\$1")}](logseq-block:${uuid})`;
    out += source.slice(last, m.index);
    spans.push({ start: out.length, end: out.length + link.length, uuid });
    out += link;
    last = m.index + m[0].length;
  }
  return { markdown: out + source.slice(last), spans };
}

// A block and its children as Markdown: the block's text, then its children as a nested list.
// Property lines (id:: …, collapsed:: true) are Logseq's own bookkeeping and left out.
function blockOutline(block) {
  const lines = (b) => String(b?.content ?? "").split("\n").filter((l) => !/^\s*[A-Za-z0-9_-]+:: /.test(l));
  const list = (children, depth) => (children ?? []).flatMap((c) => {
    const pad = "  ".repeat(depth);
    const [first = "", ...more] = lines(c);
    return [`${pad}- ${first}`, ...more.map((l) => `${pad}  ${l}`), ...list(c.children, depth + 1)];
  });
  const own = lines(block).join("\n").trim();
  const kids = list(block?.children, 0);
  return [own, kids.join("\n")].filter(Boolean).join("\n\n");
}

// A block's text as one plain line, for a chip: Markdown and Logseq markup taken off, the words
// kept ([[Page]] and #tag keep their names, a link its label).
function plainText(md) {
  return String(md ?? "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")          // [label](url)
    .replace(/#?\[\[([^\]]*)\]\]/g, "$1")               // [[Page]], #[[Page]]
    .replace(/(^|\s)#([^\s#]+)/g, "$1$2")                 // #tag
    .replace(/^\s*#{1,6}\s+/gm, "")                       // headings
    .replace(/(\*\*|__|~~|==|\*|_|`)(.+?)\1/g, "$2")       // emphasis, strike, highlight, code
    .replace(/\s+/g, " ")
    .trim();
}

// A chip's label cut to fit `width` px (what the field says is left on the line): about 7.5 px a
// character at the chip's 13.5 px text, after 28 px of bullet and padding. A width cap on the chip
// itself didn't hold in Herdr's field (macOS, 2026-11-30). No width given: 60 characters.
function fitLabel(label, width) {
  const text = String(label ?? "");
  const max = Number.isFinite(width) && width > 0 ? Math.floor((width - 28) / 7.5) : 60;
  if (text.length <= max) return text;
  return max <= 1 ? "…" : `${text.slice(0, max - 1).trimEnd()}…`;
}

// Column widths that fit `width`: unchanged when they fit; else the narrow columns keep theirs and
// the wide ones share what's left equally (water-filling), their text wrapping. Too narrow for 64
// px a column, or width not known yet: unchanged (the table scrolls).
function fitColumns(natural, width) {
  const total = natural.reduce((a, b) => a + b, 0);
  if (!(width > 0) || total <= width || width < 64 * natural.length) return natural;
  const out = [...natural];
  const order = natural.map((w, i) => [w, i]).sort((a, b) => a[0] - b[0]);
  let left = width;
  for (let k = 0; k < order.length; k++) {
    const share = left / (order.length - k);
    if (order[k][0] <= share) { left -= order[k][0]; continue; }
    const rest = order.slice(k);
    rest.forEach(([, i], n) => { out[i] = n < rest.length - 1 ? Math.floor(share) : 0; });
    out[rest[rest.length - 1][1]] = left - Math.floor(share) * (rest.length - 1);
    break;
  }
  return out;
}

// A text parser that keeps its results by text. Herdr cuts off a redraw that takes more than about
// 50 ms ("This view could not be re-rendered · interrupted"), and a chat with tables spent most of
// that parsing each visible reply's Markdown and every table cell again (2026-12-05: a cell's text
// was parsed twice per redraw, for the cell and for Copy table). The results are shared, so callers
// must not change them. Past `max` texts the cache starts over, keeping memory bounded.
/** @template T @param {(text: string) => T} parse @param {number} [max] @returns {(text: unknown) => T} */
function memo(parse, max = 4000) {
  const cache = new Map();
  return (text) => {
    const key = String(text ?? "");
    let value = cache.get(key);
    if (value === undefined) {
      if (cache.size >= max) cache.clear();
      value = parse(key);
      cache.set(key, value);
    }
    return value;
  };
}

// A table cell as plain text, which wraps in its column (a TextView there ran on over the next
// column; 2026-11-30): a cell that is all bold stays bold, other Markdown gives its words.
// Text as a Markdown code fence, for a selectable TextView: plain text can't be selected (only a
// TextView can, 2026-12-01). One backtick longer than the longest run inside, so the text shows as
// it is; tabs as four spaces, as the code boxes always drew them.
// A running command's live output (the bridge's tasks.json: {tool_use_id: {text, lines}}): its
// last lines and how many came before them, or null once it has a result or printed nothing.
function liveOutput(tasks, it) {
  const live = tasks?.[it.id];
  if (it.result || !live?.text) return null;
  const lines = live.text.split("\n");
  return { lines, earlier: Math.max(0, (live.lines ?? lines.length) - lines.length) };
}

// A file reference as Claude Code reads it: @path, or @"path" when it has whitespace. The quoted
// form runs to the next quote, with no escapes (Claude Code's pattern is @"([^"]*)", checked in
// 2.1.335), so a path with both whitespace and a quote has no @ form: it goes in as plain text,
// which Claude can still open.
function mentionText(path) {
  if (!/\s/.test(path)) return `@${path}`;
  return path.includes('"') ? path : `@"${path}"`;
}

export function codeFence(text) {
  const body = String(text ?? "").replace(/\t/g, "    ");
  const fence = "`".repeat(Math.max(3, ...[...body.matchAll(/`+/g)].map((r) => r[0].length + 1)));
  return `${fence}\n${body}\n${fence}`;
}

// A table cell's links: [label](href), <url>, a URL in `code`, a bare URL.
const CELL_LINK = /\[([^\]]*)\]\(\s*<?([^)\s>]*)>?(?:\s+"[^"]*")?\s*\)|<(https?:\/\/[^>\s]+)>|`(https?:\/\/[^`\s]+)`|(https?:\/\/[^\s<>`]+)/g;

// A bare URL and what follows it: punctuation, emphasis marks and a closing parenthesis it didn't
// open end a sentence, not the URL (https://x.y/a). → "https://x.y/a" and ").").
/** @param {string} text @returns {[string, string]} */
function bareUrl(text) {
  let end = text.length;
  for (;;) {
    const head = text.slice(0, end), ch = head[end - 1];
    if (/[.,;:!?'"*_~=]/.test(ch ?? "")) end--;
    else if (ch === ")" && head.split(")").length > head.split("(").length) end--;
    else break;
  }
  return [text.slice(0, end), text.slice(end)];
}

// A table cell as plain text, and as parts: text, and http(s) links with their url, which the
// table draws as links (only http(s): Herdr's open_url takes nothing else; another link keeps its
// label). Links are held out while markup is stripped, so a URL keeps its _ and *.
/** @typedef {{ text: string, url?: string }} CellPart */
/** @param {unknown} md @returns {{ text: string, bold: boolean, parts: CellPart[] }} */
// Parsed once per cell text (see memo): a redraw draws every visible table again.
const tableCell = memo(function tableCellText(md) {
  const raw = md.trim();
  const whole = /^\*\*(.+)\*\*$/.exec(raw);
  /** @type {CellPart[]} */
  const links = [];
  const held = (whole ? whole[1] : raw).replace(CELL_LINK, (/** @type {string} */ m, /** @type {string | undefined} */ label, /** @type {string} */ href, /** @type {string | undefined} */ auto, /** @type {string | undefined} */ code, /** @type {string | undefined} */ bare) => {
    if (label !== undefined && !/^https?:\/\/\S+$/i.test(href)) return label;
    const [url, after] = bare !== undefined ? bareUrl(bare) : [auto ?? code ?? href, ""];
    links.push({ text: (label !== undefined && plainText(label)) || url, url });
    return `\u0000${links.length - 1}\u0000${after}`;
  });
  const parts = plainText(held).split(/\u0000(\d+)\u0000/)
    .map((s, i) => (i % 2 ? links[Number(s)] : { text: s })).filter((p) => p?.text);
  return { text: parts.map((p) => p.text).join(""), bold: Boolean(whole), parts };
});

// A linked cell's parts as words, each its pieces (text, or text with its url), split at spaces:
// the table draws a word's pieces side by side and lets the words wrap, so "report," keeps its
// comma against the link.
/** @param {CellPart[]} parts @returns {CellPart[][]} */
function cellWords(parts) {
  /** @type {CellPart[][]} */
  const words = [];
  /** @type {CellPart[]} */
  let word = [];
  for (const part of parts) {
    part.text.split(/(\s+)/).forEach((piece, i) => {
      if (i % 2) { if (word.length) words.push(word); word = []; }
      else if (piece) word.push(part.url ? { text: piece, url: part.url } : { text: piece });
    });
  }
  if (word.length) words.push(word);
  return words;
}

// A table as tab-separated plain text, one line a row, for Copy table: it pastes into a spreadsheet
// as a grid and reads as a table elsewhere. Short rows are padded to the widest; a tab or line
// break inside a cell becomes a space, so it can't split the cell.
function tableText(rows) {
  const cols = Math.max(0, ...rows.map((r) => r.length));
  return rows.map((r) => Array.from({ length: cols }, (_, c) => tableCell(r[c]).text.replace(/[\t\r\n]+/g, " ")).join("\t")).join("\n");
}

// One call to Logseq's local API (logseq.Editor.*). The token comes from $LOGSEQ_API_TOKEN, else
// macOS's Keychain (service logseq-api-token), and goes to curl on stdin: never on a command line,
// in the chat's files or its logs. Exit 3: no token; curl's own codes otherwise (7: nothing
// listening, 22: an HTTP error such as 401).
const LOGSEQ_CALL = 'tok="${LOGSEQ_API_TOKEN:-}"; '
  + '[ -n "$tok" ] || tok="$(security find-generic-password -a "${USER:-$(id -un)}" -s logseq-api-token -w 2>/dev/null)"; '
  + '[ -n "$tok" ] || { echo no-token >&2; exit 3; }; '
  + 'printf "Authorization: Bearer %s\\n" "$tok" | curl -sS -f -m 5 -H @- -H "Content-Type: application/json" --data-binary "$1" http://127.0.0.1:12315/api';
async function logseqCall(method, args) {
  const r = await exec("sh", ["-c", LOGSEQ_CALL, "sh", JSON.stringify({ method, args })]);
  if (r.code === 0) return JSON.parse(String(r.stdout ?? "").trim() || "null");
  const why = r.code === 3 ? "No Logseq API token (set one in Logseq's API settings, saved in the Keychain as logseq-api-token)"
    : r.code === 7 || r.code === 28 ? "Logseq isn't running, or its API server is off"
    : r.code === 22 ? "Logseq refused the API token"
    : `Logseq's API didn't answer (${String(r.stderr ?? "").trim() || `code ${r.code}`})`;
  throw new Error(why);
}

// What the composer sends: its text with each token's own text (a file's @ reference) in the
// token's place. On Linux value() has the token's text already; on macOS (2026-11-30) value()
// left tokens out, so a dropped file showed as a chip and went missing from the message.
// content() keeps them on both: each range gets the token's text, whatever the field put there.
function composedText(input) {
  const content = typeof input.content === "function" ? input.content() : null;
  if (!content || typeof content.text !== "string") return input.value();
  let out = content.text;
  const spans = [...(content.tokens ?? [])].sort((a, b) => b.range.start - a.range.start);
  for (const { range, token } of spans) out = out.slice(0, range.start) + token.text + out.slice(range.end);
  return out;
}

// The answers AskUserQuestion takes back: {<question>: <answer>}. Several picks are joined with
// ", " in the options' order, an own answer replaces the picks, unanswered questions are left out
// (headless Claude Code 2.1.332 reads them so, checked 2026-11-29).
function questionAnswers(questions, picks) {
  const out = {};
  (questions ?? []).forEach((q, i) => {
    const p = picks?.[i] ?? {};
    const own = String(p.other ?? "").trim();
    const chosen = (q.options ?? []).map((o) => o.label).filter((l) => (p.chosen ?? []).includes(l));
    const answer = own || chosen.join(", ");
    if (answer) out[q.question] = answer;
  });
  return out;
}

// A reply in blocks: prose (Markdown, drawn by TextView), fenced code and pipe tables, which
// TextView draws plainly (no box, no grid; Flockbook found the same), so the chat draws those.
// A fence closes with a fence of its own character at least as long; one still open (a reply
// being streamed) runs to the end. A table needs a separator row (|---|---|) under its header.
const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)/;
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/;
function tableCells(line) {
  return line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}
// A separator row's alignment per column: ":--" left, "--:" right, ":-:" centre, "--" none.
function tableAlign(rule) {
  return tableCells(rule).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : null));
}
// Parsed once per text (see memo): a redraw draws the visible replies again.
const splitBlocks = memo(function splitBlocksText(text) {
  const lines = text.split("\n");
  const blocks = [];
  let prose = [];
  const flush = () => { if (prose.join("\n").trim()) blocks.push({ type: "md", text: prose.join("\n") }); prose = []; };
  for (let i = 0; i < lines.length; i++) {
    const fence = lines[i].match(FENCE);
    if (fence) {
      flush();
      const [mark, lang] = [fence[1], fence[2]];
      const body = [];
      let j = i + 1;
      const closes = (l) => { const m = l.match(/^ {0,3}(`{3,}|~{3,})\s*$/); return m && m[1][0] === mark[0] && m[1].length >= mark.length; };
      for (; j < lines.length && !closes(lines[j]); j++) body.push(lines[j]);
      blocks.push({ type: "code", lang, text: body.join("\n"), open: j >= lines.length });
      i = j;
      continue;
    }
    if (lines[i].includes("|") && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1])) {
      flush();
      const rows = [tableCells(lines[i])];
      let j = i + 2;
      for (; j < lines.length && lines[j].includes("|") && lines[j].trim(); j++) rows.push(tableCells(lines[j]));
      blocks.push({ type: "table", rows, align: tableAlign(lines[i + 1]) });
      i = j - 1;
      continue;
    }
    prose.push(lines[i]);
  }
  flush();
  return blocks;
});

// macOS's clipboard, read with JavaScript for Automation (osascript ships with macOS): copied files
// (Finder) as paths; otherwise an image (PNG, or TIFF converted to PNG) saved to argv[0]. Prints
// {files} or {image}, or {} when the clipboard has neither.
const MAC_CLIPBOARD = String.raw`function run(argv) {
  ObjC.import("AppKit");
  const pb = $.NSPasteboard.generalPasteboard;
  const urls = pb.readObjectsForClassesOptions($([$.NSURL]), $({ NSPasteboardURLReadingFileURLsOnlyKey: true }));
  const files = [];
  if (urls && !urls.isNil()) for (let i = 0; i < urls.count; i++) files.push(urls.objectAtIndex(i).path.js);
  if (files.length) return JSON.stringify({ files: files });
  let data = pb.dataForType($.NSPasteboardTypePNG);
  if (!data || data.isNil()) {
    const tiff = pb.dataForType($.NSPasteboardTypeTIFF);
    // 4: NSBitmapImageFileTypePNG
    if (tiff && !tiff.isNil()) data = $.NSBitmapImageRep.imageRepWithData(tiff).representationUsingTypeProperties(4, $({}));
  }
  if (data && !data.isNil() && data.writeToFileAtomically(argv[0], true)) return JSON.stringify({ image: argv[0] });
  return JSON.stringify({});
}`;

// This copy of the module: its first chat binds the keys (init), even after a hot reload.
const MODULE_LOAD = {};
// The chat's own keys (bound with cx.bind_keys; see bindKeys). Shift+Tab cycles the permission
// mode, in the chat and in its text fields: a focused field (gpui-component's Input) binds Shift+Tab
// itself, and only a binding in an enclosing context ("Parent > Child"; a space doesn't parse)
// beats it. The field's context name isn't documented, so every name it may have is bound. While
// the "/" menu is open the composer's context is HerdrChatSlash, where Up, Down, Tab and Esc move
// through the menu.
// Option+Enter (alt-enter) is a new line on macOS, as in most Mac apps, and Cmd+Enter queues a
// message while Claude works; on Linux Alt+Enter queues (Shift+Enter is the new line everywhere).
function keyBindings(platform) {
  const mac = platform === "macos";
  const enter = (c, ctx) => mac
    ? [{ keystroke: "alt-enter", action: "herdr-chat-newline", context: `${ctx} > ${c}` },
       { keystroke: "cmd-enter", action: "herdr-chat-queue", context: `${ctx} > ${c}` }]
    : [{ keystroke: "alt-enter", action: "herdr-chat-queue", context: `${ctx} > ${c}` }];
  return [
  { keystroke: "shift-tab", action: "herdr-chat-cycle-mode", context: "HerdrChat" },
  // Esc, as in Claude Code's terminal app: closes the "/" menu (even with the keyboard elsewhere in
  // the chat, after a command, say), else interrupts Claude while it works (see escape). Bound in
  // the composer too: there the text field would keep Esc for itself.
  { keystroke: "escape", action: "herdr-chat-escape", context: "HerdrChat" },
  ...["Input", "TextArea", "Textarea", "Editor"].flatMap((c) => [
    { keystroke: "shift-tab", action: "herdr-chat-cycle-mode", context: `HerdrChatComposer > ${c}` },
    ...enter(c, "HerdrChatComposer"),
    { keystroke: "escape", action: "herdr-chat-escape", context: `HerdrChatComposer > ${c}` },
    { keystroke: "escape", action: "herdr-chat-escape", context: `HerdrChatRecall > ${c}` },
    { keystroke: "shift-tab", action: "herdr-chat-cycle-mode", context: `HerdrChatSlash > ${c}` },
    { keystroke: "shift-tab", action: "herdr-chat-cycle-mode", context: `HerdrChatRecall > ${c}` },
    { keystroke: "shift-tab", action: "herdr-chat-cycle-mode", context: `HerdrChatFiles > ${c}` },
    { keystroke: "up", action: "herdr-chat-file-up", context: `HerdrChatFiles > ${c}` },
    { keystroke: "down", action: "herdr-chat-file-down", context: `HerdrChatFiles > ${c}` },
    { keystroke: "tab", action: "herdr-chat-file-pick", context: `HerdrChatFiles > ${c}` },
    { keystroke: "escape", action: "herdr-chat-file-close", context: `HerdrChatFiles > ${c}` },
    ...enter(c, "HerdrChatRecall"),
    { keystroke: "up", action: "herdr-chat-recall-up", context: `HerdrChatRecall > ${c}` },
    { keystroke: "down", action: "herdr-chat-recall-down", context: `HerdrChatRecall > ${c}` },
    { keystroke: "up", action: "herdr-chat-slash-up", context: `HerdrChatSlash > ${c}` },
    { keystroke: "down", action: "herdr-chat-slash-down", context: `HerdrChatSlash > ${c}` },
    { keystroke: "tab", action: "herdr-chat-slash-fill", context: `HerdrChatSlash > ${c}` },
    { keystroke: "escape", action: "herdr-chat-slash-close", context: `HerdrChatSlash > ${c}` },
    // Enter picks or sends from the menu: /resume's picker opens over an empty composer, whose own
    // submit doesn't fire then (2026-12-02).
    { keystroke: "enter", action: "herdr-chat-slash-enter", context: `HerdrChatSlash > ${c}` },
  ]),
  ];
}

// Since you left: the card shows when the chat's tab comes back after this long, with new rows.
const AWAY_MS = 5 * 60 * 1000;
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

// What happened from row `from` on: Claude's messages, files edited (each once, by name),
// commands run.
function sinceFacts(items, from) {
  const later = (items ?? []).slice(from);
  const files = later.filter((i) => i.kind === "tool" && EDIT_TOOLS.has(i.name))
    .map((i) => i.input?.file_path ?? i.input?.notebook_path).filter(Boolean).map((p) => p.split("/").pop());
  return {
    messages: later.filter((i) => i.kind === "text").length,
    files: [...new Set(files)],
    commands: later.filter((i) => i.kind === "tool" && i.name === "Bash").length,
  };
}

// Where "since you left" starts among the drawn rows (foldRows, then markTurnEnds, as the view
// draws them): the first row holding a record from `from` on, or -1 when there's none. A run of
// steps from before and after leaving is one row, so the marker goes before it. Records carry
// their index through the fold (`sinceAt`); merged thoughts keep the first one's.
/** @param {any[]} items @param {number} from @param {boolean} working */
function sinceRows(items, from, working) {
  const rows = markTurnEnds(foldRows((items ?? []).map((/** @type {any} */ it, /** @type {number} */ i) => ({ ...it, sinceAt: i })), working), working);
  /** @type {(r: any) => number} */
  const last = (r) => Math.max(r.sinceAt ?? -1, ...(r.calls ?? []).map(last), ...(r.rows ?? []).map(last));
  return { count: rows.length, row: rows.findIndex((r) => last(r) >= from) };
}
/** @param {any[]} items @param {number} from @param {boolean} working */
function sinceRow(items, from, working) {
  return sinceRows(items, from, working).row;
}
// How many drawn rows the jump shows: the new ones and the read one just above them, for context.
// (It showed at least 40, and counted records, not drawn rows: it went far further back, 2026-12-10.)
/** @param {any[]} items @param {number} from @param {boolean} working */
function sinceShown(items, from, working) {
  const { count, row } = sinceRows(items, from, working);
  return row < 0 ? 0 : Math.min(count, count - row + 1);
}

function awayText(ms) {
  const min = Math.round(ms / 60000);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60), m = min % 60;
  if (h < 48) return m ? `${h} h ${m} min` : `${h} h`;
  return `${Math.floor(h / 24)} days`;
}

// Usage windows, from usage.json (the bridge writes Claude Code's rate_limit_event there): the
// share used of the 5-hour and the 7-day window. A window past its reset time counts as fresh (the
// file may be older); one at 90% or flagged by Claude Code (status other than "allowed") warns.
const USAGE_WINDOWS = [["five_hour", "5h", "5-hour window"], ["seven_day", "7d", "7-day window"]];
function inText(ms) {
  const min = Math.max(0, Math.round(ms / 60000));
  if (min < 60) return `${min} min`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} days`;
}
function usageLine(usage, now) {
  const parts = [], tips = [];
  let warn = false;
  for (const [key, short, long] of USAGE_WINDOWS) {
    const w = usage?.[key];
    if (!w || typeof w.used !== "number") continue;
    const reset = typeof w.resets === "number" ? w.resets * 1000 : null;
    const over = reset !== null && reset <= now;
    const used = over ? 0 : w.used;
    if (!over && (used >= 0.9 || (w.status && w.status !== "allowed"))) warn = true;
    const pct = Math.round(used * 100);
    parts.push(`${short} ${pct}%`);
    tips.push(`${long}: ${pct}% used${reset !== null && !over ? `, resets in ${inText(reset - now)}` : ""}`);
  }
  return parts.length ? { text: parts.join(" · "), warn, tip: tips.join("\n") } : null;
}

// "Allow for this chat": of a request's permission suggestions only rules and folders, each scoped to
// the session. Claude Code suggests a rule saved to the project's local settings and a switch to
// Accept edits too (seen 2026-11-30); passing those made "for this chat" permanent and changed the
// mode. A session rule was honoured for the rest of the session, with no settings file written.
function chatRules(suggestions) {
  return (suggestions ?? []).filter((s) => s && (s.type === "addRules" || s.type === "addDirectories"))
    .map((s) => ({ ...s, destination: "session" }));
}

// The rules as Claude Code writes them ("Bash(touch x)"), and the folders.
function ruleText(suggestions) {
  return chatRules(suggestions).flatMap((s) => s.type === "addRules"
    ? (s.rules ?? []).map((r) => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName))
    : (s.directories ?? [])).join(" · ");
}

// An edit as diff lines ([sign, text]): Edit and MultiEdit as removed then added lines per change,
// Write as all added (at most EDIT_LINES drawn; `more` counts the rest). null for other tools.
const EDIT_LINES = 200;
function editLines(name, input) {
  const split = (text) => (text ? String(text).replace(/\n$/, "").split("\n") : []);
  let changes;
  if (name === "Edit") changes = [input ?? {}];
  else if (name === "MultiEdit") changes = input?.edits ?? [];
  else if (name === "Write") changes = [{ old_string: "", new_string: input?.content ?? "" }];
  else return null;
  const all = changes.flatMap((c) => [...split(c.old_string).map((l) => ["-", l]), ...split(c.new_string).map((l) => ["+", l])]);
  return { lines: all.slice(0, EDIT_LINES), more: Math.max(0, all.length - EDIT_LINES),
    added: all.filter(([s]) => s === "+").length, removed: all.filter(([s]) => s === "-").length };
}

// The @ file picker: the word typed after an @ (at the start or after a space) up to the cursor.
function mentionAt(text, cursor) {
  const m = String(text ?? "").slice(0, cursor).match(/(^|\s)@([^\s@"]*)$/);
  if (!m) return null;
  const after = String(text).slice(cursor);
  if (after && !/^\s/.test(after)) return null; // the cursor is inside a word
  return { at: cursor - m[2].length - 1, query: m[2] };
}

// Files matching the query: names starting with it, then names containing it, then paths.
function fileMatches(files, query) {
  const q = String(query ?? "").toLowerCase();
  if (!q) return [...files];
  const name = (f) => f.split("/").pop().toLowerCase();
  const rank = (f) => (name(f).startsWith(q) ? 0 : name(f).includes(q) ? 1 : f.toLowerCase().includes(q) ? 2 : -1);
  // Ties: shorter paths first (the top-level file is usually the one meant), then by name.
  return files.map((f) => [rank(f), f]).filter(([r]) => r >= 0)
    .sort((a, b) => a[0] - b[0] || a[1].length - b[1].length || a[1].localeCompare(b[1])).map(([, f]) => f);
}

// Effort levels as Claude Code names them, for people.
const EFFORT_LABELS = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max", auto: "Auto" };

// "Opus 5.5 · High": the model in use (a resolved id, named from models.json; the alias
// "default" names no model of its own) and the effort, when known.
function modelLabel(models, resolved, effort) {
  const m = (models ?? []).find((x) => x.resolved === resolved && x.value !== "default");
  const name = m?.label ?? resolved ?? "Model";
  return effort ? `${name} · ${EFFORT_LABELS[effort] ?? effort}` : name;
}

// The menu's models: Claude Code's short names (its own picker leads with them), plus the model
// in use when it is none of them.
function menuModels(models, resolved) {
  const short = (models ?? []).filter((m) => !m.value.startsWith("claude-"));
  const current = (models ?? []).find((m) => m.resolved === resolved && m.value !== "default");
  return current && !short.some((m) => m.resolved === resolved && m.value !== "default") ? [...short, current] : short;
}

function toolLine(name, input, cwd) {
  const rel = (p) => (p && cwd && String(p).startsWith(cwd + "/") ? String(p).slice(cwd.length + 1) : p);
  const first = (s) => String(s ?? "").split("\n")[0];
  // While the input still streams in, a value may be missing: then the verb alone.
  const say = (text, value) => (value === undefined || value === null || value === "" ? text.replace(/:$/, "") : `${text} ${value}`);
  switch (name) {
    case "Bash": return [input?.description || say("Ran", first(input?.command)), "terminal"];
    case "Read": return [say("Read", rel(input?.file_path)), "file-text"];
    case "Write": return [say("Wrote", rel(input?.file_path)), "square-pen"];
    case "Edit": case "MultiEdit": return [say("Edited", rel(input?.file_path)), "square-pen"];
    case "Glob": return [say("Found files:", input?.pattern), "search"];
    case "Grep": return [say("Searched for", input?.pattern), "search"];
    case "WebFetch": return [say("Fetched", input?.url), "search"];
    case "WebSearch": return [say("Searched the web:", input?.query), "search"];
    case "TodoWrite": return ["Updated the to-do list", "check"];
    case "Task": case "Agent": return [say("Agent:", input?.description), "layers"];
    case "ToolSearch": return [name, "search"];
    // Any other tool: a wrench (Herdr's "square" read as an empty checkbox).
    default: return [mcpLabel(name) ?? name, `${OWN_ICONS}/wrench.svg`];
  }
}

// An MCP tool's name as people read it: mcp__youtube-analytics__youtube_analytics_overview →
// "Youtube Analytics · overview" (the server's name, the tool's without its repeat of it). Null
// for a name that isn't an MCP tool's.
function mcpLabel(name) {
  const m = /^mcp__(.+?)__(.+)$/.exec(String(name ?? ""));
  if (!m) return null;
  let server = m[1].replace(/^claude_ai_/, "");
  // A plugin's server: mcp__plugin_<plugin>_<server>__tool, the plugin's name has no "_".
  const plugin = /^plugin_[^_]+_(.+)$/.exec(server);
  if (plugin) server = plugin[1];
  const words = server.split(/[-_\s]+/).filter(Boolean);
  const prefix = words.join("_").toLowerCase() + "_";
  let tool = m[2];
  if (tool.toLowerCase().replace(/-/g, "_").startsWith(prefix) && tool.length > prefix.length) tool = tool.slice(prefix.length);
  const title = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
  return `${title} · ${tool.replace(/_/g, " ")}`;
}

// What tells calls of one tool apart: per call, the inputs whose values differ between the calls
// ("video_id: abc · start: 2026-11-01"; at most 3, each cut short). Empty when all are the same.
function inputDiffs(inputs, keys = 3, width = 40) {
  const value = (v) => (typeof v === "string" ? v : JSON.stringify(v) ?? "");
  const all = [...new Set(inputs.flatMap((x) => (x && typeof x === "object" ? Object.keys(x) : [])))];
  const differ = all.filter((k) => new Set(inputs.map((x) => JSON.stringify(x?.[k]))).size > 1);
  const cut = (s) => (s.length > width ? `${s.slice(0, width - 1)}…` : s);
  return inputs.map((x) => differ.filter((k) => x?.[k] !== undefined).slice(0, keys)
    .map((k) => `${k}: ${cut(value(x[k]).replace(/\s+/g, " "))}`).join(" · "));
}

// Whether a call still runs (its row spins): no result yet, and no card about it waits for the
// person (a plan to approve, a permission, a question), as then nothing runs until they answer.
/** @param {any} call @returns {boolean} */
const stepRuns = (call) => !call.result && !call.waiting;

// The rows as drawn: thoughts in a row become one, calls of one tool in a row one group ("tools"),
// and the steps between two of Claude's replies (calls, groups, thoughts) fold into one "run".
// While Claude works, the last `keep` steps stay unfolded, so what it's doing stays in view.
function foldRows(items, working, keep = 3) {
  const grouped = [];
  for (const it of items) {
    const prev = grouped[grouped.length - 1];
    if (it.kind === "thinking" && prev?.kind === "thinking" && !it.live && !prev.live) {
      grouped[grouped.length - 1] = { ...prev, text: `${prev.text}\n\n---\n\n${it.text}` };
    } else if (it.kind === "tool" && prev && (prev.kind === "tool" || prev.kind === "tools") && prev.name === it.name) {
      if (prev.kind === "tools") prev.calls.push(it);
      else grouped[grouped.length - 1] = { kind: "tools", id: prev.id, name: it.name, calls: [prev, it] };
    } else grouped.push(it);
  }
  const work = (x) => x.kind === "tool" || x.kind === "tools" || x.kind === "thinking";
  const rows = [];
  for (let i = 0; i < grouped.length;) {
    let j = i;
    while (j < grouped.length && work(grouped[j])) j++;
    // The steps still going on: their last ones stay out of the fold.
    const end = working && j === grouped.length ? Math.max(i, j - keep) : j;
    if (end - i >= 2) {
      const steps = grouped.slice(i, end);
      const calls = steps.flatMap((x) => (x.kind === "tools" ? x.calls : x.kind === "tool" ? [x] : []));
      rows.push({ kind: "run", id: steps[0].id, rows: steps, tools: calls.length,
        thoughts: steps.filter((x) => x.kind === "thinking").length,
        failed: calls.filter((c) => c.result?.error).length,
        running: calls.some(stepRuns) });
      rows.push(...grouped.slice(end, j));
      i = j;
    } else if (j > i) { rows.push(...grouped.slice(i, j)); i = j; }
    else rows.push(grouped[i++]);
  }
  return rows;
}

// The "Thinking…" line under the chat: while a turn runs and nothing streams yet. Not while a card
// (a plan, a permission, a question) waits for the person: Claude is waiting for them then.
/** @param {boolean} working @param {number} liveCount @param {unknown} waiting @returns {boolean} */
function thinkingShown(working, liveCount, waiting) {
  return Boolean(working) && !liveCount && !waiting;
}

// The drawn rows with each turn's last reply marked (turnEnd): no step or reply of Claude's follows
// it before the next message, and, as the last row, Claude has stopped. Only that reply keeps a
// Copy row under it; the others show Copy over their corner, so short replies between folded
// steps don't each carry an empty row (2026-12-04).
/** @param {any[]} rows @param {boolean} working @returns {any[]} */
function markTurnEnds(rows, working) {
  const claude = (/** @type {any} */ x) => ["text", "tool", "tools", "thinking", "run"].includes(x?.kind);
  return rows.map((row, i) => {
    if (row.kind !== "text") return row;
    let j = i + 1;
    while (j < rows.length && rows[j].kind !== "user" && !claude(rows[j])) j++;
    const end = j < rows.length ? rows[j].kind === "user" : !working;
    return end ? { ...row, turnEnd: true } : row;
  });
}

// A terminal's title as a tab name, the way the tab bar reads it (Adwaita's tabs mod: label):
// without the status glyph Claude Code puts first; null when it says nothing about the
// conversation (empty, the program's own name, a path, user@host).
function liveTitle(pane) {
  const raw = String(pane?.title ?? "");
  const clean = raw.replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").replace(/\s+/g, " ").trim().slice(0, 60);
  const path = /^[~/]|^[A-Za-z]:\\/.test(raw.replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const prog = pane?.program;
  if (!clean || path || clean.includes("@") || clean === pane?.terminal || clean === prog?.name || clean.toLowerCase() === prog?.key) return null;
  return clean;
}

// A chat's name from its first message (not a slash or ! command): its first line, cut short.
function firstTitle(items) {
  const text = items.find((it) => it.kind === "user" && it.text && !/^[/!]/.test(it.text.trim()))?.text;
  const line = splitFileRefs(String(text ?? "")).text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  const clean = line.replace(/\s+/g, " ");
  return clean.length > 60 ? `${clean.slice(0, 59).trimEnd()}…` : clean || null;
}

// Whether the person named the tab: Herdr counts any name given as named, also "Chat" and the
// name this mod carried over (`auto`), which aren't the person's.
const namedByPerson = (tab, auto) => Boolean(tab?.named) && tab.name !== "Chat" && tab.name !== auto;

// A group's line: what its calls did together ("Ran 5 commands"), or the tool and a count.
function groupLine(name, n, line) {
  switch (name) {
    case "Bash": return `Ran ${n} commands`;
    case "Read": return `Read ${n} files`;
    case "Write": return `Wrote ${n} files`;
    case "Edit": case "MultiEdit": return `Made ${n} edits`;
    case "Glob": case "Grep": return `Searched ${n} times`;
    case "WebFetch": return `Fetched ${n} pages`;
    case "WebSearch": return `Searched the web ${n} times`;
    case "Task": case "Agent": return `Ran ${n} agents`;
    default: return `${line} ×${n}`;
  }
}

// "Used 15 tools · thought twice · 1 failed".
function runSummary(run) {
  const times = (n) => (n === 1 ? "once" : n === 2 ? "twice" : `${n} times`);
  return [run.tools ? `Used ${run.tools} tool${run.tools === 1 ? "" : "s"}` : null,
    run.thoughts ? `${run.tools ? "thought" : "Thought"} ${times(run.thoughts)}` : null,
    run.failed ? `${run.failed} failed` : null].filter(Boolean).join(" · ");
}

export { thinkingShown, handedOver, turnErrorText, mentionText, composerBorder, toolbarFit, dictationOn, isDictationKey, insertDictation, voiceItems, slashMatches, remoteCards, elsewhere, chatCommand, withOwnCommands, resumeItems, terminalArgv, toolLine, liveOutput, mcpLabel, inputDiffs, foldRows, runSummary, groupLine, liveTitle, namedByPerson, firstTitle, panelDrop, mentionAt, fileMatches, editLines, chatRules, ruleText, splitFileRefs, questionAnswers, modelLabel, menuModels, splitBlocks, sinceFacts, sinceRow, sinceShown, awayText, usageLine, sessionFor, blockOutline, plainText, chipMarkdown, fitLabel, fitColumns, keyBindings, tableCell, tableText, cellWords, markTurnEnds, memo };
export default class Chat extends View {
  init(_props, cx) {
    const p = props() ?? {};
    if (p.switch) { if (!checking()) this.switchTab(p.switch, cx); return; }
    if (p.move) { if (!checking()) this.moveTab(p.move, p.to, cx); return; }
    if (!p.session) { if (!checking()) this.launch(cx); return; }
    this.session = p.session;
    this.cwd = p.cwd;
    this.backend = backendOf(p.backend); // the agent: Claude Code, or Antigravity (a Gemini chat)
    this.dir = chatDir(p);
    this.chunks = [];        // view files read so far (the last one may still grow)
    // Each record is parsed once, as it arrives; `version` counts arrivals, so the rows are rebuilt
    // only when something new came (not on every frame: typing redraws the chat on each key).
    this.recs = [];
    this.parsed = [];        // per view file: how far its complete lines have been parsed
    this.version = 0;
    /** @type {Record<string, string>} */
    this.listTexts = {};     // models.json and commands.json as last read (readList)
    this.shown = WINDOW;     // rows drawn, counted from the end ("Show earlier messages" adds more)
    this.live = {};
    this.open = new Set();   // expanded tool rows
    this.sent = 0;
    this.scroll = ScrollHandle.new();
    // The chat opens at its end and stays there as replies arrive, unless the person scrolls up
    // (then a button jumps back). A plain ScrollHandle has no scroll_to_bottom (only virtual
    // lists do): the end is an empty marker after the conversation, revealed with scroll_to_item.
    this.stick = true;
    this.input = TextareaState.new({ placeholder: `Reply to ${agentNames(this.backend).name}…` });
    this.input.set_auto_grow(1, 10);
    this.input.on("submit", (e, cx) => this.onSubmit(e, cx));
    // Ctrl+V with no text on the clipboard (a file copied in Files, or an image): the field finds
    // nothing to paste and says so; the chat then asks the system clipboard itself.
    this.input.on("paste_other", (_e, cx) => cx.spawn(async (cx) => this.pasteFiles(cx)));
    // The "/" menu follows the text: open while it is a "/" and a command name being typed.
    this.slashText = "";
    this.slashSel = 0;
    this.slashTop = 0;
    this.dictation = null; // hold-Space dictation in progress: {id, phase, snap, ...} (composerKeyDown)
    this.voice = null; // dictation's models and whether it works (loadVoice); null until known
    this.voiceDownload = null;
    cx.spawn(async (cx) => this.loadVoice(cx));
    // The composer's hairline follows the cursor (composerBorder).
    this.input.on("focus", (_e, cx) => { this.composerFocused = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.composerFocused = false; this.dictationBlur(cx); cx.notify(); });
    this.input.on("change", (_e, cx) => {
      const v = this.input.value();
      if (v !== this.slashText) { this.slashText = v; this.slashSel = 0; this.slashTop = 0; if (v) this.picker = null; cx.notify(); }
      // The @ file picker follows the word after an @ at the cursor.
      const mention = mentionAt(v, this.input.selected_range?.()?.end ?? v.length);
      if (JSON.stringify(mention) !== JSON.stringify(this.mention)) { this.mention = mention; this.fileSel = 0; this.fileTop = 0; cx.notify(); }
      if (mention && !(this.files && Date.now() - this.files.at < 30000)) cx.spawn(async (cx) => this.loadFiles(cx));
      // A Logseq block reference typed or pasted turns into a chip once Logseq answers.
      if (v.includes("((")) cx.spawn(async (cx) => this.blockRefsToChips(cx));
    });
    // Shift+Tab cycles the permission mode, as in Claude Code's terminal app. The text field
    // (gpui-component's Input, key context "Input") binds Shift+Tab to outdent itself, so a key
    // handler around it never hears it, and neither does Herdr's keys.json. A binding in the same
    // context, scoped to inputs inside this composer and added later, wins there; its action
    // travels outward from the field to the composer's on_action. Bound once per app (the keymap
    // is the application's).
    // The chat itself takes the keyboard when clicked outside the composer (track_focus below), so
    // Shift+Tab works there too: bound in the chat's own key context ("HerdrChat").
    this.focus = cx.focus_handle();
    // A waiting card (permission, question, plan) takes the keyboard when it appears and the
    // composer is empty, so digits and Enter answer it (as in Claude Code's terminal app).
    this.cardFocus = cx.focus_handle();
    this.questions = new Map(); // request → {step, picks: [{chosen: [labels], other}]}
    // A question card's "own answer" field (text state can't be made while drawing; one card asks
    // at a time, so one field serves).
    this.otherInput = TextareaState.new({ placeholder: "Or type your own answer" });
    this.otherInput.set_auto_grow?.(1, 4);
    this.otherInput.on("change", (_e, cx) => {
      const q = this.asking;
      if (!q) return;
      const p = q.st.picks[q.st.step];
      p.other = this.otherInput.value();
      if (p.other.trim() && !q.questions[q.st.step]?.multiSelect) p.chosen = [];
      cx.notify();
    });
    this.otherInput.on("submit", (_e, cx) => { if (this.asking) this.questionEnter(this.asking.it, cx); });
    // The waiting permission or plan card's reason field: sent with Decline / Keep planning.
    this.reasonInput = TextareaState.new({ placeholder: "Why not? (optional, sent with Decline)" });
    this.reasonInput.set_auto_grow?.(1, 4);
    this.reasonInput.on("submit", (_e, cx) => {
      const it = this.waitingItem;
      if (it?.tool === "ExitPlanMode") this.keepPlanning(it); else if (it) this.decline(it);
      cx.notify();
    });
    // While the "/" menu is open the composer's context is "HerdrChatSlash" instead, where Up, Down,
    // Tab and Esc move through the menu (the text field binds them too, so they're scoped the same
    // way as Shift+Tab).
    // The keymap is the application's and Herdr rebuilds it whenever keys.json is written, dropping
    // every mod's bindings (ChmaraX/herdr-chat found it; our own install.sh writes keys.json). So the
    // keys are bound when the first chat opens and again after each change of keys.json's text,
    // by whichever chat sees the change first (module state is shared by every chat).
    if (!checking()) {
      // A freshly loaded copy of this code (first chat, or a reinstall's hot reload, after which
      // globalThis may still hold the old copy's state) binds once: the keymap it finds may be
      // one Herdr rebuilt meanwhile.
      if (globalThis.__herdrChatKeysModule !== MODULE_LOAD) {
        globalThis.__herdrChatKeysModule = MODULE_LOAD;
        if (globalThis.__herdrChatKeysText5 === undefined) globalThis.__herdrChatKeysText5 = null;
        this.bindKeys(cx);
      }
      cx.spawn(async (cx) => {
        const file = `${appHome()}/keys.json`;
        // A write of the same text may rebuild the keymap too: its modification time counts as well
        // (`date -r` gives it on GNU and BSD alike).
        const state = async () => `${(await exec("date", ["-r", file, "+%s"]).catch(() => null))?.stdout?.trim() ?? ""}\n${(await readTextFile(file).catch(() => null)) ?? ""}`;
        const first = await state();
        if (globalThis.__herdrChatKeysText5 === null) globalThis.__herdrChatKeysText5 = first;
        for (;;) {
          await watchFolder(appHome());
          if (this.claimKeys(await state())) { await sleep(cx, 1000); this.bindKeys(cx); } // after Herdr's rebuild
        }
      });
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
        if (command === "terminal" && this.meta?.tab && agentNames(this.backend).terminal) openOverlay(SWITCHER(this.meta.tab));
      }
    });
    cx.spawn(async (cx) => {
      for (;;) {
        await watchFolder(this.dir);
        await this.load(cx);
      }
    });
    // Logseq blocks the timeline asks for while drawing (render has no cx to redraw with).
    this.blockQueue = [];
    cx.spawn(async (cx) => {
      for (;;) {
        await new Promise((wake) => { this.wakeBlocks = wake; });
        for (const uuid of this.blockQueue.splice(0)) await this.logseqBlock(uuid, cx).done;
      }
    });
    // A block reference another panel sent (see takeInsert): render wakes this when INSERT changes.
    this.insertSeen = 0;
    cx.spawn(async (cx) => {
      for (;;) {
        await new Promise((wake) => { this.wakeInsert = wake; });
        const req = shared(INSERT);
        const text = takeInsert(req, this.meta?.tab, this.insertTaken, Date.now());
        if (!text) continue;
        this.insertTaken = req.at;
        setShared(INSERT, null);
        await this.insertRef(text, cx);
      }
    });
    // Since you left: whether this chat's tab is the one shown (unknown tab: counted as shown).
    cx.spawn(async (cx) => {
      for (;;) {
        await sleep(cx, 2000);
        const tab = this.meta?.tab;
        const shownTab = spaces().find((sp) => sp.active)?.tabs?.find((tb) => tb.active)?.id;
        const before = this.since;
        this.noteShown(!tab || shownTab === tab, Date.now(), this.model().items.length);
        if (this.since !== before) cx.notify();
        await this.nameTab();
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
      const backend = backendOf(props()?.backend); // "antigravity": a Gemini chat (herdr-chat-gemini)
      await exec("mkdir", ["-p", `${stateDir(session)}/inbox`]);
      const before = new Set((space.tabs ?? []).map((t) => t.id));
      run("tab.new", { name: "Chat", mod: "herdr-chat", props: { session, cwd, backend }, focus: true });
      let tab = null;
      await until(cx, () => (tab = (spaces().find((s) => s.id === space.id)?.tabs ?? []).find((t) => !before.has(t.id))?.id ?? null), 4000);
      if (!tab) throw new Error("The chat tab didn't appear");
      const bridge = await startBridge(cx, { session, cwd, space: space.id, tab, resume: false, mode: defaultMode(backend), model: lastModel(backend), effort: lastEffort(backend), backend });
      await saveMeta({ session, cwd, space: space.id, tab, bridge, mode: "chat", backend });
    } catch (e) {
      notify({ title: `Couldn't start a ${agentNames(props()?.backend).name} chat`, body: String(e?.message ?? e), level: "error" });
    } finally {
      if (overlay) closeOverlay(overlay);
    }
  }

  // ---- switching a tab between chat and terminal ----------------------------------------------

  // Replaces a tab by a new one in the same place, holding `spec` (tab.new's argv or mod): the
  // content never shares a tab, which would show Herdr's split chrome (a grey line) for a moment.
  // A name the person gave the tab stays; otherwise `name` (or Herdr's own naming). `auto` is the
  // name this mod gave the tab, not the person. Returns whether the new tab's name is automatic.
  async replaceTab(cx, oldTab, spec, name, auto) {
    const space = spaces().find((sp) => (sp.tabs ?? []).some((t) => t.id === oldTab));
    if (!space) throw new Error("The tab is gone");
    const old = space.tabs.find((t) => t.id === oldTab);
    const own = namedByPerson(old, auto);
    const keep = own ? old.name : name;
    const before = new Set(space.tabs.map((t) => t.id));
    run("tab.new", { ...spec, space: space.id, focus: true, ...(keep ? { name: keep } : {}) });
    let fresh = null;
    await until(cx, () => (fresh = (spaces().find((sp) => sp.id === space.id)?.tabs ?? []).find((t) => !before.has(t.id))?.id ?? null), 4000);
    if (!fresh) throw new Error("The new tab didn't open");
    const at = (spaces().find((sp) => sp.id === space.id)?.tabs ?? []).findIndex((t) => t.id === oldTab);
    if (at >= 0) run("tab.move", { id: fresh, index: at + 1 }); // into the old tab's place (1-based)
    run("tab.close", { id: oldTab, confirmed: true });
    return { tab: fresh, space: space.id, autoName: own ? null : name ?? null };
  }

  // Ends a chat's bridge (its agent saves the conversation) before its tab becomes a terminal app.
  async stopChat(cx, meta) {
    if (!meta) throw new Error("This chat has no record");
    if (await bridgeAlive(meta.bridge)) {
      await hc(["kill", meta.bridge]);
      let gone = false;
      for (const end = Date.now() + 8000; Date.now() < end && !gone; await sleep(cx, 150)) gone = !(await bridgeAlive(meta.bridge));
      if (!gone) throw new Error(`${agentNames(meta.backend).agent} didn't stop`);
    }
    await stopRecordedBridge(cx, meta); // also one the record lost track of
  }

  async switchTab(tab, cx) {
    const overlay = props()?.overlay;
    if (switching().has(tab)) { if (overlay) closeOverlay(overlay); return; }
    switching().add(tab);
    try {
      const inTab = panes().filter((x) => x.tab === tab);
      const chatPane = inTab.find((x) => x.mod === "herdr-chat");
      const meta = (await metas()).find((m) => m.tab === tab);
      const agyPane = inTab.find(runsAgy);
      const runs = agyPane ? "agy" : inTab.some(runsClaude) ? "claude" : null;
      const plan = switchPlan(meta, Boolean(chatPane), runs);
      if (plan === "to-agy") {
        // Gemini chat → Antigravity's terminal app on the same conversation (the chat's ACP
        // session id is agy's conversation id, saved in acp.json), in the chat's folder.
        await this.stopChat(cx, meta);
        let acp = {};
        try { acp = JSON.parse(await readTextFile(`${chatDir(meta)}/acp.json`) ?? "") ?? {}; } catch { /* a fresh one */ }
        const fresh = await this.replaceTab(cx, tab, { folder: meta.cwd, argv: agyTerminal(acp.sessionId ?? null, acp) }, null, meta.autoName);
        await saveMeta({ ...meta, ...fresh, mode: "terminal", bridge: null });
      } else if (plan === "agy-to-chat") {
        // agy → a Gemini chat on the conversation it runs, its history shown (the shim imports
        // what session/load replays). Back in the chat it came from when it was one.
        if (agyPane.status === "working" || agyPane.status === "blocked") throw new Error("Gemini is busy: switch when it's done");
        const conversation = await agyConversation(agyPane.terminal);
        const from = backendOf(meta?.backend) === "antigravity" ? meta : null;
        const session = from?.session ?? uuid();
        const chat = from?.chat;
        const cwd = from?.cwd || agyPane.cwd;
        if (!cwd) throw new Error("Couldn't tell which folder this tab is in");
        await exec("mkdir", ["-p", `${chatDir({ session, chat })}/inbox`]);
        const backend = "antigravity";
        const fresh = await this.replaceTab(cx, tab, { mod: "herdr-chat", props: { session, chat, cwd, backend } }, liveTitle(agyPane) ?? "Gemini", from?.autoName ?? meta?.autoName);
        await until(cx, () => !alive(agyPane.terminal), 5000);
        await stopRecordedBridge(cx, { session, chat });
        const bridge = await startBridge(cx, { session, chat, cwd, ...fresh, backend, conversation, importing: Boolean(conversation), resume: Boolean(from), mode: defaultMode(backend), model: lastModel(backend), effort: lastEffort(backend) });
        await saveMeta({ session, chat, cwd, backend, ...fresh, bridge, mode: "chat" });
      } else if (plan === "reopen") {
        // A Gemini chat an older version turned into a terminal tab: back into its chat, resumed.
        const { session, chat, cwd, backend } = meta;
        const fresh = await this.replaceTab(cx, tab, { mod: "herdr-chat", props: { session, chat, cwd, backend } }, meta.autoName ?? "Chat", meta.autoName);
        await stopRecordedBridge(cx, meta);
        const bridge = await startBridge(cx, { session, chat, cwd, ...fresh, resume: true, mode: defaultMode(backend), model: lastModel(backend), effort: lastEffort(backend), backend });
        await saveMeta({ ...meta, ...fresh, bridge, mode: "chat" });
      } else if (chatPane) {
        // Chat → terminal: end the bridge (Claude Code saves the session), then replace the chat's
        // tab by one running the terminal app on the same session, in the chat's folder.
        await this.stopChat(cx, meta);
        // No name: the terminal app's own title names the tab again (unless the person named it).
        const fresh = await this.replaceTab(cx, tab, { folder: meta.cwd, argv: terminalArgv(meta, await transcriptExists(meta.session, meta.cwd)) }, null, meta.autoName);
        await saveMeta({ ...meta, ...fresh, mode: "terminal", bridge: null });
      } else {
        // Terminal → chat: only between turns, on the session the tab runs (see sessionFor).
        const cli = inTab.find(runsClaude);
        if (!cli) throw new Error("This tab isn't running Claude Code");
        if (cli.status === "working" || cli.status === "blocked") throw new Error("Claude is busy: switch when it's done");
        const found = await sessionFor(cli.terminal, meta?.session);
        const { session, resume } = found;
        const cwd = found.cwd || meta?.cwd || cli.cwd;
        // Back in the chat it came from (its folder is named after its first session, see chatDir).
        const chat = meta?.session === session ? meta.chat : undefined;
        await exec("mkdir", ["-p", `${chatDir({ session, chat })}/inbox`]);
        // The chat keeps the name the terminal app gave the tab (its title of the conversation).
        const fresh = await this.replaceTab(cx, tab, { mod: "herdr-chat", props: { session, chat, cwd } }, liveTitle(cli) ?? "Chat", meta?.autoName);
        // Closing the old tab ended the terminal app; then the session is free to resume headless.
        await until(cx, () => !alive(cli.terminal), 5000);
        // A bridge of this chat still running while its tab was a terminal is an orphan (one an
        // earlier switch lost track of): it would hold the session, so it goes first.
        await stopRecordedBridge(cx, { session, chat });
        const forkFrom = meta?.session === session ? meta.forkFrom : undefined; // a fork's origin stays with it
        const bridge = await startBridge(cx, { session, chat, cwd, ...fresh, resume, importing: resume, forkFrom, mode: defaultMode(), model: lastModel(), effort: lastEffort() });
        await saveMeta({ session, chat, cwd, ...fresh, bridge, mode: "chat", ...(forkFrom ? { forkFrom } : {}) });
      }
    } catch (e) {
      notify({ title: "Couldn't switch", body: String(e?.message ?? e), level: "error" });
    } finally {
      switching().delete(tab);
      if (overlay) closeOverlay(overlay);
    }
  }

  // Moves a chat's tab to another space (the macOS theme's spaces list opens this mod as an overlay
  // {move: <tab>, to: <space>} when a chat tab is dropped on a space). Herdr has no command for it
  // and a chat has no terminal to park, so a new chat tab on the same chat opens there, the chat's
  // record follows it (before the old tab closes: a chat whose tab is gone gets its bridge stopped),
  // and the old tab closes. The bridge keeps running throughout; the tab's name goes along.
  async moveTab(tab, to, cx) {
    const overlay = props()?.overlay;
    if (switching().has(tab)) { if (overlay) closeOverlay(overlay); return; }
    switching().add(tab);
    try {
      const from = spaces().find((sp) => (sp.tabs ?? []).some((t) => t.id === tab));
      if (!from) throw new Error("The tab is gone");
      if (from.id === to) return;
      if (!spaces().some((sp) => sp.id === to)) throw new Error("The space is gone");
      if (!panes().some((x) => x.tab === tab && x.mod === "herdr-chat")) throw new Error("This tab isn't a chat");
      const meta = (await metas()).find((m) => m.tab === tab);
      if (!meta) throw new Error("This chat has no record");
      const old = from.tabs.find((t) => t.id === tab);
      const before = new Set(spaces().flatMap((sp) => sp.tabs ?? []).map((t) => t.id));
      run("tab.new", { mod: "herdr-chat", props: { session: meta.session, chat: meta.chat, cwd: meta.cwd, backend: meta.backend }, space: to, focus: true,
        ...(old.named ? { name: old.name } : {}) });
      let fresh = null;
      await until(cx, () => (fresh = (spaces().find((sp) => sp.id === to)?.tabs ?? []).find((t) => !before.has(t.id))?.id ?? null), 4000);
      if (!fresh) throw new Error("The new tab didn't open");
      await saveMeta({ ...meta, tab: fresh, space: to });
      run("tab.close", { id: tab, confirmed: true });
    } catch (e) {
      notify({ title: "Couldn't move the chat", body: String(e?.message ?? e), level: "error" });
    } finally {
      switching().delete(tab);
      if (overlay) closeOverlay(overlay);
    }
  }

  // ---- following the bridge -----------------------------------------------------------------

  async load(cx) {
    // A rebuilt view (an import) has a new generation: read it all again. The length check below
    // misses one rebuilt longer than before (2026-12-02).
    let gen = null;
    try { gen = JSON.parse((await readTextFile(`${this.dir}/view.json`)) || "null")?.generation ?? null; } catch { /* none yet */ }
    if (this.generation !== undefined && gen !== this.generation) {
      this.chunks = []; this.parsed = []; this.recs = []; this.version++;
    }
    this.generation = gen;
    // Finished chunks never change: read only the last one again, and any new ones.
    for (let n = Math.max(1, this.chunks.length); ; n++) {
      const text = await readTextFile(`${this.dir}/view-${String(n).padStart(4, "0")}.jsonl`);
      if (text === null) break;
      const i = n - 1;
      if (text.length < (this.chunks[i]?.length ?? 0)) {
        // Rewritten (a transcript import starts the view over): read everything again.
        this.chunks = []; this.parsed = []; this.recs = []; this.version++;
        return this.load(cx);
      }
      this.chunks[i] = text;
      // Only complete lines not parsed before: a line still being written has no "\n" yet.
      let at = this.parsed[i] ?? 0;
      for (let end = text.indexOf("\n", at); end >= 0; at = end + 1, end = text.indexOf("\n", at)) {
        if (end === at) continue;
        try {
          const r = JSON.parse(text.slice(at, end));
          this.recs.push(r);
          this.version++;
        } catch { /* not a record */ }
      }
      this.parsed[i] = at;
    }
    try { this.live = JSON.parse((await readTextFile(`${this.dir}/live.json`)) || "{}"); } catch { this.live = {}; }
    try { this.meta = JSON.parse((await readTextFile(`${this.dir}/meta.json`)) || "null"); } catch { /* keep */ }
    // Usage windows (a small file the bridge replaces whole; absent with an older bridge).
    try { this.usage = JSON.parse((await readTextFile(`${this.dir}/usage.json`)) || "null"); } catch { /* keep */ }
    // Running commands' live output (replaced whole by the bridge about once a second).
    try { this.tasks = JSON.parse((await readTextFile(`${this.dir}/tasks.json`)) || "null"); } catch { /* keep */ }
    // The session's models and slash commands (the bridge asks Claude Code at start). Read every
    // time: after a restart the files hold the last run's lists until Claude Code has answered.
    const models = await this.readList("models.json"), commands = await this.readList("commands.json");
    if (models) this.models = models;
    if (commands) this.commands = commands;
    this.loaded = true;
    const count = this.chunks.reduce((n, c) => n + c.length, 0) + JSON.stringify(this.live).length;
    if (count !== this.seen) { this.seen = count; if (this.stick) this.follow = true; }
    const waiting = [...this.model().items].reverse().find((x) => x.kind === "permission" && !x.answer)?.request ?? null;
    if (waiting && waiting !== this.focusedCard) {
      this.focusedCard = waiting;
      // The card fades in: drawn clear first, shown a frame later (its opacity has a transition).
      if (cx.timer?.after) cx.timer.after(16, (cx) => { (this.appeared ??= new Set()).add(waiting); cx.notify(); });
      else (this.appeared ??= new Set()).add(waiting);
      if (!this.input?.value?.().trim() && this.cardMayTakeKeyboard()) { try { this.cardFocus?.focus(); } catch { /* not drawn yet */ } }
    }
    await this.keepSession();
    cx.notify();
  }

  // A chat still called "Chat" takes its first message as its name, as the bridge titles it (a
  // name the person gave, or one carried over from the terminal app, stays).
  async nameTab() {
    const m = this.meta;
    const tab = spaces().flatMap((sp) => sp.tabs ?? []).find((tb) => tb.id === m?.tab);
    if (!tab || namedByPerson(tab, m.autoName) || (tab.named && tab.name !== "Chat")) return;
    const name = firstTitle(this.model().items);
    if (!name || name === tab.name) return;
    run("tab.rename", { id: tab.id, name });
    this.meta = { ...m, autoName: name };
    try { await saveMeta(this.meta); } catch { this.meta = m; }
  }

  // After a /clear Claude Code goes on under a new session (the latest init's): the chat's record
  // follows it, so Resume and the terminal app continue the conversation as it is now, not the one
  // before the clear. The record stays in the chat's folder (`chat`: the session it started with).
  async keepSession() {
    const now = this.built?.init?.session;
    const m = this.meta;
    if (!m || !now || now === m.session) return;
    this.meta = { ...m, session: now, chat: m.chat ?? m.session };
    try { await saveMeta(this.meta); } catch { this.meta = m; /* tried again on the next load */ }
  }

  // What the chat shows: the rows built from the records (again only when new ones arrived), then
  // the messages sent but not yet echoed.
  model() {
    if (this.built?.version !== this.version) this.built = { version: this.version, ...this.history() };
    const { rows, working: busy, running, init, ended, mode, userCount } = this.built;
    let working = busy;
    const items = rows.slice();
    // Sent messages Claude Code hasn't echoed yet: shown at the end, and the chat counts as working.
    // Each ends with its own echo (the same text, recorded at most a second before it was sent: a
    // steered message can overtake a queued one, and echoes carry Claude Code's own uuid) or when
    // Claude Code confirms it was taken back in time.
    this.userCount = userCount;
    if (this.pending?.length) this.pending = this.settlePending(this.pending.map((p) => (typeof p === "string" ? { text: p, at: 0 } : p)));
    for (const p of this.pending ?? []) { items.push({ kind: "user", text: p.text, pending: p }); working = true; }
    this.mode = this.pendingMode ?? mode ?? "default";
    if (this.pendingMode && this.pendingMode === mode) this.pendingMode = null;
    this.initCommands = this.built.initCommands;
    if (init?.backend) this.backend = backendOf(init.backend);
    const { modelId, effort } = this.built;
    if (this.pendingModel && this.pendingModel === modelId) this.pendingModel = null;
    if (this.pendingEffort && this.pendingEffort === effort) this.pendingEffort = null;
    this.currentModel = this.pendingModel ?? modelId;
    this.currentEffort = this.pendingEffort ?? effort;
    return { items, working, running, init, ended, remote: this.built.remote };
  }

  // A list the bridge writes whole, when its file changed since the last read; else null (also when
  // it is missing, empty or broken: the chat keeps the list it has).
  /** @param {string} name @returns {Promise<any[] | null>} */
  async readList(name) {
    try {
      const text = await readTextFile(`${this.dir}/${name}`);
      if (!text || text === this.listTexts[name]) return null;
      const list = JSON.parse(text);
      if (!Array.isArray(list) || !list.length) return null;
      this.listTexts[name] = text;
      return list;
    } catch { return null; }
  }

  // Turns the records into rows, in order.
  history() {
    const items = [], results = new Map(), answers = new Map(), shells = new Map();
    let working = false, running = false, init = null, ended = null, mode = null, userCount = 0, modelId = null, effort = null;
    let shellOk = false; // the running bridge runs ! commands (one started before they existed doesn't)
    let states = false; // Claude Code reports session states: then idle, not a result, ends a turn
    const recs = this.recs;
    for (const r of recs) {
      if (r.k === "tool_result") results.set(r.id, r);
      if (r.k === "answer") answers.set(r.request, r);
    }
    // Remote Control: its cards (where it was turned on) and requests answered on another device.
    const cards = remoteCards(recs), away = elsewhere(recs);
    // Prompts of sub-agents still running: views saved before the bridge tagged a sub-agent's
    // prompt hold it as a user record, which is not the user's message.
    const agentPrompts = new Map();
    for (const [i, r] of recs.entries()) {
      if (cards.has(i)) items.push({ kind: "remote", id: `remote-${i}`, card: cards.get(i) });
      if (r.parent) continue; // a sub-agent's own steps: its Agent row stands for them
      // Everything before a start is finished history (imported transcripts have no turn results).
      if (r.k === "bridge" && r.event === "start") { running = true; ended = null; working = false; shellOk = Boolean(r.shell); }
      if (r.k === "bridge" && r.event === "exit") { running = false; working = false; ended = r; }
      if (r.k === "bridge" && r.event === "error") items.push({ kind: "error", text: r.message });
      // /clear: what came before is gone from Claude Code's context, so from the chat too.
      if (r.k === "reset") { items.length = 0; userCount = 0; }
      if (r.k === "init") { init = r; mode = r.mode ?? mode; }
      if (r.k === "mode") mode = r.mode;
      if (r.k === "init" && r.model) modelId = r.model;
      if (r.k === "model") modelId = r.model;
      if (r.k === "effort") effort = r.effort;
      if (r.k === "tool_result") agentPrompts.delete(r.id);
      if (r.k === "user" && [...agentPrompts.values()].includes(r.text)) continue;
      if (r.k === "user") { items.push({ kind: "user", text: r.text }); working = true; userCount++; }
      // A ! command (the bridge runs it; Claude reads it with the next message): one row, its output
      // filled in when it ends.
      if (r.k === "shell") { const it = { kind: "shell", id: r.id, command: r.command, result: null }; shells.set(r.id, it); items.push(it); }
      if (r.k === "shell_done" && shells.has(r.id)) shells.get(r.id).result = r;
      if (r.k === "assistant") for (const b of r.blocks ?? []) {
        if (b.type === "text" && b.text.trim()) items.push({ kind: "text", text: b.text, id: `${r.id}-${items.length}` });
        if (b.type === "thinking" && b.text.trim()) items.push({ kind: "thinking", text: b.text, id: `${r.id}-${items.length}` });
        if (b.type === "tool_use") items.push({ kind: "tool", id: b.id, name: b.name, input: b.input, result: results.get(b.id) });
        if (b.type === "tool_use" && (b.name === "Agent" || b.name === "Task") && typeof b.input?.prompt === "string") agentPrompts.set(b.id, b.input.prompt);
      }
      if (r.k === "permission") items.push({ kind: "permission", ...r, answer: away.has(r.request) ? "elsewhere" : answers.get(r.request)?.behavior, answers: answers.get(r.request)?.answers });
      if (r.k === "state") { states = true; if (r.state === "running") working = true; if (r.state === "idle") working = false; }
      if (r.k === "result") {
        if (!states) working = false;
        if (r.error && r.reason !== "aborted_streaming") items.push({ kind: "error", text: turnErrorText(r) });
        if (r.reason === "aborted_streaming") items.push({ kind: "note", text: "Stopped" });
      }
    }
    // Calls whose card has no answer yet wait for the person (stepRuns).
    const asked = new Set(items.filter((x) => x.kind === "permission" && !x.answer && x.tool_use).map((x) => x.tool_use));
    for (const x of items) if (x.kind === "tool" && asked.has(x.id)) x.waiting = true;
    const initCommands = (init?.commands ?? []).filter((n) => typeof n === "string").map((name) => ({ name, description: "", hint: "" }));
    const remote = [...cards.values()].at(-1) ?? null; // the latest card: Remote Control as it is now
    return { rows: items, working, running, init, ended, mode, userCount, initCommands, modelId, effort, shellOk, remote };
  }

  // ---- sending ------------------------------------------------------------------------------

  // The pending messages still waiting: echoes and take-backs since they were sent settle them.
  settlePending(pending) {
    const gone = new Set(), claimed = new Set();
    const oldest = Math.min(...pending.map((p) => p.at ?? 0)) - 1000;
    for (let i = this.recs.length - 1; i >= 0; i--) {
      const r = this.recs[i];
      if (r.at !== undefined && r.at < oldest) break;
      if (r.k === "unqueued" && r.ok) gone.add(r.uuid);
    }
    return pending.filter((p) => {
      if (p.uuid && gone.has(p.uuid)) return false;
      for (let i = this.recs.length - 1; i >= 0; i--) {
        const r = this.recs[i];
        if (r.at !== undefined && r.at < (p.at ?? 0) - 1000) break;
        if (r.k === "user" && r.text === p.text && !claimed.has(r)) { claimed.add(r); return false; }
        // A /clear is never echoed: Claude Code's reset stands for it.
        if (r.k === "reset" && CLEAR.test(p.text) && !claimed.has(r)) { claimed.add(r); return false; }
      }
      return true;
    });
  }

  // ---- the @ file picker -------------------------------------------------------------------------

  // The chat folder's files (git's list in a repository, else a capped find), kept 30 s.
  async loadFiles(cx) {
    if (this.filesLoading) return;
    this.filesLoading = true;
    try {
      const script = 'git -C "$1" ls-files --cached --others --exclude-standard 2>/dev/null | head -20000 && [ "$(git -C "$1" rev-parse --is-inside-work-tree 2>/dev/null)" = true ] || ' +
        '(cd "$1" && find . -type f -not -path "*/.git/*" -not -path "*/node_modules/*" 2>/dev/null | sed "s|^\\./||" | head -5000)';
      const r = await exec("sh", ["-c", script, "sh", this.cwd || "."]);
      this.files = { list: String(r.stdout ?? "").split("\n").filter(Boolean), at: Date.now() };
    } catch { this.files = { list: [], at: Date.now() }; }
    this.filesLoading = false;
    cx?.notify?.();
  }

  // The picker's files for the @ query, or null when it's closed.
  fileList() {
    if (!this.mention || !this.files?.list?.length || this.mentionClosed === this.slashText) return null;
    const list = fileMatches(this.files.list, this.mention.query).slice(0, 50);
    return list.length ? list : null;
  }

  // Puts the file in as a chip where "@query" was typed.
  pickFile(path, cx) {
    const { at, query } = this.mention ?? {};
    if (at === undefined) return;
    const end = at + 1 + query.length;
    const after = this.input.value().slice(end);
    this.input.set_selected_range({ start: at, end });
    const text = mentionText(path);
    this.input.replace_with_token({ id: `file-${Date.now()}`, text, label: path.split("/").pop() || path });
    if (!/^\s/.test(after)) this.input.replace(" ");
    this.mention = null;
    this.input.focus?.();
    cx?.notify?.();
  }

  fileMove(step, cx) {
    const list = this.fileList();
    if (!list) return;
    this.fileSel = ((this.fileSel ?? 0) + step + list.length) % list.length;
    cx.notify();
  }

  // ---- recalling sent messages ----------------------------------------------------------------

  // The messages you sent, oldest first (repeats in a row once).
  sentPrompts() {
    const out = [];
    for (const it of this.built?.rows ?? []) {
      const text = it.kind === "user" ? it.text : it.kind === "shell" ? `!${it.command}` : null;
      if (text && out.at(-1) !== text) out.push(text);
    }
    return out;
  }

  // Whether Up / Down walk the sent messages: the field is empty, or holds a recalled one untouched.
  recalling() {
    const text = this.slashText ?? "";
    return !text.trim() || (this.recall != null && text === this.recall.text);
  }

  // step -1: an older message; +1: a newer one, and past the newest, an empty field again.
  recallMove(step, cx) {
    const list = this.sentPrompts();
    if (!list.length) return;
    let i = this.recall ? this.recall.i + step : step < 0 ? list.length - 1 : null;
    if (i === null) return;
    if (i >= list.length) { this.recall = null; this.input.set_value(""); this.slashText = ""; cx?.notify?.(); return; }
    i = Math.max(0, i);
    const text = list[i];
    this.recall = { i, text };
    this.input.set_value(text);
    this.input.set_selected_range?.({ start: text.length, end: text.length });
    this.slashText = text;
    cx?.notify?.();
  }

  // Takes a steered or queued message back, if Claude Code hasn't taken it in yet.
  takeBack(p, cx) {
    if (!p?.uuid) return;
    p.takingBack = true;
    this.send({ type: "control_request", request_id: `takeback-${Date.now()}`, request: { subtype: "cancel_async_message", message_uuid: p.uuid } });
    cx?.notify?.();
  }

  async send(obj) {
    const name = `${Date.now()}-${String(this.sent++).padStart(4, "0")}.json`;
    await writeTextFile(`${this.dir}/inbox/${name}`, JSON.stringify(obj) + "\n", null);
  }

  // The "/" menu's commands for the composer's text, or null when it is closed.
  slashList() {
    // /resume's picker: earlier conversations in place of commands, until one is chosen or Esc.
    if (this.picker) return this.picker.items.length ? this.picker.items : null;
    // The field's own text wins: set_value from code fires no "change", and a stale slashText kept
    // the menu open over an empty composer.
    const now = this.input?.value?.();
    if (typeof now === "string" && now !== this.slashText) { this.slashText = now; this.slashSel = 0; this.slashTop = 0; }
    const v = this.slashText;
    // Names only from the session's start (system/init) until the bridge has asked for descriptions
    // (a bridge started by an older version of this mod never does).
    const commands = withOwnCommands(this.commands?.length ? this.commands : (this.initCommands ?? []), this.meta?.backend);
    if (!commands.length || !/^\/\S*$/.test(v) || v === this.slashClosed) return null;
    const list = slashMatches(commands, v.slice(1));
    return list.length ? list : null;
  }

  slashMove(step, cx) {
    const list = this.slashList();
    if (!list) return;
    this.slashSel = (this.slashSel + step + list.length) % list.length;
    cx.notify();
  }

  // Puts "/name " in the composer, to add arguments before sending.
  slashFill(command, cx) {
    if (command.session) { this.openSession(command, cx); return; }
    if (command.voice) { cx.spawn(async (cx) => this.voicePick(command, cx)); return; }
    const v = `/${command.name} `;
    this.input.set_value(v);
    this.slashText = v;
    this.input.set_selected_range({ start: v.length, end: v.length });
    this.input.focus();
    cx.notify();
  }

  // Files dropped on the chat go into the message as @ references, which Claude Code reads itself,
  // text and images alike (checked 2026-11-29, also quoted absolute paths with spaces); relative to
  // the chat's folder when inside it, as Orca writes them. Each is an inline token: the composer
  // shows a chip with the file's name, while the field's text (what is sent) has the reference.
  dropFiles(paths, cx) {
    const files = (paths ?? []).filter((p) => typeof p === "string" && p);
    if (!files.length) return;
    // One drop can reach more than one handler (the field and its wrapper): take it once.
    const key = files.join("\n"), now = Date.now();
    if (this.lastDrop && this.lastDrop.key === key && now - this.lastDrop.at < 500) return;
    this.lastDrop = { key, at: now };
    // macOS's screenshot preview, dragged, is a file in a protected temporary folder that is
    // deleted soon after (Claude Code couldn't read it): copied into the chat's folder first.
    const fleeting = (p) => /\/TemporaryItems\/NSIRD_screencaptureui_[^/]+\//.test(p);
    if (!files.some(fleeting)) return this.insertFiles(files, cx);
    return (async () => {
      const kept = [];
      for (const p of files) {
        if (!fleeting(p)) { kept.push(p); continue; }
        const dest = `${this.dir}/pasted/${Date.now()}-${p.split("/").pop()}`;
        await exec("mkdir", ["-p", `${this.dir}/pasted`]);
        const r = await exec("cp", ["--", p, dest]);
        if (r.code === 0) kept.push(dest);
        else notify({ title: "Couldn't keep the screenshot", body: String(r.stderr ?? "").trim() || p, level: "error" });
      }
      if (kept.length) this.insertFiles(kept, cx);
    })();
  }

  // A row of the files panel released over the chat (see panelDrop): its file, as a drop. Taken once;
  // the composer and the chat both listen, in case the field keeps the release to itself.
  takePanelDrop(cx) {
    const paths = panelDrop(shared(PANEL_DRAG), this.pressedAt, Date.now());
    if (!paths) return;
    setShared(PANEL_DRAG, null);
    this.dropFiles(paths, cx);
  }

  // A block reference at the cursor, with a space either side, then as a chip (blockRefsToChips).
  async insertRef(text, cx) {
    const v = this.input.value();
    const { start, end } = this.input.selected_range();
    const before = v.slice(0, start), after = v.slice(end);
    this.input.replace(`${before && !/\s$/.test(before) ? " " : ""}${text}${/^\s/.test(after) ? "" : " "}`);
    this.input.focus();
    cx.notify();
    await this.blockRefsToChips(cx);
  }

  // Files as @ reference chips at the cursor (see dropFiles).
  insertFiles(files, cx) {
    const root = (this.cwd ?? "").replace(/\/+$/, "");
    const v = this.input.value();
    const { start, end } = this.input.selected_range();
    const before = v.slice(0, start), after = v.slice(end);
    if (before && !/\s$/.test(before)) this.input.replace(" ");
    files.forEach((p, n) => {
      const rel = root && p.startsWith(root + "/") ? p.slice(root.length + 1) : p;
      const text = mentionText(rel);
      const label = p.replace(/\/+$/, "").split("/").pop() || p;
      this.input.replace_with_token({ id: `file-${Date.now()}-${n}`, text, label });
      if (n < files.length - 1 || !/^\s/.test(after)) this.input.replace(" ");
    });
    this.input.focus();
    cx.notify();
  }

  // Files or an image from the clipboard, as dropped files (@ references). Linux (Wayland): asks
  // wl-paste, since Herdr's clipboard reads text only. Copied files come as a text/uri-list; an
  // image alone (a screenshot copied, say) is saved to the chat's state folder first.
  async pasteFiles(cx) {
    try {
      let paths = [];
      if (window()?.platform === "macos") {
        // macOS: osascript (JavaScript for Automation) reads the clipboard; see MAC_CLIPBOARD.
        await exec("mkdir", ["-p", `${this.dir}/pasted`]);
        const r = await exec("osascript", ["-l", "JavaScript", "-e", MAC_CLIPBOARD, `${this.dir}/pasted/${Date.now()}.png`]);
        let got = {};
        try { got = JSON.parse(String(r.stdout ?? "").trim() || "{}"); } catch { /* nothing usable */ }
        paths = Array.isArray(got.files) ? got.files.filter((p) => typeof p === "string" && p) : typeof got.image === "string" ? [got.image] : [];
        if (paths.length) this.dropFiles(paths, cx);
        else notify({ title: "Nothing to paste", body: "The clipboard holds no text, files or image.", level: "info" });
        return;
      }
      const types = (await exec("wl-paste", ["--list-types"])).stdout.split("\n").map((x) => x.trim()).filter(Boolean);
      if (types.includes("text/uri-list")) {
        const list = (await exec("wl-paste", ["--no-newline", "--type", "text/uri-list"])).stdout;
        paths = list.split(/\r?\n/).map((u) => u.trim()).filter((u) => u.startsWith("file://"))
          .map((u) => decodeURIComponent(u.replace(/^file:\/\/[^/]*/, "")));
      } else {
        const type = types.find((x) => /^image\/(png|jpeg|gif|webp)$/.test(x));
        if (type) {
          const path = `${this.dir}/pasted/${Date.now()}.${type === "image/jpeg" ? "jpg" : type.slice(6)}`;
          const r = await exec("sh", ["-c", 'mkdir -p -- "$(dirname -- "$2")" && wl-paste --type "$1" > "$2"', "sh", type, path]);
          if (r.code === 0) paths = [path];
        }
      }
      if (paths.length) this.dropFiles(paths, cx);
      else notify({ title: "Nothing to paste", body: "The clipboard holds no text, files or image.", level: "info" });
    } catch (e) {
      notify({ title: "Couldn't paste", body: String(e?.message ?? e), level: "error" });
    }
  }

  // Esc: cancels a dictation first, else closes the "/" menu.
  slashClose(cx) {
    if (this.dictation) { this.cancelDictation(cx); return; }
    this.picker = null; this.slashClosed = this.slashText; cx.notify();
  }

  // Hold-Space dictation (see dictationOn). A plain Space press is noted (the composer as it was);
  // the first auto-repeat starts recording, and repeats then type nothing.
  composerKeyDown(e, cx) {
    if (!isDictationKey(e) || !dictationOn(window()?.platform) || !this.voice?.ready) return;
    if (this.dictation) {
      if (this.dictation.phase !== "transcribing" && !this.dictation.byClick) cx.stop_propagation();
      return; // while transcribing (or the mic listens), Space types as usual and starts nothing
    }
    if (!e.is_held) {
      this.spaceSnap = { value: this.input.value(), range: { ...this.input.selected_range() } };
      return;
    }
    if (!this.spaceSnap) return;
    cx.stop_propagation();
    const d = { id: (this.dictationSeq = (this.dictationSeq ?? 0) + 1), phase: "starting", snap: this.spaceSnap };
    this.dictation = d;
    this.spaceSnap = null;
    cx.notify();
    cx.spawn(async (cx) => this.startDictation(d, cx));
  }

  composerKeyUp(e, cx) {
    if (e?.key !== "space") return;
    this.spaceSnap = null;
    const d = this.dictation;
    if (!d || d.phase === "transcribing" || d.byClick) return;
    // The composer as before the hold (the tap's space, and any repeat that got through, gone),
    // at once: the person can type on while the words are worked out.
    this.restoreSnap(d.snap);
    this.releaseDictation(d, cx);
  }

  // Recording ends (Space released, or the mic clicked again): transcribe, then insert.
  releaseDictation(d, cx) {
    d.afterRelease = this.input.value();
    if (d.phase === "starting") { d.released = true; cx.notify(); return; } // startDictation stops it
    d.phase = "transcribing";
    cx.notify();
    cx.spawn(async (cx) => this.finishDictation(d, cx));
  }

  // The mic button: click to listen, click again to transcribe. Nothing typed meanwhile is undone:
  // the words go where the cursor is when it's clicked again.
  micClick(cx) {
    const d = this.dictation;
    if (d) {
      if (d.phase === "transcribing" || !d.byClick) return;
      d.snap = { value: this.input.value(), range: { ...this.input.selected_range() } };
      this.releaseDictation(d, cx);
      return;
    }
    if (!this.voice?.ready) return;
    const now = { value: this.input.value(), range: { ...this.input.selected_range() } };
    const nd = { id: (this.dictationSeq = (this.dictationSeq ?? 0) + 1), phase: "starting", snap: now, byClick: true };
    this.dictation = nd;
    this.input.focus?.();
    cx.notify();
    cx.spawn(async (cx) => this.startDictation(nd, cx));
  }

  // The bridge's --dictate, for this chat. Rejects nothing: failures come back as {code, stderr}.
  dictateRun(action, id) {
    return exec("python3", [bridgePath(), "--dictate", action, this.dir, String(id)], { timeout: 90000 })
      .catch((err) => ({ code: 1, stdout: "", stderr: String(err?.message ?? err) }));
  }

  async startDictation(d, cx) {
    const r = await this.dictateRun("start", d.id);
    if (this.dictation !== d) { if (r.code === 0) await this.dictateRun("cancel", d.id); return; } // cancelled meanwhile
    if (r.code !== 0) {
      this.dictation = null;
      if (!d.released && !d.byClick) this.restoreSnap(d.snap);
      notify({ title: "Couldn't start dictation", body: String(r.stderr ?? "").trim().replace(/^Dictation: /, "") || "bridge.py --dictate failed", level: "error" });
      cx.notify();
      return;
    }
    if (d.released) { d.phase = "transcribing"; cx.notify(); await this.finishDictation(d, cx); return; }
    d.phase = "listening";
    cx.notify();
    // "Listening…" once the microphone delivers (ffmpeg takes a moment to open it).
    const pcm = `${this.dir}/dictation-${d.id}.pcm`;
    for (let i = 0; i < 30 && this.dictation === d && d.phase === "listening"; i++) {
      const size = Number((await exec("wc", ["-c", pcm]).catch(() => null))?.stdout?.trim().split(/\s+/)[0] ?? 0);
      if (size > 0) { d.live = true; cx.notify(); return; }
      await sleep(cx, 100);
    }
  }

  async finishDictation(d, cx) {
    const r = await this.dictateRun("stop", d.id);
    if (this.dictation !== d) return; // cancelled, or the chat closed
    this.dictation = null;
    if (r.code !== 0) {
      notify({ title: "Dictation failed", body: String(r.stderr ?? "").trim().replace(/^Dictation: /, "") || "bridge.py --dictate failed", level: "error" });
      cx.notify();
      return;
    }
    const now = { value: this.input.value(), range: { ...this.input.selected_range() } };
    const out = insertDictation(d.snap, d.afterRelease, now, r.stdout);
    if (out) {
      this.input.set_value(out.value);
      this.input.set_selected_range({ start: out.cursor, end: out.cursor });
      this.slashText = out.value; // set_value fires no "change"
    }
    cx.notify();
  }

  cancelDictation(cx) {
    const d = this.dictation;
    if (!d) return;
    this.dictation = null;
    if (d.phase !== "transcribing" && !d.released && !d.byClick) this.restoreSnap(d.snap);
    cx.notify();
    // A start still running cancels itself when it returns (startDictation).
    if (d.phase !== "starting") cx.spawn(async () => this.dictateRun("cancel", d.id));
  }

  // The composer loses the keyboard: a hold-Space recording ends as if Space were released (its
  // key-up would go elsewhere, leaving the microphone on), so its words still land here, unsent.
  // Cancelling threw the recording away when something else took the keyboard (2026-12-03); only
  // Esc and closing the chat do that now. A transcription in progress finishes. The mic button's
  // recording goes on: it ends with the mic, Esc, closing the chat, or its 5-minute limit.
  dictationBlur(cx) {
    this.spaceSnap = null;
    const d = this.dictation;
    if (!d || d.phase === "transcribing" || d.byClick) return;
    this.restoreSnap(d.snap);
    this.releaseDictation(d, cx);
  }

  // Whether a new card may take the keyboard: only from this chat itself (its composer, the chat,
  // or another card), and not while it dictates. Taking it from another chat stopped a dictation
  // there and lost its words (2026-12-03).
  cardMayTakeKeyboard() {
    if (this.dictation) return false;
    if (this.composerFocused) return true;
    try { return Boolean(this.focus?.is_focused?.() || this.cardFocus?.is_focused?.()); } catch { return false; } // not drawn yet
  }

  restoreSnap(snap) {
    this.input.set_value(snap.value);
    this.input.set_selected_range({ ...snap.range });
    this.slashText = snap.value; // set_value fires no "change"
  }

  // The chat closes: no recording outlives it.
  async close(cx) {
    const d = this.dictation;
    this.dictation = null;
    if (d) await this.dictateRun("cancel", d.id);
  }

  // The composer's mic, beside Send while dictation works: click to listen, click again to finish.
  micButton(t) {
    const d = this.dictation;
    const busy = d && (d.phase === "transcribing" || d.released);
    const on = d && !busy && d.byClick;
    return div().id("chat-mic").size(28).flex_none().flex().items_center().justify_center().rounded_full().cursor_pointer()
      .text_color(on ? t.blocked : t.muted).when(Boolean(on), (el) => el.bg(tint(t.blocked, 0.14)))
      .hover((s) => s.bg(tint(t.foreground, 0.08)).text_color(on ? t.blocked : t.foreground))
      .tooltip(on ? "Finish dictating" : "Dictate (or hold Space)")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => this.micClick(cx))
      .child(busy ? svg(`${ICONS}/spinner.svg`).size(14).text_color(t.working).spin(900) : svg(`${OWN_ICONS}/mic.svg`).size(15));
  }

  // ---- /voice: dictation's models ----------------------------------------------------------------

  // The bridge's view of the models (bridge.py --voice status): whether dictation works (the mic
  // button and hold-Space need it), which model is used, what's downloaded.
  async loadVoice(cx) {
    const r = await exec("python3", [bridgePath(), "--voice", "status"], { timeout: 20000 }).catch(() => null);
    try { this.voice = r?.code === 0 ? JSON.parse(r.stdout) : this.voice ?? { ready: false, models: [] }; } catch { /* keep the last */ }
    if (this.voice?.download && !this.voiceDownload) cx.spawn(async (cx) => this.watchDownload(cx)); // one started elsewhere
    this.refreshVoicePicker();
    cx.notify?.();
  }

  refreshVoicePicker() {
    if (this.picker?.kind === "voice") this.picker = { kind: "voice", items: voiceItems(this.voice, this.voiceDownload) };
  }

  async openVoice(cx) {
    await this.loadVoice(cx);
    this.picker = { kind: "voice", items: voiceItems(this.voice, this.voiceDownload) };
    this.slashSel = Math.max(0, this.picker.items.findIndex((x) => x.active));
    this.slashTop = 0;
    this.input.focus?.();
    cx.notify();
  }

  // A row chosen in /voice: use it if downloaded, else download it (then it's used).
  async voicePick(item, cx) {
    if (item.busy) return;
    if (item.installed && item.needs) {
      notify({ title: `${item.name} can't run yet`, body: `It ${item.needs}.`, level: "info" });
      return;
    }
    if (item.installed) {
      const r = await exec("python3", [bridgePath(), "--voice", "use", item.voice], { timeout: 20000 }).catch((e) => ({ code: 1, stderr: String(e) }));
      if (r.code !== 0) notify({ title: "Couldn't switch the voice model", body: String(r.stderr ?? "").replace(/^Voice: /, "").trim(), level: "error" });
      await this.loadVoice(cx);
      return;
    }
    if (this.voiceDownload) { notify({ title: "A download is running", body: "Wait for it to finish.", level: "info" }); return; }
    const r = await exec("python3", [bridgePath(), "--voice", "download", item.voice], { timeout: 20000 }).catch((e) => ({ code: 1, stderr: String(e) }));
    if (r.code !== 0) {
      notify({ title: `Couldn't download ${item.name}`, body: String(r.stderr ?? "").replace(/^Voice: /, "").trim(), level: "error" });
      return;
    }
    await this.watchDownload(cx);
  }

  // Follows a download (the bridge's download.json) until it ends; /voice shows its progress.
  async watchDownload(cx) {
    const path = `${home()}/.local/share/herdr-chat/voice/download.json`;
    this.voiceDownload = { phase: "starting" };
    for (;;) {
      let d = null;
      try { d = JSON.parse((await readTextFile(path)) ?? "null"); } catch { d = null; }
      if (d && (d.phase === "done" || d.phase === "error")) {
        this.voiceDownload = null;
        const name = this.voice?.models?.find((m) => m.id === d.id)?.name ?? d.id;
        if (d.phase === "done") notify({ title: `${name} is ready`, body: "Hold Space in the composer, or click the mic, to dictate.", level: "info" });
        else notify({ title: `Couldn't download ${name}`, body: String(d.error ?? "unknown error"), level: "error" });
        await this.loadVoice(cx);
        return;
      }
      if (d) { this.voiceDownload = d; this.refreshVoicePicker(); cx.notify(); }
      await sleep(cx, 500);
    }
  }

  // mode: while Claude works, "steer" (Enter: into this turn, at its next step) or "queue"
  // (Alt+Enter: a turn of its own after this one). Idle, a message is sent as it is.
  // Enter in the field: sends. On Shift+Enter the field puts in its own line break and still
  // reports "submit" (with shift): that one is left alone (sending it sent the message, adding a
  // line break doubled it; macOS, 2026-11-30). Option+Enter comes through its key binding.
  onSubmit(e, cx) {
    if (!e?.shift) this.submit(cx);
  }

  // Option+Enter on macOS: a line break at the cursor, nothing sent.
  newline(cx) {
    this.input.replace("\n");
    cx.notify();
  }

  submit(cx, mode = "steer") {
    // Enter with the "/" menu open sends the chosen command, as Claude Code's terminal app does.
    const file = this.fileList()?.[this.fileSel ?? 0];
    if (file) { this.pickFile(file, cx); return; } // Enter in the @ picker picks, it doesn't send
    this.recall = null;
    const chosen = this.slashList()?.[this.slashSel];
    if (chosen?.session) { this.openSession(chosen, cx); return; }
    if (chosen?.voice) { cx.spawn(async (cx) => this.voicePick(chosen, cx)); return; }
    const text = chosen ? `/${chosen.name}` : composedText(this.input).trim();
    if (!text) return;
    this.clearSince(); // anything sent, even a command, ends "since you left"
    const own = chatCommand(text, this.meta?.backend);
    if (own) {
      this.input.set_value("");
      this.slashText = "";
      if (own === "remote") this.setRemote(true, cx);
      else if (own === "voice") cx.spawn(async (cx) => this.openVoice(cx));
      else cx.spawn(async (cx) => (own === "fork" ? this.forkChat(cx) : this.openResume(cx)));
      cx.notify();
      return;
    }
    if (!chosen && text.startsWith("!")) { this.runShell(text.slice(1).trim(), cx); return; }
    this.input.set_value("");
    // set_value doesn't fire "change": without this the "/" menu stayed open over the emptied
    // composer after a command was sent (/clear, 2026-12-03).
    this.slashText = ""; this.picker = null;
    this.sendText(text, cx, mode);
  }

  // Hands a message to Claude Code: shown at once as pending, back into the composer if the bridge
  // can't take it.
  /** @param {string} text @param {any} cx @param {string} [mode] */
  sendText(text, cx, mode = "steer") {
    this.stick = this.follow = true;
    // Shown at once, as Claude's apps do, until Claude Code echoes it back (then it's in the records).
    const busy = this.model().working;
    const p = { text, at: Date.now(), ...(busy ? { uuid: uuid(), priority: mode === "queue" ? "later" : "next" } : {}) };
    (this.pending ??= []).push(p);
    // If the message can't be handed to the bridge, it goes back into the composer (before anything
    // typed since) instead of being lost.
    const msg = { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null,
      ...(p.uuid ? { uuid: p.uuid, priority: p.priority } : {}) };
    handedOver(this.send(msg), cx).catch((e) => {
      const at = (this.pending ?? []).indexOf(p);
      if (at >= 0) this.pending.splice(at, 1);
      const now = this.input.value();
      this.input.set_value(now.trim() ? `${text}\n${now}` : text);
      notify({ title: "Message not sent", body: String(e?.message ?? e), level: "error" });
      try { cx.notify(); } catch { /* the chat redraws on its next change */ }
    });
    cx.notify();
  }

  // The Clear button: /clear, as if typed, on a second click within 3 s (the first only asks), so a
  // stray click can't wipe Claude's context. What's in the composer stays.
  /** @param {any} cx */
  clearChat(cx) {
    if (this.model().working) return;
    if (!this.clearArmed) {
      const armed = this.clearArmed = {};
      cx.spawn(async (/** @type {any} */ cx) => {
        await sleep(cx, 3000);
        if (this.clearArmed === armed) { this.clearArmed = null; try { cx.notify(); } catch { /* redrawn later */ } }
      });
      cx.notify();
      return;
    }
    this.clearArmed = null;
    this.clearSince();
    this.sendText("/clear", cx);
  }

  // A ! command: the bridge runs it in the chat's folder and shows it as a row; Claude reads it and
  // its output with the next message, as in Claude Code's terminal app. Not sent as a message.
  runShell(command, cx) {
    if (!command) return;
    if (!this.history().shellOk) {
      notify({ title: "! commands need a restart of this chat", body: "Its Claude Code started before they existed: switch to Terminal and back, or start a new chat.", level: "info" });
      return;
    }
    const typed = this.input.value();
    this.input.set_value("");
    this.slashText = "";
    this.stick = this.follow = true;
    handedOver(this.send({ type: "herdr_shell", id: uuid(), command }), cx).catch((e) => {
      this.input.set_value(typed); // back in the composer rather than lost
      notify({ title: "Command not run", body: String(e?.message ?? e), level: "error" });
      try { cx.notify(); } catch { /* the chat redraws on its next change */ }
    });
    cx?.notify?.();
  }

  setMode(id, cx) {
    this.menuOpen = false;
    this.pendingMode = id; // shown at once; Claude Code confirms with a status event
    setShared(settingKey("mode", this.backend), id);
    this.send({ type: "control_request", request_id: `mode-${Date.now()}`, request: { subtype: "set_permission_mode", mode: id } });
    cx?.notify();
  }

  // Model and effort: Claude Code changes them for this session (set_model, apply_flag_settings);
  // the choice shows at once and the bridge records Claude Code's answer. New chats start with
  // the last choice.
  setModel(m, cx) {
    this.modelMenuOpen = false;
    this.pendingModel = m.resolved;
    setShared(settingKey("model", this.backend), m.value);
    this.send({ type: "control_request", request_id: `model-${Date.now()}`, request: { subtype: "set_model", model: m.value } });
    cx?.notify?.();
  }

  setEffort(level, cx) {
    this.modelMenuOpen = false;
    this.pendingEffort = level;
    setShared(settingKey("effort", this.backend), level);
    this.send({ type: "control_request", request_id: `effort-${Date.now()}`, request: { subtype: "apply_flag_settings", settings: { effortLevel: level } } });
    cx?.notify?.();
  }

  cycleMode(cx) {
    const at = MODES.findIndex((m) => m.id === this.mode);
    this.setMode(MODES[(at + 1) % MODES.length].id, cx);
  }

  stop() { this.send({ type: "control_request", request_id: `stop-${Date.now()}`, request: { subtype: "interrupt" } }); }

  // Esc, as in Claude Code's terminal app: an open "/" menu or a dictation closes first; else, while
  // Claude works, it stops the turn as the Stop button does (what was typed stays); else Esc goes on
  // to Herdr.
  /** @param {{ notify(): void, propagate(): void }} cx */
  escape(cx) {
    if (this.dictation || this.slashList()) { this.slashClose(cx); return; }
    if (this.model().working) { this.stop(); cx.notify(); return; }
    cx.propagate();
  }

  // Allow (with the given permission changes, or for this chat the session rules) or decline (with
  // a message Claude reads word for word).
  answer(item, behavior, always, message, permissions) {
    const perms = permissions ?? (always ? chatRules(item.suggestions) : []);
    const response = behavior === "allow"
      ? { behavior: "allow", updatedInput: item.input ?? {}, ...(perms.length ? { updatedPermissions: perms } : {}) }
      : { behavior: "deny", message: message ?? "The user declined this." };
    this.send({ type: "control_response", response: { subtype: "success", request_id: item.request, response } });
  }

  // What was typed in the waiting card's reason field (then cleared).
  takeReason() {
    const text = String(this.reasonInput?.value?.() ?? "").trim();
    if (text) this.reasonInput.set_value("");
    return text;
  }

  decline(it) { this.answer(it, "deny", false, this.takeReason() || undefined); }

  // A plan: approved into a mode for the session, or sent back with the typed feedback. Approve
  // alone goes to Auto, so Claude carries the plan out without asking at each step; Antigravity
  // refused Auto (2026-12-02), so its plans go to Ask first. The mode button shows the new mode at
  // once (as setMode does); Claude Code's status event then confirms it. The mode new chats start
  // in stays the one last picked from the menu.
  approvePlan(it, mode = planApproveMode(this.backend)) {
    this.takeReason();
    this.pendingMode = mode;
    this.answer(it, "allow", false, undefined, [{ type: "setMode", mode, destination: "session" }]);
  }

  keepPlanning(it) {
    const feedback = this.takeReason();
    this.answer(it, "deny", false, feedback ? `${KEEP_PLANNING} Their feedback: ${feedback}` : KEEP_PLANNING);
  }

  // ---- key bindings ------------------------------------------------------------------------------

  // Whether this chat binds the keys for keys.json's `text`: the first to see a new text does.
  claimKeys(text) {
    if (globalThis.__herdrChatKeysText5 === text) return false;
    globalThis.__herdrChatKeysText5 = text;
    return true;
  }

  bindKeys(cx) {
    try {
      cx.bind_keys(keyBindings(window()?.platform));
      return true;
    } catch (e) {
      notify({ title: "Chat keys not bound", body: String(e?.message ?? e), level: "error" });
      return false;
    }
  }

  // ---- waiting cards: questions and keys --------------------------------------------------------

  questionState(it) {
    this.questions ??= new Map();
    let st = this.questions.get(it.request);
    if (!st) {
      st = { step: 0, picks: (it.input?.questions ?? []).map(() => ({ chosen: [], other: "" })) };
      this.questions.set(it.request, st);
    }
    return st;
  }

  // Picks option n (0-based) of the shown question: the one answer, or one more of several.
  questionPick(it, n, cx) {
    const st = this.questionState(it);
    const q = it.input?.questions?.[st.step];
    const label = q?.options?.[n]?.label;
    if (!label) return;
    const p = st.picks[st.step];
    if (q.multiSelect) p.chosen = p.chosen.includes(label) ? p.chosen.filter((l) => l !== label) : [...p.chosen, label];
    else { p.chosen = [label]; p.other = ""; this.otherInput?.set_value?.(""); }
    cx?.notify?.();
  }

  questionGo(it, step, cx) {
    const st = this.questionState(it);
    st.step = Math.max(0, Math.min(step, (it.input?.questions?.length ?? 1) - 1));
    this.otherInput?.set_value?.(st.picks[st.step]?.other ?? "");
    cx?.notify?.();
  }

  // Enter: on to the next question once this one is answered; on the last, send. (An earlier
  // question can't be unanswered here: none is left without an answer, and Back keeps them.)
  questionEnter(it, cx) {
    const questions = it.input?.questions ?? [];
    const st = this.questionState(it);
    const answers = questionAnswers(questions, st.picks);
    if (!answers[questions[st.step]?.question]) return;
    if (st.step < questions.length - 1) return this.questionGo(it, st.step + 1, cx);
    this.questionSend(it, answers, cx);
  }

  questionSend(it, answers, cx) {
    this.send({ type: "control_response", response: { subtype: "success", request_id: it.request,
      response: { behavior: "allow", updatedInput: { ...(it.input ?? {}), answers } } } });
    this.otherInput?.set_value?.("");
    cx?.notify?.();
  }

  // Keys on the waiting card: digits pick (questions) or answer (1 allow, 2 allow for this chat,
  // last number decline; plan: 1 approve into Auto, 2 approve accepting edits, 3 keep planning),
  // Enter moves on or sends.
  cardKey(it, e, cx) {
    const key = String(e?.key ?? "");
    const n = /^[1-9]$/.test(key) ? Number(key) : 0;
    if (it.tool === "AskUserQuestion") {
      if (n) this.questionPick(it, n - 1, cx);
      else if (key === "enter") this.questionEnter(it, cx);
      return;
    }
    if (it.tool === "ExitPlanMode") {
      if (n === 1) this.approvePlan(it);
      if (n === 2) this.approvePlan(it, "acceptEdits");
      if (n === 3) this.keepPlanning(it);
      return;
    }
    const always = !it.suppress && chatRules(it.suggestions).length > 0;
    if (n === 1) this.answer(it, "allow", false);
    else if (n === 2 && always) this.answer(it, "allow", true);
    else if (n === (always ? 3 : 2)) this.decline(it);
  }

  // ---- Remote Control (/remote-control, /rc) ------------------------------------------------

  // Turns Remote Control on or off: Claude Code's remote_control request (the bridge records the
  // answer). Named after the chat's tab, as Claude's apps list it.
  setRemote(on, cx) {
    if (!this.model().running) {
      notify({ title: "The chat isn't running", body: "Resume it first, then turn Remote Control on.", level: "info" });
      return;
    }
    const tab = spaces().flatMap((sp) => sp.tabs ?? []).find((tb) => tb.id === this.meta?.tab);
    const name = String(tab?.name || this.meta?.autoName || "Chat").slice(0, 60);
    this.remotePending = { on, from: this.recs.length, at: Date.now() };
    this.stick = this.follow = true;
    Promise.resolve(this.send({ type: "control_request", request_id: `herdr-chat-remote-${Date.now()}`,
      request: { subtype: "remote_control", enabled: on, ...(on ? { name } : {}) } })).catch((e) => {
      this.remotePending = null;
      notify({ title: "Couldn't reach Claude Code", body: String(e?.message ?? e), level: "error" });
    });
    cx.notify();
  }

  // Whether a request is out without Claude Code's answer yet (given up on after 30 s).
  remoteWaiting() {
    const p = this.remotePending;
    if (!p) return false;
    if (Date.now() - p.at > 30000 || this.recs.slice(p.from).some((r) => r.k === "remote")) { this.remotePending = null; return false; }
    return true;
  }

  // A link Claude Code gave for Remote Control: opened only when it is claude.ai's.
  openRemote(url) {
    if (!/^https:\/\/claude\.ai\//.test(String(url ?? ""))) return;
    exec(window()?.platform === "macos" ? "open" : "xdg-open", [url]).catch(() => {});
  }

  remoteCard(it, id, t) {
    const c = it.card;
    const latest = this.model().remote === c; // only the latest card has buttons
    const why = { off: "turned off", restart: "ended when Claude Code restarted", failed: "lost its connection", refused: "Claude Code refused it" }[c.ended];
    return v_flex().id(id).p(14).gap(10).rounded(12).bg(t.raised).border_1().border_color(c.on ? tint(t.accent, 0.5) : t.border)
      .child(h_flex().gap(8).items_center()
        .child(svg(`${OWN_ICONS}/smartphone.svg`).size(16).text_color(c.on ? t.accent : t.dim))
        .child(div().font_bold().child(c.on ? "Remote Control is on" : `Remote Control is off${why ? `: ${why}` : ""}`)))
      .when(c.on, (el) => el.child(div().text_size(13.5).text_color(t.muted)
        .child(c.connected ? "Continue this chat on your phone (Claude app, Code) or in a browser:" : "Connecting…")))
      .when(Boolean(c.error), (el) => el.child(div().text_size(13.5).text_color(t.muted).child(c.error)))
      .when(c.on && Boolean(c.url), (el) => el.child(h_flex().gap(6).items_center()
        .child(div().flex_1().min_w(0).child(TextView.markdown(`${id}-url`, `[${c.url}](${c.url})`).selectable(true)))
        .child(this.copyButton(t, `${id}-copy`, "Copy the link", c.url))))
      .when(latest, (el) => el.child(h_flex().gap(8)
        .when(c.on && Boolean(c.url), (e) => e.child(this.button(t, `${id}-open`, "Open", false, () => this.openRemote(c.url))))
        .child(c.on
          ? this.button(t, `${id}-off`, "Turn off", false, (_e, cx) => this.setRemote(false, cx))
          : this.button(t, `${id}-on`, "Turn on again", true, (_e, cx) => this.setRemote(true, cx)))));
  }

  // ---- /fork and /resume ---------------------------------------------------------------------

  // /resume: this folder's earlier conversations (the bridge lists them) in the "/" menu's place.
  async openResume(cx) {
    try {
      const r = await exec("python3", [bridgePath(), "--sessions", this.cwd, this.meta?.session ?? ""], { timeout: 15000 });
      if (r.code !== 0) throw new Error(r.stderr || "Couldn't list the conversations");
      const items = resumeItems(JSON.parse(r.stdout || "[]"));
      if (!items.length) { notify({ title: "No earlier conversations", body: "Claude Code has none for this folder.", level: "info" }); return; }
      this.picker = { kind: "resume", items };
      this.slashSel = 0; this.slashTop = 0;
      this.input.focus();
    } catch (e) {
      notify({ title: "Couldn't list the conversations", body: String(e?.message ?? e), level: "error" });
    }
    cx.notify();
  }

  // A conversation chosen in /resume: a new chat tab on it, its history shown.
  openSession(item, cx) {
    this.picker = null;
    cx.notify();
    cx.spawn(async (cx) => this.newChatTab(cx, { session: item.session, resume: true, importing: true, name: item.name.slice(0, 40) }));
  }

  // /fork: a new chat tab continuing a copy of this conversation (Claude Code copies it under the
  // new chat's id with its first message; this chat goes on as it was).
  async forkChat(cx) {
    const m = this.meta;
    if (!m?.session) return;
    // A fork not yet written has nothing of its own: it copies what it copies.
    const source = (await transcriptExists(m.session, m.cwd)) ? m.session : m.forkFrom;
    if (!source || !(await transcriptExists(source, m.cwd))) {
      notify({ title: "Nothing to fork yet", body: "Send a message first.", level: "info" });
      return;
    }
    await this.newChatTab(cx, { session: uuid(), forkFrom: source, resume: false, importing: true, name: "Fork" });
  }

  // A chat tab in this chat's space and folder, with this chat's mode, model and effort.
  async newChatTab(cx, { session, resume, importing, forkFrom, name }) {
    try {
      const m = this.meta ?? {};
      const space = spaces().find((s) => s.id === m.space) ?? spaces().find((s) => s.active);
      if (!space) throw new Error("No space for the new chat");
      const cwd = m.cwd ?? this.cwd;
      await exec("mkdir", ["-p", `${stateDir(session)}/inbox`]);
      const before = new Set((space.tabs ?? []).map((t) => t.id));
      run("tab.new", { name, mod: "herdr-chat", props: { session, cwd }, space: space.id, focus: true });
      let tab = null;
      await until(cx, () => (tab = (spaces().find((s) => s.id === space.id)?.tabs ?? []).find((t) => !before.has(t.id))?.id ?? null), 4000);
      if (!tab) throw new Error("The chat tab didn't appear");
      const bridge = await startBridge(cx, { session, cwd, space: space.id, tab, resume, importing, forkFrom,
        mode: this.mode, model: this.currentModel, effort: this.currentEffort });
      await saveMeta({ session, cwd, space: space.id, tab, bridge, mode: "chat", ...(forkFrom ? { forkFrom } : {}) });
    } catch (e) {
      notify({ title: forkFrom ? "Couldn't fork the chat" : "Couldn't open the conversation", body: String(e?.message ?? e), level: "error" });
    }
  }

  async resume(cx) {
    const m = this.meta;
    // One start at a time, and none while the chat's bridge runs: a double click started two
    // bridges on one session (2026-12-21).
    if (!m || this.resuming) return;
    this.resuming = true;
    try {
      if (await bridgeAlive(m.bridge)) return;
      // The chat goes on with the model and effort it had.
      m.bridge = await startBridge(cx, { ...m, resume: true, mode: this.mode, model: this.currentModel, effort: this.currentEffort });
      await saveMeta(m);
    } catch (e) {
      notify({ title: "Couldn't resume the chat", body: String(e?.message ?? e), level: "error" });
    } finally {
      this.resuming = false;
    }
  }

  // ---- drawing ------------------------------------------------------------------------------

  render() {
    const t = theme();
    if (!this.session) return div();
    // Another panel sent a block reference (setShared re-renders every mod): the loop in init takes it.
    const req = shared(INSERT);
    if (req?.at && req.at !== this.insertSeen) { this.insertSeen = req.at; this.wakeInsert?.(); }
    // Nothing until the history is read: an empty "What can I help with?" would flash first.
    if (!this.loaded) return div().size_full().bg(t.background);
    const { items, working, running, ended } = this.model();
    const live = (this.live?.blocks ?? []).filter((b) => (b.text ?? "").trim() || b.type === "tool_use");
    if (this.follow) { this.follow = false; this.toEnd(); }
    // After a wheel turn: still at the end? (Read here, once the scroll has moved.)
    if (this.wheeled) { this.wheeled = false; this.stick = this.atEnd(); }
    const column = (el) => h_flex().w_full().justify_center().child(el.w_full().min_w(0).max_w(MAX_WIDTH));
    this.waitingItem = [...items].reverse().find((x) => x.kind === "permission" && !x.answer) ?? null;
    this.waiting = this.waitingItem?.request ?? null;
    if (!this.waiting) this.asking = null;
    const folded = markTurnEnds(foldRows(items, working), working);
    const from = Math.max(0, folded.length - this.shown);
    const rows = folded.slice(from).map((it, i) => this.item(it, from + i, t));
    // Since you left: the marker before the first row with something new (when it's drawn).
    const mark = this.since ? sinceRow(items, this.since.from, working) : -1;
    if (mark >= from) rows.splice(mark - from, 0, this.sinceMarker(t));
    if (from > 0) rows.unshift(h_flex().id("chat-earlier").justify_center()
      .child(this.button(t, "chat-earlier-button", `Show earlier messages (${from})`, false, (_e, cx) => {
        this.shown += WINDOW; this.stick = false; cx.notify();
      })));
    for (const [i, b] of live.entries()) rows.push(this.item(
      b.type === "tool_use" ? { kind: "tool", id: b.id ?? `live-${i}`, name: b.name, input: {}, live: true }
        : { kind: b.type === "thinking" ? "thinking" : "text", text: b.text, id: `live-${i}`, live: true }, items.length + i, t));
    if (this.remoteWaiting()) rows.push(div().id("chat-remote-wait").py(6).text_color(t.dim).child(
      h_flex().gap(8).items_center().child(svg(`${ICONS}/spinner.svg`).size(14).text_color(t.working).spin(900))
        .child(this.remotePending.on ? "Starting Remote Control…" : "Turning Remote Control off…")));
    if (thinkingShown(working, live.length, this.waitingItem)) rows.push(div().id("chat-wait").py(6).text_color(t.dim).child(
      h_flex().gap(8).items_center().child(svg(`${ICONS}/spinner.svg`).size(14).text_color(t.working).spin(900)).child("Thinking…")));
    const empty = !items.length && !live.length;
    return v_flex().id("chat").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(15)
      // A click outside the composer gives the chat the keyboard (the composer stops its own presses,
      // so its text field keeps the keyboard when clicked); Shift+Tab then reaches "HerdrChat".
      .track_focus(this.focus).key_context("HerdrChat")
      .on_mouse_down("left", () => { this.pressedAt = Date.now(); this.focus.focus(); })
      .on_mouse_up("left", (_e, cx) => this.takePanelDrop(cx))
      .on_action("herdr-chat-cycle-mode", (_e, cx) => this.cycleMode(cx))
      .on_action("herdr-chat-escape", (_e, cx) => this.escape(cx))
      .on_drop((e, cx) => this.dropFiles(e.paths, cx))
      .child(div().relative().flex_1().min_h(0)
        .child(div().id("chat-scroll").size_full().overflow_y_scroll().track_scroll(this.scroll)
          .on_scroll_wheel((_e, cx) => { this.wheeled = true; cx.notify(); })
          .child(empty
            ? v_flex().size_full().min_h(300).items_center().justify_center().gap(8)
                .child(div().text_size(22).font_bold().child("What can I help with?"))
                .child(div().text_color(t.dim).child(this.cwd ?? ""))
            // Long histories lay out over a few frames (Markdown measures itself): while following,
            // every new size asks for the end again.
            : column(v_flex().id("chat-rows").px(24).pt(24).pb(32).gap(14).children(rows)
                .on_size_change((_size, cx) => { if (this.stick) { this.toEnd(); cx.notify(); } })))
          .when(!empty, (el) => el.child(div().id("chat-end").h(1))))
        .when(Boolean(this.since) && !this.since?.jumped, (el) => el.child(this.sincePill(t, items)))
        .when(!empty && !this.stick, (el) => el.child(h_flex().absolute().left(0).right(0).bottom(12).justify_center()
          .child(div().id("chat-to-end").size(34).flex().items_center().justify_center().rounded_full().cursor_pointer()
            .bg(t.raised).border_1().border_color(t.border).shadow_lg().text_color(t.foreground)
            .hover((s) => s.bg(t.popover)).tooltip("Jump to the latest message")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { this.stick = true; this.toEnd(); cx.notify(); })
            .child(svg(`${ICONS}/chevron-down.svg`).size(16))))))
      .when(Boolean(ended) && !running && Date.now() - (this.openedAt ?? 0) > 4000, (el) => el.child(column(h_flex().mx(24).mb(8).px(14).py(10).gap(10).items_center().rounded(10)
        .bg(t.raised).border_1().border_color(t.border)
        .child(div().flex_1().text_color(t.muted).child(`${agentNames(this.backend).agent} isn't running for this chat.`))
        .child(this.button(t, "chat-resume", "Resume", false, (_e, cx) => this.resume(cx))))))
      .child(column(this.composer(t, working)));
  }

  // The end marker is the scroll area's second child (the conversation is the first).
  toEnd() { this.scroll.scroll_to_item(1); }

  atEnd() {
    const o = this.scroll.offset(), v = this.scroll.viewport_size(), c = this.scroll.content_size();
    return o.y + v.height >= c.height - 24; // within a line of the end counts as there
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
    const slash = this.slashList();
    const files = slash ? null : this.fileList();
    const choices = menuModels(this.models, this.currentModel);
    const efforts = (this.models ?? []).find((m) => m.resolved === this.currentModel && m.value !== "default")?.efforts ?? [];
    // Wide enough for every effort level in one row (five at 13px: about 330px).
    const modelMenu = v_flex().w(380).p(6).rounded(12).bg(t.popover).border_1().border_color(t.border).shadow_lg().text_size(14)
      .child(div().px(10).pt(4).pb(4).text_size(12).text_color(t.dim).child("Model"))
      // A bridge started by an older version of this mod never asked for the model list.
      .when(!choices.length, (el) => el.child(div().px(10).pb(8).text_size(13).text_color(t.muted)
        .child("This chat started before models could be switched here. Switch to Terminal and back, or start a new chat.")))
      .children(choices.map((m) => {
        const on = m.value !== "default" && m.resolved === this.currentModel;
        return h_flex().id(`chat-model-${m.value}`).px(10).py(7).gap(10).rounded(8).items_center().cursor_pointer()
          .hover((s) => s.bg(tint(t.foreground, 0.08))).on_click((_e, cx) => this.setModel(m, cx))
          .child(v_flex().flex_1().min_w(0).child(div().font_bold().child(m.label))
            .when(Boolean(m.description), (el) => el.child(div().text_size(12.5).text_color(t.dim).truncate().child(m.description))))
          .child(on ? svg(`${ICONS}/check.svg`).size(14).text_color(t.accent) : div().w(14));
      }))
      .when(efforts.length > 0, (el) => el
        .child(div().px(10).pt(10).pb(4).text_size(12).text_color(t.dim).child("Effort"))
        .child(h_flex().px(6).pb(4).gap(4).children(efforts.map((level) => {
          const on = level === this.currentEffort;
          return div().id(`chat-effort-${level}`).flex_none().whitespace_nowrap().px(10).py(5).rounded(8).cursor_pointer().text_size(13)
            .bg(on ? tint(t.accent, 0.16) : tint(t.foreground, 0.05)).text_color(on ? t.accent : t.foreground)
            .hover((s) => s.bg(tint(t.foreground, 0.1))).on_click((_e, cx) => this.setEffort(level, cx))
            .child(EFFORT_LABELS[level] ?? level);
        }))));
    const usage = usageLine(this.usage, Date.now());
    const clearLabel = this.clearArmed ? "Clear chat?" : "Clear";
    const modelName = modelLabel(this.models, this.currentModel, this.currentEffort);
    const micShown = Boolean(this.voice?.ready) && dictationOn(window()?.platform);
    const fit = toolbarFit(this.fieldWidth ?? 0, { mode: current.label, model: this.currentModel ? modelName : "",
      terminal: Boolean(agentNames(this.backend).terminal), clear: backendOf(this.backend) === "claude" ? clearLabel : "",
      remote: Boolean(this.model().remote?.on), usage: usage?.text ?? "", mic: micShown });
    const modelButton = Popover.new("chat-model-menu").anchor("bottom_left")
      .open(Boolean(this.modelMenuOpen)).on_open_change((open, cx) => { this.modelMenuOpen = open; cx.notify(); })
      .trigger(div().id("chat-model").flex_none().h(28).px(10).gap(6).flex().items_center().rounded(8).cursor_pointer()
        .text_size(12.5).text_color(t.muted).hover((s) => s.bg(tint(t.foreground, 0.08)))
        // As the mode button: the press stops here, this click alone opens and closes the menu.
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { this.modelMenuOpen = !this.modelMenuOpen; cx.notify(); })
        .child(div().whitespace_nowrap().when(fit.model !== null, (el) => el.max_w(fit.model).truncate()).child(modelName)).child(svg(`${ICONS}/chevron-down.svg`).size(12)))
      .content(modelMenu);
    // Shell mode (the text starts with "!"), as in Claude Code's terminal app: an accent edge and a line
    // saying where the command runs and what Claude gets.
    const shellMode = (this.slashText ?? "").startsWith("!");
    const card = v_flex().id("chat-composer").p(10).gap(6).rounded(18).bg(t.raised).border_1().border_color(composerBorder(t, { shell: shellMode, focused: this.composerFocused }))
      // "/" menu open: HerdrChatSlash; empty or an untouched recalled message: HerdrChatRecall (Up and
      // Down walk the sent messages); else HerdrChatComposer.
      .key_context(slash ? "HerdrChatSlash" : files ? "HerdrChatFiles" : this.recalling() ? "HerdrChatRecall" : "HerdrChatComposer")
      .on_action("herdr-chat-file-up", (_e, cx) => this.fileMove(-1, cx))
      .on_action("herdr-chat-file-down", (_e, cx) => this.fileMove(1, cx))
      .on_action("herdr-chat-file-pick", (_e, cx) => { const f = this.fileList()?.[this.fileSel ?? 0]; if (f) this.pickFile(f, cx); })
      .on_action("herdr-chat-file-close", (_e, cx) => { this.mentionClosed = this.slashText; cx.notify(); })
      .on_action("herdr-chat-recall-up", (_e, cx) => this.recallMove(-1, cx))
      .on_action("herdr-chat-recall-down", (_e, cx) => this.recallMove(1, cx))
      .on_action("herdr-chat-slash-up", (_e, cx) => this.slashMove(-1, cx))
      .on_action("herdr-chat-slash-down", (_e, cx) => this.slashMove(1, cx))
      .on_action("herdr-chat-slash-fill", (_e, cx) => { const c = this.slashList()?.[this.slashSel]; if (c) this.slashFill(c, cx); })
      .on_action("herdr-chat-slash-close", (_e, cx) => this.slashClose(cx))
      .on_action("herdr-chat-slash-enter", (_e, cx) => this.submit(cx))
      .on_action("herdr-chat-queue", (_e, cx) => this.submit(cx, "queue"))
      .on_action("herdr-chat-newline", (_e, cx) => this.newline(cx))
      .on_key_down((e, cx) => this.composerKeyDown(e, cx))
      .on_key_up((e, cx) => this.composerKeyUp(e, cx))
      .on_mouse_down("left", (_e, cx) => { this.pressedAt = Date.now(); cx.stop_propagation(); })
      .on_mouse_up("left", (_e, cx) => this.takePanelDrop(cx))
      // The field draws dropped files as chips (token renderer); with one it takes drops over
      // itself and the chat's handler never hears them. The arrangement tested by hand on
      // 2026-11-29: a drop handler on the field AND on its immediate wrapper (the wrapper's ran;
      // without the field's, drops stopped again). dropFiles ignores a repeat of the same drop.
      .when(Boolean(this.dictation), (el) => el.child(dictationLine(t, this.dictation)))
      .when(shellMode, (el) => el.child(div().px(4).text_size(12.5).text_color(t.accent)
        .child(`Shell command in ${(this.cwd ?? "").split("/").filter(Boolean).pop() ?? "the chat's folder"} · ${agentNames(this.backend).name} sees it with your next message`)))
      .child(div().id("chat-field").on_drop((e, cx) => this.dropFiles(e.paths, cx))
        // The field's width, for chips: what Herdr reports as left on a chip's line didn't keep a
        // long one inside the field (2026-11-30).
        .on_size_change((size, cx) => { if (Math.abs((this.fieldWidth ?? 0) - size.width) > 1) { this.fieldWidth = size.width; cx.notify(); } })
        .child(Textarea.new(this.input).w_full().text_size(15)
          .token((tk) => (String(tk.token.id).startsWith("logseq-") ? this.blockChip : this.fileChip)
            .call(this, t, tk.token.label ?? tk.token.text, tk.selected, tk.line_height, this.chipWidth(tk)))
          .on_drop((e, cx) => this.dropFiles(e.paths, cx))))
      .child(h_flex().items_center().gap(8)
        .child(modeButton)
        .when(Boolean(this.currentModel) && fit.model !== 0, (el) => el.child(modelButton))
        .when(agentNames(this.backend).terminal && fit.tools, (el) => el.child(div().id("chat-to-terminal").flex_none().h(28).px(10).gap(6).flex().items_center().rounded(8).cursor_pointer()
          .text_size(12.5).text_color(t.muted).hover((s) => s.bg(tint(t.foreground, 0.08)).text_color(t.foreground))
          .tooltip("Terminal: continue this conversation in Claude Code's terminal app")
          .when(!working && Boolean(this.meta?.tab), (el) => el.on_click(() => openOverlay(SWITCHER(this.meta.tab))))
          .when(working, (el) => el.opacity(0.4))
          .child(svg(`${ICONS}/terminal.svg`).size(14)).when(fit.labels, (el) => el.child("Terminal"))))
        // Clear: /clear in a click, beside Terminal and away from Send (Claude chats only: Antigravity
        // has no /clear). The first click asks, a second within 3 s clears.
        .when(backendOf(this.backend) === "claude" && fit.tools, (el) => el.child(div().id("chat-clear").flex_none().h(28).px(10).gap(6).flex().items_center().rounded(8).cursor_pointer()
          .text_size(12.5).text_color(t.muted)
          .hover((s) => s.bg(/** @type {any} */ (tint(t.foreground, 0.08))).text_color(t.foreground))
          .when(Boolean(this.clearArmed), (el) => el.text_color(t.accent).bg(/** @type {any} */ (tint(t.accent, 0.12))).hover((s) => s.text_color(t.accent)))
          .tooltip(this.clearArmed ? "Click again to clear" : "Clear: start fresh without Claude's context (the conversation stays in /resume)")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .when(!working, (el) => el.on_click((_e, cx) => this.clearChat(cx)))
          .when(working, (el) => el.opacity(0.4))
          .child(svg(`${OWN_ICONS}/eraser.svg`).size(14)).when(fit.labels || Boolean(this.clearArmed), (el) => el.child(clearLabel))))
        // Remote Control on: a phone and "Remote"; a click turns it off (Nils, 2026-12-02; the card
        // has the link).
        .when(Boolean(this.model().remote?.on) && fit.tools, (el) => el.child(h_flex().id("chat-remote").flex_none().h(28).px(8).gap(6).items_center()
          .rounded(8).cursor_pointer().text_size(12.5).text_color(t.accent)
          .hover((s) => s.bg(tint(t.foreground, 0.08)))
          .tooltip("Remote Control is on: click to turn it off")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => this.setRemote(false, cx))
          .child(svg(`${OWN_ICONS}/smartphone.svg`).size(14))
          .when(fit.labels, (el) => el.child("Remote"))))
        .when(Boolean(usage) && fit.usage, (el) => el.child(div().id("chat-usage").flex_none().px(6).text_size(12.5)
          .text_color(usage.warn ? t.blocked : t.dim).tooltip(usage.tip).child(usage.text)))
        .child(div().flex_1()) // keeps Send / Stop at the right (the keys are in the README)
        .when(micShown && fit.mic, (el) => el.child(this.micButton(t)))
        .child(working
          ? window()?.platform === "macos"
            // macOS: the send button's circle, with a white stop square.
            ? div().id("chat-stop").size(28).flex_none().flex().items_center().justify_center().rounded_full()
              .cursor_pointer().bg(t.accent).hover((s) => s.opacity(0.85)).tooltip("Stop").on_click(() => this.stop())
              .child(div().size(9).rounded(2).bg(t.accent_foreground))
            : roundButton("chat-stop", div().size(10).rounded(2).bg(t.foreground), "Stop", () => this.stop(), false)
          : window()?.platform === "macos"
            // macOS: Messages' send button, a white arrow up on the accent colour, faded while
            // there's nothing to send. Typing redraws the composer (the "change" handler).
            ? div().id("chat-send").size(28).flex_none().flex().items_center().justify_center().rounded_full()
              .cursor_pointer().bg(t.accent).text_color(t.accent_foreground).opacity(this.slashText.trim() ? 1 : 0.45)
              .hover((s) => s.opacity(0.85)).tooltip("Send").on_click((_e, cx) => this.submit(cx))
              .child(svg(`${OWN_ICONS}/arrow-up.svg`).size(14))
            : roundButton("chat-send", svg(`${ICONS}/chevron-right.svg`).size(16), "Send", (_e, cx) => this.submit(cx), true)));
    return div().relative().mx(24).mb(16)
      .when(Boolean(slash), (el) => el.child(this.slashMenu(t, slash)))
      .when(Boolean(files), (el) => el.child(this.fileMenu(t, files)))
      .child(card);
  }

  // ---- since you left -------------------------------------------------------------------------

  // Called every 2 s with whether the chat's tab is shown: leaving notes when and how many rows
  // there were; coming back after AWAY_MS to new rows brings the card.
  noteShown(shown, now, count) {
    if (!shown) {
      if (this.visible !== false) { this.visible = false; this.leftAt = now; this.leftCount = count; }
      return;
    }
    if (this.visible === false && now - this.leftAt >= AWAY_MS && count > this.leftCount) {
      this.since = { away: now - this.leftAt, from: this.leftCount, jumped: false };
    }
    this.visible = true;
  }

  // Shows the conversation from the read row just above the first new one: the window holds just
  // those rows, so its top is there. The marker stays to show where the new part starts; the pill goes.
  jumpToSince(cx) {
    if (!this.since) return;
    const { items, working } = this.model();
    this.shown = Math.max(1, sinceShown(items, this.since.from, working));
    this.since = { ...this.since, jumped: true };
    this.stick = false;
    this.scroll.scroll_to_item(0); // the conversation's top: now the row where you left
    cx.notify();
  }

  // Sending anything (a message, a ! command, one of the chat's own commands), or ×, ends "since
  // you left": the pill and the marker go. It also counts as having seen the tab, so the 2-second
  // check doesn't bring the card back for a return it hadn't noticed yet.
  clearSince() {
    this.since = null;
    this.visible = true;
  }

  // A marker line where the new part starts: hairlines either side of a small, dim label.
  sinceMarker(t) {
    const rule = () => div().flex_1().h(1).bg(t.border);
    return h_flex().id("chat-since-marker").w_full().gap(10).items_center().text_size(12).text_color(t.dim)
      .child(rule()).child(`New since you left · ${awayText(this.since.away)}`).child(rule());
  }

  // A small pill over the top of the conversation, pointing up to the marker; the latest-message
  // button keeps the bottom. Quiet on purpose: no border or shadow, × only on hover.
  sincePill(t, items) {
    const f = sinceFacts(items, this.since.from);
    const facts = [
      f.messages ? `${f.messages} message${f.messages === 1 ? "" : "s"}` : null,
      f.files.length ? `${f.files.length} file${f.files.length === 1 ? "" : "s"} edited` : null,
      f.commands ? `${f.commands} command${f.commands === 1 ? "" : "s"}` : null,
    ].filter(Boolean);
    const hover = this.hovered === "chat-since";
    const shade = (/** @type {number} */ k) => /** @type {`#${string}`} */ (tint(t.foreground, k));
    return h_flex().absolute().left(0).right(0).top(8).justify_center().child(
      h_flex().id("chat-since").h(26).pl(10).pr(hover ? 4 : 10).gap(6).items_center().rounded_full().cursor_pointer()
        .bg(shade(0.06)).text_size(12).text_color(t.muted)
        .hover((s) => s.bg(shade(0.1)).text_color(t.foreground))
        .on_hover(this.hoverOf("chat-since")).tooltip("Jump to where you left")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => this.jumpToSince(cx))
        .child(`↑ ${[...facts, "since you left"].join(" · ").replace(" · since", " since")}`)
        .when(hover, (el) => el.child(div().id("chat-since-close").size(18).flex_none().flex().items_center().justify_center()
          .rounded_full().text_color(t.dim).hover((s) => s.bg(shade(0.1)).text_color(t.foreground)).tooltip("Close")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); this.clearSince(); cx.notify(); })
          .child(svg(`${ICONS}/x.svg`).size(11)))));
  }

  // ---- replies: prose, code boxes, tables, Copy -------------------------------------------------

  // Copies text, and shows a check on the button that did it for a moment.
  copy(key, text, cx) {
    cx.write_to_clipboard(String(text ?? ""));
    this.copied = key;
    cx.notify();
    cx.timer.after(1500, (cx) => { if (this.copied === key) { this.copied = null; cx.notify(); } });
  }

  // `tip` null: no tooltip (a cell's button, whose tooltip came up over the cell's text).
  copyButton(t, key, tip, text) {
    return div().id(key).size(24).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer()
      .text_color(this.copied === key ? t.accent : t.dim).hover((s) => s.bg(tint(t.foreground, 0.08)).text_color(t.foreground))
      .when(Boolean(tip), (el) => el.tooltip(tip)).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => this.copy(key, text, cx))
      .child(svg(this.copied === key ? `${ICONS}/check.svg` : `${OWN_ICONS}/copy.svg`).size(14));
  }

  // The Copy row under a message, shown while the pointer is over the message (Herdr has no
  // group hover: on_hover marks the message). Its height is kept so nothing moves.
  copyRow(t, id, text, end) {
    return h_flex().h(24).w_full().when(Boolean(end), (el) => el.justify_end())
      .when(this.hovered === id || this.copied === `${id}-copy`, (el) => el.child(this.copyButton(t, `${id}-copy`, "Copy message", text)));
  }

  hoverOf(id) {
    return (h, cx) => {
      const next = h ? id : this.hovered === id ? null : this.hovered;
      if (next !== this.hovered) { this.hovered = next; cx.notify(); }
    };
  }

  // A reply: a turn's last one has the Copy row under it; one between steps shows Copy over its
  // top right corner while the pointer is over it, taking no room (see markTurnEnds).
  reply(it, id, t) {
    const blocks = splitBlocks(it.text);
    const corner = !it.live && !it.turnEnd && (this.hovered === id || this.copied === `${id}-copy`);
    return v_flex().id(id).relative().w_full().gap(10).on_hover(this.hoverOf(id))
      .children(blocks.map((b, i) => this.block(b, `${id}-b${i}`, t)))
      .when(!it.live && Boolean(it.turnEnd), (el) => el.child(this.copyRow(t, id, it.text)))
      // Over the text's corner: the background's own colour keeps the icon legible.
      .when(corner, (el) => el.child(div().absolute().top(0).right(0).rounded(6).bg(t.background)
        .child(this.copyButton(t, `${id}-copy`, "Copy message", it.text))));
  }

  block(b, key, t) {
    if (b.type === "code") {
      return v_flex().id(key).w_full().rounded(10).border_1().border_color(t.border).bg(tint(t.foreground, 0.04)).overflow_hidden()
        .child(h_flex().pl(12).pr(4).h(30).items_center().border_b_1().border_color(t.border)
          .child(div().flex_1().text_size(12).text_color(t.dim).child(b.lang || "code"))
          .when(!b.open, (el) => el.child(this.copyButton(t, `${key}-copy`, "Copy code", b.text))))
        // Selectable: a code fence in a TextView (long lines wrap; plain text can't be selected).
        .child(TextView.markdown(`${key}-code`, codeFence(b.text)).selectable(true));
    }
    if (b.type === "table") {
      // Fixed column widths: a TextView in a flexible cell keeps its one-line width and spills out
      // (Flockbook's finding). Widths from the longest cell, within limits, then fitted (below).
      // TextView draws at 16px whatever size is set around it (a mod can't change it): about 9px a
      // character, 10 in the bold header; 10 per character plus the cell's 20px padding.
      const cols = Math.max(...b.rows.map((r) => r.length));
      const natural = Array.from({ length: cols }, (_, c) =>
        Math.max(64, Math.min(400, 24 + 10 * Math.max(...b.rows.map((r) => String(r[c] ?? "").length)))));
      // Fitted to the width there is (measured; 2 px for the border), so nothing hides off to the
      // side: a table that scrolled sideways showed no sign of it.
      this.tableWidths ??= new Map();
      const widths = fitColumns(natural, (this.tableWidths.get(key) ?? 0) - 2);
      // Cells are plain text, which can't be selected: a cell under the pointer shows a Copy button
      // in its top right corner (kept while it shows its check), and Copy table (over the table's
      // top right) copies the whole table. Its own hover slot: `hovered` is the message's.
      return v_flex().w_full().gap(2)
        .child(h_flex().w_full().justify_end().child(this.copyButton(t, `${key}-copy`, "Copy table", tableText(b.rows))))
        .child(div().id(`${key}-scroll`).w_full().overflow_x_scroll()
        .on_size_change((size, cx) => {
          if (Math.abs((this.tableWidths.get(key) ?? 0) - size.width) > 1) { this.tableWidths.set(key, size.width); cx.notify(); }
        })
        .child(v_flex().flex_none().rounded(8).border_1().border_color(t.border).overflow_hidden().text_size(14)
          .children(b.rows.map((r, ri) => h_flex().items_start()
            .when(ri === 0, (el) => el.bg(tint(t.foreground, 0.06)))
            .when(ri > 0, (el) => el.border_t_1().border_color(t.border))
            // Aligned columns (from the separator row): the cell aligns its text and its content.
            .children(widths.map((w, ci) => ((c, id) => h_flex().id(id).relative().w(w).flex_none().self_stretch().px(10).py(6)
              .when(Boolean(c.text), (el) => el.on_hover((h, cx) => {
                const next = h ? id : this.hoveredCell === id ? null : this.hoveredCell;
                if (next !== this.hoveredCell) { this.hoveredCell = next; cx.notify(); }
              }))
              // Over the text's corner: a background of the row's own colour keeps the icon legible.
              .when(Boolean(c.text) && (this.hoveredCell === id || this.copied === `${id}-copy`), (el) => el.child(
                div().absolute().top(4).right(4).rounded(6).bg(t.background)
                  .child(div().rounded(6).when(ri === 0, (d) => d.bg(tint(t.foreground, 0.06)))
                    .child(this.copyButton(t, `${id}-copy`, null, c.text)))))
              .when(b.align?.[ci] === "right", (el) => el.justify_end().text_right())
              .when(b.align?.[ci] === "center", (el) => el.justify_center().text_center())
              .child(div().id(`${id}-text`).w_full().min_w(0).text_size(15)
                .when(ri === 0 || c.bold, (el) => el.font_bold()).child(this.cellText(c, id, t, b.align?.[ci]))))(tableCell(r[ci]), `${key}-${ri}-${ci}`)))))));
    }
    return TextView.markdown(key, b.text).selectable(true);
  }

  // A table cell's content: its plain text, or, when it has links, its words wrapping in the
  // column, a link's words in the accent colour, underlined, opening the link in the default
  // browser on a click (cx.open_url: http(s) only). Hovering shows the address.
  /** @param {{ text: string, parts: CellPart[] }} c @param {string} id @param {any} t @param {string | null | undefined} align */
  cellText(c, id, t, align) {
    if (!c.parts.some((p) => p.url)) return c.text;
    return h_flex().w_full().min_w(0).flex_wrap().gap_x(4)
      .when(align === "right", (el) => el.justify_end())
      .when(align === "center", (el) => el.justify_center())
      .children(cellWords(c.parts).map((word, wi) => h_flex().max_w_full().min_w(0)
        .children(word.map((piece, pi) => (piece.url
          ? div().id(`${id}-a${wi}-${pi}`).min_w(0).text_color(t.accent).underline().cursor_pointer().tooltip(piece.url)
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => cx.open_url(piece.url)).child(piece.text)
          : div().child(piece.text))))));
  }

  // A Logseq block, fetched once per chat (with its children and its page's name) and kept:
  // { state: "loading" | "ok" | "error", page, outline, title, error, done }. A failed fetch is
  // tried again after 30 s (Logseq may have been started meanwhile).
  logseqBlock(uuid, cx) {
    this.blocks ??= new Map();
    const had = this.blocks.get(uuid);
    if (had && !(had.state === "error" && Date.now() - had.at > 30000)) return had;
    const b = { state: "loading" };
    this.blocks.set(uuid, b);
    b.done = (async () => {
      try {
        const block = await logseqCall("logseq.Editor.getBlock", [uuid, { includeChildren: true }]);
        if (!block) throw new Error("Block not found in Logseq's open graph");
        let page = null;
        if (block.page?.id != null) {
          try { const p = await logseqCall("logseq.Editor.getPage", [block.page.id]); page = p?.originalName ?? p?.name ?? null; } catch { /* the block still shows */ }
        }
        const outline = blockOutline(block);
        // The chip: the block's own text in full, without its children.
        const title = plainText(blockOutline({ content: block.content }));
        Object.assign(b, { state: "ok", page, outline, title: title || "Logseq block" });
      } catch (e) {
        Object.assign(b, { state: "error", error: String(e?.message ?? e) });
      }
      b.at = Date.now();
      try { cx?.notify(); } catch { /* the chat redraws on its next change */ }
    })();
    return b;
  }

  // The composer's ((uuid)) references, not yet chips, become chips labelled with the block's own
  // text (plain, children left out) once Logseq answers; the field's text (what is sent) keeps the reference. Unresolved ones
  // stay as typed.
  async blockRefsToChips(cx) {
    const loose = () => {
      const content = this.input.content?.();
      if (!content || typeof content.text !== "string") return [];
      const taken = (s, e) => (content.tokens ?? []).some((x) => s < x.range.end && e > x.range.start);
      return [...content.text.matchAll(BLOCK_REF)].map((m) => ({ uuid: m[1].toLowerCase(), text: m[0], start: m.index, end: m.index + m[0].length }))
        .filter((f) => !taken(f.start, f.end));
    };
    const found = loose();
    if (!found.length) return;
    for (const f of found) await this.logseqBlock(f.uuid, cx).done;
    // The text may have changed while Logseq answered: find them again, last first, so the earlier
    // ranges still hold after each replacement.
    for (const f of loose().reverse()) {
      const b = this.blocks.get(f.uuid);
      if (b?.state !== "ok") continue;
      this.input.replace_range_with_token({ start: f.start, end: f.end }, { id: `logseq-${f.uuid}-${Date.now()}`, text: f.text, label: b.title });
    }
    cx.notify();
  }

  // The width a chip may take: what Herdr reports as left on its line, but never more than the
  // field less its own padding (measured; Herdr's number alone let a long chip run past it).
  chipWidth(tk) {
    const field = this.fieldWidth > 80 ? this.fieldWidth - 40 : null;
    const left = Number.isFinite(tk.available_width) && tk.available_width > 0 ? tk.available_width : null;
    return field && left ? Math.min(field, left) : field ?? left;
  }

  // A Logseq block in the composer: its own text as plain text, with a bullet as Logseq draws one.
  // A chip is one inline box, one line tall: it never gets wider than what's left of its line (the
  // rest ends in …); the sent message's card shows the whole block.
  blockChip(t, title, selected = false, lineHeight = 24, width = null) {
    return h_flex().h(Math.max(18, lineHeight - 2)).px(6).gap(5).items_center().rounded(6).overflow_hidden()
      .when(width > 40, (el) => el.max_w(width - 2))
      .bg(tint(t.accent, selected ? 0.3 : 0.14)).text_color(t.foreground).text_size(13.5)
      .child(div().size(6).rounded_full().bg(t.accent).flex_none())
      .child(div().min_w(0).truncate().child(fitLabel(title, width)));
  }

  // A Logseq block in a sent message: its page, then the block and its children (12 lines until
  // opened). While Logseq is asked, or when it can't answer, the reference and why.
  // Asks for a block while drawing (fetched by init's loop, which can redraw).
  wantBlock(uuid) {
    const b = this.blocks?.get(uuid);
    if (!b || (b.state === "error" && Date.now() - b.at > 30000)) { this.blockQueue?.push(uuid); this.wakeBlocks?.(); }
  }

  // A sent message's text, Markdown, with its block references as chips (see chipMarkdown); a click
  // on one opens the block with its children below the bubble, a click on another link opens it.
  userText(text, key, t, onBlock) {
    const { markdown, spans } = chipMarkdown(text, this.blocks);
    if (!spans.length) return TextView.markdown(key, text).selectable(true);
    let view = TextView.markdown(key, markdown).selectable(true);
    for (const x of spans) { this.wantBlock(x.uuid); view = view.highlight_range(x.start, x.end, tint(t.accent, 0.14)); }
    return view.on_link_click((url, cx) => {
      if (url.startsWith("logseq-block:")) onBlock(url.slice("logseq-block:".length), cx);
      else exec(window()?.platform === "macos" ? "open" : "xdg-open", [url]);
    });
  }

  blockCard(t, uuid, id) {
    this.wantBlock(uuid);
    const b = this.blocks?.get(uuid);
    const head = (text) => h_flex().gap(6).items_center().text_size(12).text_color(t.dim)
      .child(div().size(6).rounded_full().bg(t.accent).flex_none()).child(text);
    const card = v_flex().id(id).w(560).max_w_full().px(12).py(8).gap(4).rounded(12).border_1().border_color(t.border).bg(t.surface);
    if (!b || b.state === "loading") return card.child(head("Logseq block…"));
    if (b.state === "error") return card.tooltip(b.error).child(head(`((${uuid}))`)).child(div().text_size(12.5).text_color(t.dim).child(b.error));
    const key = `logseq-${id}`, open = this.open.has(key);
    const lines = b.outline.split("\n");
    const long = lines.length > 12;
    return card.child(head(b.page ? `Logseq · ${b.page}` : "Logseq"))
      .child(TextView.markdown(`${id}-md`, open || !long ? b.outline : `${lines.slice(0, 12).join("\n")}\n…`).selectable(true))
      .when(long, (el) => el.child(div().id(`${id}-more`).text_size(12.5).text_color(t.accent).cursor_pointer()
        .on_click((_e, cx) => { open ? this.open.delete(key) : this.open.add(key); cx.notify(); })
        .child(open ? "Show less" : `Show all (${lines.length} lines)`)));
  }

  // A file as a chip (its name, a file icon): in the composer and in sent messages alike.
  fileChip(t, name, selected = false, lineHeight = 24) {
    return h_flex().h(Math.max(18, lineHeight - 2)).px(6).gap(4).items_center().rounded(6)
      .bg(tint(t.accent, selected ? 0.3 : 0.14)).text_color(t.foreground).text_size(13.5)
      .child(svg(`${ICONS}/file-text.svg`).size(13).text_color(t.accent))
      .child(name);
  }

  // The @ picker's menu, above the composer like the "/" menu: a window of SLASH_ROWS rows.
  fileMenu(t, list) {
    this.fileSel = Math.min(this.fileSel ?? 0, list.length - 1);
    this.fileTop = this.fileTop ?? 0;
    if (this.fileSel < this.fileTop) this.fileTop = this.fileSel;
    if (this.fileSel >= this.fileTop + SLASH_ROWS) this.fileTop = this.fileSel - SLASH_ROWS + 1;
    this.fileTop = Math.max(0, Math.min(this.fileTop, list.length - SLASH_ROWS));
    return v_flex().id("chat-files").absolute().bottom_full().left(0).right(0).mb(6).p(6).rounded(12)
      .bg(t.popover).border_1().border_color(t.border).shadow_lg().text_size(14)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .children(list.slice(this.fileTop, this.fileTop + SLASH_ROWS).map((f, i) => {
        const at = this.fileTop + i;
        const slash = f.lastIndexOf("/");
        return h_flex().id(`chat-file-${at}`).px(10).py(6).gap(8).rounded(8).items_center().cursor_pointer()
          .when(at === this.fileSel, (el) => el.bg(tint(t.accent, 0.14)))
          .hover((s) => s.bg(tint(t.foreground, 0.08)))
          .on_click((_e, cx) => this.pickFile(f, cx))
          .child(svg(`${ICONS}/file-text.svg`).size(14).flex_none().text_color(t.dim))
          .child(div().flex_none().font_bold().child(f.slice(slash + 1)))
          .when(slash > 0, (el) => el.child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.dim).child(f.slice(0, slash))));
      }))
      .child(div().px(10).pt(4).pb(2).text_size(12).text_color(t.dim)
        .child(`${list.length === 50 ? "50+" : list.length} file${list.length === 1 ? "" : "s"} · ↑↓ choose · Tab or Enter adds · Esc closes`));
  }

  // Floats above the composer: the matching commands, a window of SLASH_ROWS around the choice.
  slashMenu(t, list) {
    this.slashSel = Math.min(this.slashSel, list.length - 1);
    if (this.slashSel < this.slashTop) this.slashTop = this.slashSel;
    if (this.slashSel >= this.slashTop + SLASH_ROWS) this.slashTop = this.slashSel - SLASH_ROWS + 1;
    this.slashTop = Math.max(0, Math.min(this.slashTop, list.length - SLASH_ROWS));
    const shown = list.slice(this.slashTop, this.slashTop + SLASH_ROWS);
    return v_flex().id("chat-slash").absolute().bottom_full().left(0).right(0).mb(6).p(6).rounded(12)
      .bg(t.popover).border_1().border_color(t.border).shadow_lg().text_size(14)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .children(shown.map((c, i) => {
        const at = this.slashTop + i;
        return h_flex().id(`chat-slash-${at}`).px(10).py(6).gap(10).rounded(8).items_center().cursor_pointer()
          .when(at === this.slashSel, (el) => el.bg(tint(t.accent, 0.14)))
          .hover((s) => s.bg(tint(t.foreground, 0.08)))
          .on_click((_e, cx) => this.slashFill(c, cx))
          .child(c.session ? div().flex_1().min_w(0).truncate().child(c.name)
            : div().flex_none().font_bold().child(c.voice ? c.name : `/${c.name}`))
          .when(Boolean(c.hint), (el) => el.child(div().flex_none().text_color(t.dim).child(c.hint)))
          .child((c.session ? div().flex_none() : div().flex_1().min_w(0).truncate()).text_size(12.5).text_color(t.dim).child(c.description ?? ""))
          // /voice: the model in use, ticked; a download, with a spinner.
          .when(Boolean(c.voice), (el) => el.child(c.busy ? svg(`${ICONS}/spinner.svg`).size(14).flex_none().text_color(t.working).spin(900)
            : c.active ? svg(`${ICONS}/check.svg`).size(14).flex_none().text_color(t.accent) : div().w(14).flex_none()));
      }))
      .child(div().px(10).pt(4).pb(2).text_size(12).text_color(t.dim)
        .child(this.picker?.kind === "voice"
          ? "Speech-to-text models, run on this computer · ↑↓ choose · Enter downloads or uses one · Esc closes"
          : this.picker
          ? `${list.length} earlier conversation${list.length === 1 ? "" : "s"} in this folder · ↑↓ choose · Enter opens in a new tab · Esc closes`
          : `${list.length} command${list.length === 1 ? "" : "s"} · ↑↓ choose · Tab fills in · Enter sends · Esc closes`));
  }

  // `i` is the row's place, or (`nested`) the id of a row inside a folded run.
  item(it, i, t, nested) {
    const id = nested ? i : `chat-${i}`;
    if (it.kind === "user") {
      const { files, text } = splitFileRefs(it.text);
      // Logseq blocks opened from their chips, below the bubble.
      const opened = [...(this.open ?? [])].filter((k) => k.startsWith(`${id}:logseq:`)).map((k) => k.slice(`${id}:logseq:`.length));
      const toggle = (uuid, cx) => { const k = `${id}:logseq:${uuid}`; this.open.has(k) ? this.open.delete(k) : this.open.add(k); cx.notify(); };
      return v_flex().id(id).w_full().items_end().gap(6).on_hover(this.hoverOf(id))
        .when(files.length > 0, (el) => el.child(h_flex().max_w(560).flex_wrap().justify_end().gap(6)
          .children(files.map((f, n) => div().id(`${id}-file-${n}`).tooltip(f.path).child(this.fileChip(t, f.name))))))
        .when(Boolean(text), (el) => el.child(div().max_w(560).px(16).py(10).rounded(18).bg(tint(t.foreground, 0.08))
          // Code and tables in your message draw as in Claude's replies; prose gets its block chips.
          .child(v_flex().gap(10).children(splitBlocks(text).map((b, i) => (b.type === "code" || b.type === "table")
            ? this.block(b, `${id}-b${i}`, t) : this.userText(b.text, `${id}-b${i}`, t, toggle))))))
        .children(opened.map((uuid, n) => this.blockCard(t, uuid, `${id}-block-${n}`)))
        .when(Boolean(it.pending?.priority), (el) => el.child(h_flex().gap(8).items_center().text_size(12).text_color(t.dim)
          .child(it.pending.priority === "later" ? "Queued for after this turn" : "Added to this turn at Claude's next step")
          .child(div().id(`${id}-take-back`).cursor_pointer().text_color(t.accent).hover((s) => s.opacity(0.8))
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .when(!it.pending.takingBack, (el) => el.on_click((_e, cx) => this.takeBack(it.pending, cx)))
            .child(it.pending.takingBack ? "Taking back…" : "Take back"))))
        .when(!it.pending?.priority, (el) => el.child(this.copyRow(t, id, it.text, true)));
    }
    if (it.kind === "text") return this.reply(it, id, t);
    if (it.kind === "thinking") {
      const open = this.open.has(`think-${it.id}`);
      return v_flex().id(id).gap(6)
        .child(h_flex().id(`${id}-head`).gap(6).items_center().cursor_pointer().text_color(t.dim).text_size(13.5)
          .on_click((_e, cx) => { open ? this.open.delete(`think-${it.id}`) : this.open.add(`think-${it.id}`); cx.notify(); })
          .child(svg(`${ICONS}/chevron-${open ? "down" : "right"}.svg`).size(12)).child(it.live ? "Thinking…" : "Thought"))
        .when(open, (el) => el.child(div().pl(18).text_color(t.muted).text_size(13.5).child(TextView.markdown(`${id}-md`, it.text).selectable(true))));
    }
    if (it.kind === "tool") return this.tool(it, id, t);
    if (it.kind === "tools") return this.toolGroup(it, id, t);
    if (it.kind === "run") return this.workRun(it, id, t);
    if (it.kind === "shell") return this.shellRow(it, id, t);
    if (it.kind === "remote") return this.remoteCard(it, id, t);
    if (it.kind === "permission") {
      const card = this.permission(it, id, t);
      if (it.answer || it.request !== this.waiting) return card;
      // The waiting card: keys answer it while it has the keyboard (not while its own-answer field
      // has it: typing there mustn't pick options). A press on it gives it the keyboard.
      return card.opacity(this.appeared?.has(it.request) ? 1 : 0).transition("opacity", 180).track_focus(this.cardFocus)
        .on_mouse_down("left", (_e, cx) => { this.cardFocus.focus(); cx.stop_propagation(); })
        .on_key_down((e, cx) => { if (this.cardFocus.is_focused?.() !== false) this.cardKey(it, e, cx); });
    }
    if (it.kind === "error") return div().id(id).px(14).py(10).rounded(10).bg(tint(t.ansi1, 0.12)).text_color(t.foreground).child(it.text);
    return div().id(id).text_size(13).text_color(t.dim).child(it.text);
  }

  // Plan mode's end: Claude's plan, to approve (into Auto, or accepting edits) or
  // to send back.
  // The reason / feedback field of the waiting card (one at a time, so one field serves).
  reasonField(t, id, placeholder) {
    return div().id(`${id}-reason`).px(10).py(6).rounded(8).bg(tint(t.foreground, 0.05))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(Textarea.new(this.reasonInput).w_full().text_size(14));
  }

  // The label sits in a box that may shrink, so a long one wraps (a bare text child keeps its
  // one-line width); the icon stays on the first line (a 13px line is 1.618 x 13 = 21px tall).
  done(t, id, ok, label) {
    return h_flex().id(id).gap(8).items_start().text_size(13).text_color(t.dim)
      .child(svg(`${ICONS}/${ok ? "check" : "x"}.svg`).size(13).flex_none().mt(4))
      .child(div().flex_1().min_w(0).child(label));
  }

  planCard(it, id, t) {
    if (it.answer) return this.done(t, id, it.answer === "allow" || it.answer === "elsewhere", it.answer === "allow" ? "Plan approved" : it.answer === "elsewhere" ? "Plan answered on another device" : it.answer === "cancelled" ? "Plan withdrawn" : "Kept planning");
    const waiting = it.request === this.waiting;
    return v_flex().id(id).p(16).gap(12).rounded(12).bg(t.raised).border_1().border_color(tint(t.accent, 0.5))
      .child(div().font_bold().child("Claude's plan"))
      .child(TextView.markdown(`${id}-plan`, String(it.input?.plan ?? "")).selectable(true))
      .when(waiting, (el) => el.child(this.reasonField(t, id)))
      .child(h_flex().gap(8).flex_wrap()
        .child(this.button(t, `${id}-approve`, "Approve", true, () => this.approvePlan(it)))
        .child(this.button(t, `${id}-approve-edits`, "Approve, accept edits", false, () => this.approvePlan(it, "acceptEdits")))
        .child(this.button(t, `${id}-keep`, "Keep planning", false, () => this.keepPlanning(it)))
        .when(waiting, (el) => el.child(div().flex_1()).child(div().text_size(12).text_color(t.dim).child("1 · 2 · 3, or type feedback and Enter"))));
  }

  // AskUserQuestion: one question at a time (up to 4), options as numbered rows (one answer, or
  // several when multiSelect), an own answer, Back / Next / Send. Sent as the tool's answers.
  questionCard(it, id, t) {
    const questions = it.input?.questions ?? [];
    if (it.answer) return this.done(t, id, it.answer === "allow",
      it.answer === "allow" ? `Answered: ${Object.values(it.answers ?? {}).join(" · ") || "sent"}` : it.answer === "elsewhere" ? "Answered on another device" : "Declined to answer");
    const st = this.questionState(it);
    const q = questions[st.step] ?? {};
    const p = st.picks[st.step] ?? { chosen: [], other: "" };
    if (it.request === this.waiting) this.asking = { it, st, questions };
    const answers = questionAnswers(questions, st.picks);
    const last = st.step >= questions.length - 1;
    const ready = Boolean(answers[q.question]);
    const mark = (on) => q.multiSelect
      ? div().size(16).flex_none().mt(2).rounded(4).border_1().border_color(on ? t.accent : t.border).bg(on ? t.accent : tint(t.foreground, 0))
          .flex().items_center().justify_center().when(on, (el) => el.child(svg(`${ICONS}/check.svg`).size(12).text_color(t.solid_foreground ?? t.background)))
      : div().size(16).flex_none().mt(2).rounded_full().border_1().border_color(on ? t.accent : t.border)
          .flex().items_center().justify_center().when(on, (el) => el.child(div().size(8).rounded_full().bg(t.accent)));
    return v_flex().id(id).p(16).gap(10).rounded(12).bg(t.raised).border_1().border_color(tint(t.accent, 0.5))
      .child(h_flex().gap(8).items_center()
        .child(div().px(8).py(2).rounded(6).bg(tint(t.accent, 0.14)).text_size(12).text_color(t.accent).child(q.header || "Question"))
        .when(questions.length > 1, (el) => el.child(div().text_size(12).text_color(t.dim).child(`${st.step + 1} of ${questions.length}`)))
        .when(Boolean(q.multiSelect), (el) => el.child(div().text_size(12).text_color(t.dim).child("Choose any"))))
      .child(div().font_bold().child(q.question ?? ""))
      .child(v_flex().gap(2).children((q.options ?? []).map((o, n) => {
        const on = p.chosen.includes(o.label);
        return h_flex().id(`${id}-option-${n}`).px(10).py(8).gap(10).rounded(8).items_start().cursor_pointer()
          .bg(on ? tint(t.accent, 0.12) : tint(t.foreground, 0)).hover((s) => s.bg(tint(t.foreground, 0.06)))
          .on_mouse_down("left", (_e, cx) => { this.cardFocus.focus(); cx.stop_propagation(); })
          .on_click((_e, cx) => this.questionPick(it, n, cx))
          .child(div().w(14).flex_none().text_size(12.5).text_color(t.dim).child(String(n + 1)))
          .child(mark(on))
          .child(v_flex().flex_1().min_w(0).gap(2)
            .child(div().font_bold().child(o.label ?? ""))
            .when(Boolean(o.description), (el) => el.child(div().text_size(12.5).text_color(t.dim).child(o.description))));
      })))
      .when(it.request === this.waiting, (el) => el.child(div().id(`${id}-own`).px(10).py(6).rounded(8).bg(tint(t.foreground, 0.05))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(Textarea.new(this.otherInput).w_full().text_size(14))))
      .child(h_flex().gap(8).items_center()
        .when(st.step > 0, (el) => el.child(this.button(t, `${id}-back`, "Back", false, (_e, cx) => this.questionGo(it, st.step - 1, cx))))
        .child(this.button(t, `${id}-next`, last ? "Send" : "Next", true, (_e, cx) => this.questionEnter(it, cx)).opacity(ready ? 1 : 0.45))
        .child(this.button(t, `${id}-decline`, "Decline", false, () => this.answer(it, "deny", false, "The user declined to answer the question.")))
        .child(div().flex_1())
        .child(div().text_size(12).text_color(t.dim).child(`1–${Math.min(9, q.options?.length ?? 1)} choose · Enter ${last ? "sends" : "goes on"}`)));
  }

  // Steps folded into one line ("Used 15 tools · thought twice"); open, they show as usual.
  workRun(it, id, t) {
    const key = `run-${it.id}`, open = this.open.has(key);
    return v_flex().id(id).gap(10)
      .child(h_flex().id(`${id}-head`).gap(6).items_center().cursor_pointer().text_color(it.failed ? t.ansi1 : t.dim).text_size(13.5)
        .on_click((_e, cx) => { open ? this.open.delete(key) : this.open.add(key); cx.notify(); })
        .child(svg(`${ICONS}/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none())
        .child(runSummary(it))
        .when(it.running, (el) => el.child(svg(`${ICONS}/spinner.svg`).size(12).flex_none().text_color(t.working).spin(900))))
      .when(open, (el) => el.child(v_flex().pl(18).gap(10).children(it.rows.map((r, k) => this.item(r, `${id}-r${k}`, t, true)))));
  }

  // Calls of one tool in a row: one line with their count; open, each call with what sets it apart.
  toolGroup(it, id, t) {
    const key = `group-${it.id}`, open = this.open.has(key);
    const [line, icon] = toolLine(it.name, it.calls[0]?.input, this.cwd);
    const failed = it.calls.filter((c) => c.result?.error).length, still = !it.calls.some(stepRuns);
    // Calls whose own line says what they did keep it; the others (MCP and unknown tools, whose
    // line is only their name) show the inputs that set them apart.
    const plain = line === it.name || line === mcpLabel(it.name);
    const diffs = plain ? inputDiffs(it.calls.map((c) => c.input)) : null;
    return v_flex().id(id).gap(6)
      .child(h_flex().id(`${id}-head`).gap(8).items_center().cursor_pointer().text_size(13.5).text_color(failed ? t.ansi1 : t.muted)
        .when(it.name.startsWith("mcp__"), (el) => el.tooltip(it.name))
        .on_click((_e, cx) => { open ? this.open.delete(key) : this.open.add(key); cx.notify(); })
        .child(still ? svg(icon.includes("/") ? icon : `${ICONS}/${icon}.svg`).size(14).flex_none() : svg(`${ICONS}/spinner.svg`).size(14).flex_none().text_color(t.working).spin(900))
        .child(div().min_w(0).truncate().child(groupLine(it.name, it.calls.length, line)))
        .when(failed > 0, (el) => el.child(div().flex_none().text_size(12.5).child(`${failed} failed`)))
        .child(div().flex_1())
        .child(svg(`${ICONS}/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim)))
      .when(open, (el) => el.child(v_flex().pl(22).gap(6).children(it.calls.map((c, k) =>
        this.tool(c, `${id}-c${k}`, t, diffs ? diffs[k] || `#${k + 1}` : undefined)))));
  }

  tool(it, id, t, label) {
    const [toolText, icon] = toolLine(it.name, it.input, this.cwd);
    const line = label ?? toolText;
    const open = this.open.has(it.id), still = !stepRuns(it), failed = it.result?.error;
    // Selectable, as a code fence (see codeFence); `key` keeps input and output apart.
    const block = (text, key) => div().w_full().rounded(8).overflow_hidden()
      .child(TextView.markdown(`${id}-${key}`, codeFence(text)).selectable(true));
    const edit = editLines(it.name, it.input);
    const diff = edit ? this.diffView(edit, id, t) : null;
    const live = liveOutput(this.tasks, it);
    return v_flex().id(id).gap(6)
      .child(h_flex().id(`${id}-head`).gap(8).items_center().cursor_pointer().text_size(13.5).text_color(failed ? t.ansi1 : t.muted)
        .when(!label && String(it.name).startsWith("mcp__"), (el) => el.tooltip(it.name))
        .on_click((_e, cx) => { open ? this.open.delete(it.id) : this.open.add(it.id); cx.notify(); })
        .child(still ? svg(icon.includes("/") ? icon : `${ICONS}/${icon}.svg`).size(14).flex_none() : svg(`${ICONS}/spinner.svg`).size(14).flex_none().text_color(t.working).spin(900))
        .child(div().flex_1().min_w(0).truncate().child(line))
        // How much an edit changes, as Claude's apps show it.
        .when(Boolean(edit) && edit.added + edit.removed > 0, (el) => el.child(h_flex().flex_none().gap(4).text_size(12.5)
          .child(div().text_color(t.ansi2).child(`+${edit.added}`)).child(div().text_color(t.ansi1).child(`−${edit.removed}`))))
        .child(svg(`${ICONS}/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim)))
      // While it runs: its last lines, as the terminal app shows them (gone once the result is in).
      .when(Boolean(live), (el) => el.child(v_flex().id(`${id}-live`).ml(22).px(12).py(6).rounded(8).bg(t.raised)
        .overflow_hidden().font_family(settings()?.font_family).text_size(12.5).text_color(t.muted)
        .when(live.earlier > 0, (e) => e.child(div().text_color(t.dim).child(`… ${live.earlier} earlier line${live.earlier === 1 ? "" : "s"}`)))
        .children(live.lines.map((ln, k) => div().id(`${id}-live${k}`).whitespace_nowrap().overflow_hidden().child(ln || " ")))))
      .when(open, (el) => el.child(v_flex().pl(22).gap(6)
        .when(Boolean(diff), (e) => e.child(diff))
        .when(!diff && it.input && Object.keys(it.input).length > 0, (e) => e.child(block(it.name === "Bash" ? it.input.command : JSON.stringify(it.input, null, 2), "in")))
        .when(Boolean(it.result?.text), (e) => e.child(block(it.result.text, "out")))));
  }

  // A ! command: "! command", a spinner and Stop while it runs, then its output (selectable).
  shellRow(it, id, t) {
    const r = it.result, running = !r;
    const failed = Boolean(r) && !r.stopped && r.code !== 0;
    const status = running ? "" : r.stopped ? "stopped" : r.code === null || r.code === undefined || r.code === 0 ? "" : `exit ${r.code}`;
    const out = r ? [r.stdout, r.stderr].filter((x) => x && x.trim()).join("\n").replace(/\n+$/, "") : "";
    return v_flex().id(id).gap(6)
      .child(h_flex().gap(8).items_center().text_size(13.5).text_color(failed ? t.ansi1 : t.muted)
        .child(running ? svg(`${ICONS}/spinner.svg`).size(14).flex_none().text_color(t.working).spin(900) : svg(`${ICONS}/terminal.svg`).size(14).flex_none())
        .child(div().flex_1().min_w(0).truncate().font_family(settings()?.font_family).child(`! ${it.command}`))
        .when(Boolean(status), (el) => el.child(div().flex_none().text_size(12.5).text_color(t.dim).child(status)))
        .when(running, (el) => el.child(div().id(`${id}-stop`).flex_none().text_size(12.5).text_color(t.accent).cursor_pointer()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { this.send({ type: "herdr_shell_stop", id: it.id }); cx.notify(); }).child("Stop"))))
      .when(Boolean(out), (el) => el.child(div().pl(22).child(div().w_full().rounded(8).overflow_hidden()
        .child(TextView.markdown(`${id}-out`, codeFence(out)).selectable(true)))));
  }

  // Diff lines in the terminal font: removed on red, added on green.
  diffView(edit, id, t) {
    return v_flex().w_full().rounded(8).overflow_hidden().font_family(settings()?.font_family).text_size(12.5)
      .children(edit.lines.map(([sign, text], k) => div().id(`${id}-d${k}`).px(12).whitespace_nowrap()
        .bg(tint(sign === "+" ? t.ansi2 : t.ansi1, 0.12)).child(`${sign === "+" ? "+" : "−"} ${text}`)))
      .when(edit.more > 0, (el) => el.child(div().px(12).py(2).text_color(t.dim).child(`… ${edit.more} more lines`)));
  }

  permission(it, id, t) {
    if (it.tool === "ExitPlanMode") return this.planCard(it, id, t);
    if (it.tool === "AskUserQuestion") return this.questionCard(it, id, t);
    const [line] = toolLine(it.tool, it.input, this.cwd);
    const detail = it.tool === "Bash" ? it.input?.command : it.input?.file_path ?? JSON.stringify(it.input ?? {});
    if (it.answer) return this.done(t, id, it.answer === "allow", `${it.answer === "allow" ? "Allowed" : it.answer === "elsewhere" ? "Answered on another device" : it.answer === "cancelled" ? "Withdrawn" : "Declined"}: ${line}`);
    const waiting = it.request === this.waiting;
    const always = !it.suppress && chatRules(it.suggestions).length > 0;
    return v_flex().id(id).p(14).gap(10).rounded(12).bg(t.raised).border_1().border_color(tint(t.blocked, 0.6))
      .child(div().font_bold().child(`Allow Claude to ${it.description ? it.description.charAt(0).toLowerCase() + it.description.slice(1) : line}?`))
      .child(div().w_full().rounded(8).overflow_hidden().child(TextView.markdown(`${id}-detail`, codeFence(detail)).selectable(true)))
      // An edit shows what it changes before it's allowed (scrolls when long).
      .when(Boolean(editLines(it.tool, it.input)), (el) => el.child(div().id(`${id}-diff`).max_h(240).overflow_y_scroll()
        .child(this.diffView(editLines(it.tool, it.input), id, t))))
      .when(waiting, (el) => el.child(this.reasonField(t, id)))
      .child(h_flex().gap(8).flex_wrap().items_center()
        .child(this.button(t, `${id}-allow`, "Allow", true, () => this.answer(it, "allow", false)))
        .when(always, (el) => el.child(this.button(t, `${id}-always`, "Allow for this chat", false, () => this.answer(it, "allow", true))))
        .child(this.button(t, `${id}-deny`, "Decline", false, () => this.decline(it)))
        .when(waiting, (el) => el.child(div().flex_1()).child(div().text_size(12).text_color(t.dim).child(always ? "1 · 2 · 3" : "1 · 2"))))
      // What "for this chat" covers, as Claude Code writes rules.
      .when(always, (el) => el.child(div().text_size(12).text_color(t.dim).child(`For this chat: ${ruleText(it.suggestions)}`)));
  }
}
