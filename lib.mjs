// Core of /widget. Plain code. The model never fetches: it only reads gathered data.
import { spawn, execFile } from "node:child_process";
import { promises as fs, existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

export const KIT = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MODEL = "openrouter/~anthropic/claude-haiku-latest";
export const DEFAULT_THINKING = "off";
export const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export const HELP = `/widget: small panels beside Main in Herdr

  /widget                      list saved widgets
  /widget new <name> <text>    create a widget from a description (asks for what is missing)
  /widget open <name> [--sample]   show it beside Main, keep it there
  /widget close <name>         remove the panel
  /widget refresh <name> [--sample]  gather and judge once, now (no panel needed)
  /widget sample <name>        gather live data and save it as .agents/widgets/<name>/sample.json
  /widget --help               this guide

Gather scripts get env WIDGET_MAIN (the Main terminal, e.g. t4r), WIDGET_MAIN_SESSION (Main's current
session file, recorded by this extension in Main; empty until Main has run /reload or restarted with it;
WIDGET_MAIN_SESSION_WHY says why when it is empty) and WIDGET_ROOT. Use them to show only Main's data.

Files, per widget, in .agents/widgets/<name>/ (the older widgets/<name>/ also works):
  widget.json       settings: source, model, thinking, actions, refresh
  instructions.md   what the model judges and writes (edit it freely)
  sample.json       saved data, used by --sample (same data every time). It is piped to the
                    source command's stdin: a script must print stdin as is when stdin is not empty,
                    or --sample runs live.
  state.json        last judged result (written by refresh)

How it works:
  1. Code gathers data: a shell command, a script, or an MCP call ("mcp: <cmd> | <tool> | <json args>").
  2. Model reads that data + instructions.md, writes items (JSON). It fetches nothing.
  3. The panel shows the items. Nothing is applied on its own.

Keys in the panel (also shown under the list):
  up/down      select item          r   refresh now (from sample if opened with --sample)
  m / enter    send the item's message to Main       (kind "message"; enter never runs a write)
  w            write the item's proposed file change (kind "write")
  A write action may fix its own target in widget.json: "file" (path in the project), "field" (which
  item field is written, default "content"), "append": true, "one_line": true. With "file" set, the
  button writes only there, whatever the item says, so two buttons never write each other's file.
  "record": "<path>" also appends the item's id to that file after a successful write.
  "item_ids": "<key>" in widget.json drops any item whose id is not an id in the gathered data[<key>].
  o            open the item's url or file           (kind "open")
  Click an item to select it. Click an action button to run it.
  A message to Main starts a turn in Main. Only your click or key does that.

/widget never adds a turn to Main: it is a pi extension command, not a prompt.
Needs: Herdr app (herdr-app, hc on PATH) and pi on PATH. The panel mod links itself when pi starts.`;

// Where Main's pi records its session file, so gather scripts read Main and not the newest session on disk.
// Keyed by terminal AND pi's pid: a pi started from Main's shell inherits HC_TERMINAL_ID but has another
// pid, so it cannot overwrite Main's record. The reader trusts only the terminal's foreground pid.
const recordDir = () => path.join(os.homedir(), ".pi", "agent", "state", "widget");
const safe = (x) => String(x).replace(/[^\w-]/g, "_");
export const mainSessionRecord = (main, pid) => path.join(recordDir(), `main-${safe(main)}-${safe(pid)}.json`);
export async function recordMainSession(main, sessionFile, cwd, pid = process.pid) {
  if (!main || !sessionFile) return; // no file (--no-session): nothing a widget could read
  await fs.mkdir(recordDir(), { recursive: true });
  await writeJson(mainSessionRecord(main, pid), { main, pid, sessionFile, cwd, at: new Date().toISOString() });
}
export async function forgetMainSession(main, pid = process.pid) {
  if (main) await fs.rm(mainSessionRecord(main, pid), { force: true });
}
// -> { file, why }: why says what went wrong when file is "" (gather scripts can show it).
async function mainSessionFile(main) {
  if (!main) return { file: "", why: "no Main terminal given" };
  // the Herdr app may start us without ~/.local/bin on PATH: try that location too
  let g = await run("hc", ["get", main, "--json"], { timeout: 10000 });
  if (g.code !== 0) g = await run(path.join(os.homedir(), ".local", "bin", "hc"), ["get", main, "--json"], { timeout: 10000 });
  let pid; try { pid = JSON.parse(g.stdout).foreground?.pid; } catch {}
  if (pid) {
    try { const f = (await readJson(mainSessionRecord(main, pid))).sessionFile; if (f) return { file: f, why: "" }; } catch {}
    return { file: "", why: `pi in Main (${main}, pid ${pid}) has not recorded its session: run /reload in Main` };
  }
  // hc unavailable: trust the terminal's record only if there is exactly one
  let names = []; try { names = (await fs.readdir(recordDir())).filter((n) => n.startsWith(`main-${safe(main)}-`)); } catch {}
  if (names.length === 1) { try { const f = (await readJson(path.join(recordDir(), names[0]))).sessionFile; if (f) return { file: f, why: "" }; } catch {} }
  return { file: "", why: `cannot tell which pi is Main (hc get ${main} failed${names.length > 1 ? `, ${names.length} records` : ""}): run /reload in Main` };
}

// What the model is told each action does (the panel applies it; see mod/main.js act()).
export function actionNote(a) {
  if (a.kind === "write" && a.file) return `writes item.${a.field ?? "content"}${a.one_line ? " (as one line)" : ""} to ${a.file}${a.append ? " (appended)" : ""}`;
  return ACTION_KINDS[a.kind]?.note ?? a.kind;
}

export const ACTION_KINDS = {
  message: { key: "m", label: "Send to Main", note: "item.message is typed into Main" },
  write: { key: "w", label: "Apply change", note: "item.file + item.content replace that file" },
  open: { key: "o", label: "Open", note: "item.url (or item.file) is opened" },
};

// ---------- paths / files ----------
// Widgets live in .agents/widgets/<name>/; the older widgets/<name>/ is still read. A widget is found where its widget.json is.
export const WIDGET_DIRS = [".agents/widgets", "widgets"];
export const widgetsDir = (root) => path.join(root, WIDGET_DIRS[0]);
export const dirOf = (root, name) => {
  const dirs = WIDGET_DIRS.map((d) => path.join(root, d, name));
  return dirs.find((d) => existsSync(path.join(d, "widget.json"))) ?? dirs.find((d) => existsSync(d)) ?? dirs[0];
};
export function checkName(name) {
  if (!name || !/^[a-z0-9][a-z0-9_-]{0,40}$/i.test(name)) throw new Error(`Bad widget name "${name ?? ""}". Use letters, digits, - or _.`);
  return name;
}
const readJson = async (p) => JSON.parse(await fs.readFile(p, "utf8"));
// Atomic: write a temp file, then rename, so a reader never sees half a file.
const writeJson = async (p, v) => {
  const tmp = `${p}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(v, null, 2) + "\n");
  await fs.rename(tmp, p);
};

export async function loadSpec(root, name) {
  checkName(name);
  const p = path.join(dirOf(root, name), "widget.json");
  if (!existsSync(p)) throw new Error(`No widget "${name}". Run /widget to list, /widget new ${name} <description> to create.`);
  return { ...(await readJson(p)), name }; // folder name is the id
}

export async function listWidgets(root) {
  const out = [], seen = new Set();
  for (const base of WIDGET_DIRS) {
   const d = path.join(root, base);
   if (!existsSync(d)) continue;
   for (const e of await fs.readdir(d, { withFileTypes: true })) {
    if (!e.isDirectory() || seen.has(e.name) || !existsSync(path.join(d, e.name, "widget.json"))) continue;
    seen.add(e.name);
    const spec = await readJson(path.join(d, e.name, "widget.json"));
    const pane = await readPane(root, e.name);
    out.push({ name: e.name, description: spec.description ?? "", open: !!pane, sample: existsSync(path.join(d, e.name, "sample.json")), refresh: spec.refresh_seconds, model: spec.model });
   }
  }
  return out;
}
export function formatList(list) {
  if (!list.length) return "No widgets yet. Create one: /widget new <name> <description>\n/widget --help for the guide.";
  return list.map((w) => `${w.open ? "●" : "○"} ${w.name}  ${w.description.slice(0, 70)}  [${w.model}, every ${w.refresh}s${w.sample ? ", sample saved" : ""}]`).join("\n") + "\n● = open. /widget --help for the guide.";
}

// ---------- process helpers ----------
export function run(cmd, args, { cwd, input, timeout = 120000, env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env: env ?? process.env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "", done = false;
    const t = setTimeout(() => { if (!done) { child.kill("SIGKILL"); stderr += `\ntimeout after ${timeout}ms`; } }, timeout);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => { done = true; clearTimeout(t); resolve({ code: -1, stdout, stderr: String(e.message) }); });
    child.on("close", (code) => { done = true; clearTimeout(t); resolve({ code: code ?? -1, stdout, stderr }); });
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
  });
}

// ---------- 1. gather (plain code, no model) ----------
export async function gather(root, spec, main = process.env.HC_TERMINAL_ID, input = "") {
  const src = spec.source;
  if (!src) throw new Error("widget.json has no source");
  if (src.kind === "mcp") return input ? input : mcpCall(root, src); // --sample never calls the live server
  const env = { ...process.env, WIDGET_ROOT: root, WIDGET_STATE: path.join(dirOf(root, spec.name), "state.json"), ...(main ? { WIDGET_MAIN: main } : {}) };
  const ms = await mainSessionFile(main);
  env.WIDGET_MAIN_SESSION = ms.file; env.WIDGET_MAIN_SESSION_WHY = ms.why;
  const r = await run("/bin/sh", ["-c", src.command], { cwd: root, timeout: 60000, env, input });
  if (r.code !== 0) throw new Error(`source command failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 400)}`);
  return r.stdout;
}

// Minimal MCP stdio client: initialize, tools/call, exit.
function mcpCall(root, { command, args = [], tool, arguments: toolArgs = {} }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: ["pipe", "pipe", "pipe"] });
    let buf = "", id = 0, err = "";
    const pending = new Map();
    const timer = setTimeout(() => fail(new Error("MCP call timed out after 60s")), 60000);
    const fail = (e) => { clearTimeout(timer); child.kill(); reject(e); };
    const send = (method, params, notify) => new Promise((res, rej) => {
      const msg = { jsonrpc: "2.0", method, params };
      if (!notify) { msg.id = ++id; pending.set(msg.id, { res, rej }); }
      child.stdin.write(JSON.stringify(msg) + "\n");
      if (notify) res();
    });
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => fail(new Error(`cannot start MCP server "${command}": ${e.message}`)));
    child.on("close", () => { for (const p of pending.values()) p.rej(new Error(`MCP server exited. ${err.trim().slice(0, 300)}`)); });
    child.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let m; try { m = JSON.parse(line); } catch { continue; }
        const p = pending.get(m.id);
        if (p) { pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); }
      }
    });
    (async () => {
      await send("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "widget", version: "1" } });
      await send("notifications/initialized", {}, true);
      const r = await send("tools/call", { name: tool, arguments: toolArgs });
      clearTimeout(timer); child.kill();
      if (r.isError) throw new Error("MCP tool returned an error: " + JSON.stringify(r.content).slice(0, 300));
      resolve((r.content ?? []).map((c) => c.text ?? JSON.stringify(c)).join("\n"));
    })().catch(fail);
  });
}

// Parse "mcp: <command and args> | <tool> | <json args>" or a plain shell command.
export function parseSource(text) {
  const t = text.trim();
  const m = /^mcp:\s*(.+)$/i.exec(t);
  if (!m) return { kind: "command", command: t };
  const [cmdline, tool, json] = m[1].split("|").map((s) => s.trim());
  if (!cmdline || !tool) throw new Error('MCP source format: mcp: <command args> | <tool> | <json args>');
  const [command, ...args] = cmdline.split(/\s+/);
  return { kind: "mcp", command, args, tool, arguments: json ? JSON.parse(json) : {} };
}
export const sourceText = (s) => (s?.kind === "mcp" ? `mcp: ${[s.command, ...s.args].join(" ")} | ${s.tool} | ${JSON.stringify(s.arguments)}` : s?.command ?? "");

// ---------- 2. judge (model reads data, writes items) ----------
const CONTRACT = `
OUTPUT CONTRACT (fixed by the program, not editable):
Reply with ONE JSON object and nothing else: {"items":[{"id":"short-unique","title":"one line","detail":"1-2 lines","tag":"optional short label","message":"optional text for Main","file":"optional path","content":"optional full new file text","url":"optional url or path"}]}
Use only what is in the data. Never invent facts. Use "message" only if an action sends to Main, "file"+"content" only if an action writes a file, "url" only if an action opens something.
Nothing you write is applied automatically; the person decides per item. If nothing qualifies, return {"items":[]}.`;

export async function judge(root, name, spec, data) {
  const dir = dirOf(root, name);
  const instr = await fs.readFile(path.join(dir, "instructions.md"), "utf8");
  const tmp = path.join(os.tmpdir(), `widget-${name}-${process.pid}.txt`);
  await fs.writeFile(tmp, data.length > 120000 ? data.slice(0, 120000) + "\n[truncated]" : data, { mode: 0o600 });
  const kinds = (spec.actions ?? []).map((a) => `${a.id}: ${actionNote(a)}`).join("; ");
  // The judge runs with --no-extensions, but still loads the ones that provide models (e.g. claude-bridge/...).
  const ext = (await providerExtensions()).flatMap((x) => ["-e", x]);
  const args = ["-p", "--no-session", "--no-tools", "--no-extensions", ...ext, "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-mcp",
    "--model", spec.model ?? DEFAULT_MODEL, "--thinking", spec.thinking ?? DEFAULT_THINKING,
    "--system-prompt", instr + `\n\nActions available to the person: ${kinds || "none"}.\n` + CONTRACT,
    `@${tmp}`, "Judge the attached data as the instructions say. Reply with the JSON object only."];
  try {
    let lastErr;
    for (let k = 0; k < 2; k++) { // one retry on a bad reply
      const r = await run("pi", args, { cwd: root, timeout: 100000 });
      if (r.code !== 0) throw new Error(`pi failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 500)}`);
      try { return normalize(onlyKnownIds(parseItems(r.stdout), spec, data), spec); } catch (e) { lastErr = e; }
    }
    throw lastErr;
  } finally { await fs.rm(tmp, { force: true }); }
}

// Extensions the judge loads despite --no-extensions, so a widget model can come from one (claude-bridge/...):
// Pi packages in your Pi settings whose code registers a model provider, plus WIDGET_PI_EXTENSIONS (paths split by ":").
let providerCache;
export async function providerExtensions() {
  if (providerCache) return providerCache;
  const found = [];
  const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  let settings = {}; try { settings = await readJson(path.join(agentDir, "settings.json")); } catch {}
  for (const p of settings?.packages ?? []) {
    const src = String(typeof p === "string" ? p : p?.source ?? "");
    let dir = null;
    if (/^[~./]/.test(src)) dir = path.resolve(src.replace(/^~(?=$|\/)/, os.homedir()));
    else if (src.startsWith("git:")) dir = path.join(agentDir, "git", src.slice(4).replace(/@[^/]*$/, ""));
    if (dir && existsSync(dir) && (await registersProvider(dir))) found.push(dir);
  }
  for (const x of (process.env.WIDGET_PI_EXTENSIONS || "").split(path.delimiter).filter(Boolean)) if (existsSync(x)) found.push(path.resolve(x));
  return (providerCache = [...new Set(found)]);
}
async function registersProvider(dir, depth = 0) {
  let entries = []; try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return false; }
  for (const e of entries) {
    if (/^(node_modules|\.git|tests?|dist|docs|examples)$/.test(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory() ? depth < 2 && (await registersProvider(p, depth + 1)) : /\.(ts|mjs|js)$/.test(e.name) && (await fs.readFile(p, "utf8")).includes("registerProvider(")) return true;
  }
  return false;
}

// widget.json "item_ids": "<key>" keeps only items whose id is the id of an entry in data[<key>],
// so the model cannot invent an item (or rename a duplicate) that an action would then write.
export function onlyKnownIds(items, spec, data) {
  const key = spec.item_ids;
  if (!key) return items;
  let ids = new Set();
  try { ids = new Set((JSON.parse(data)[key] ?? []).map((x) => String(x?.id))); } catch {}
  const seen = new Set();
  return items.filter((i) => ids.has(i.id) && !seen.has(i.id) && seen.add(i.id));
}

export function parseItems(text) {
  const s = text.indexOf("{"), e = text.lastIndexOf("}");
  if (s < 0 || e < s) throw new Error("model reply has no JSON: " + text.trim().slice(0, 200));
  const obj = JSON.parse(text.slice(s, e + 1));
  if (!Array.isArray(obj.items)) throw new Error('model JSON has no "items" array');
  return obj.items.filter((i) => i && i.title).map((i, n) => ({ ...i, id: String(i.id ?? n) }));
}

// Tag lowercase, unique ids. widget.json "order" (tags, in sort order) drops unknown tags and sorts;
// "max_per_tag" caps items per tag, e.g. {"done": 5}. Each item gets "since": when it first had its current tag.
export function normalize(items, spec = {}) {
  const seen = new Set();
  let out = items.map((i) => {
    let id = i.id, n = 2;
    while (seen.has(id)) id = `${i.id}-${n++}`;
    seen.add(id);
    const tag = i.tag ? String(i.tag).trim().toLowerCase() : i.tag;
    const old = (spec._prev ?? []).find((p) => p.id === id && p.tag === tag);
    return { ...i, id, tag, since: old?.since ?? i.since ?? new Date().toISOString() };
  });
  const order = spec.order;
  if (Array.isArray(order) && order.length) {
    out = out.filter((i) => order.includes(i.tag));
    out = out.map((i, n) => [i, n]).sort((a, b) => order.indexOf(a[0].tag) - order.indexOf(b[0].tag) || a[1] - b[1]).map((x) => x[0]);
  }
  // "max_age_hours": {"done": 12} drops items that kept the same tag for longer than that.
  const age = spec.max_age_hours ?? {}, now = Date.now();
  // expired items are remembered (spec._expired) so the model cannot bring them back under a new id
  // tombstones last 48 h, so a genuinely new task with the same title can return later
  const gone = (spec._expired ?? []).filter((g) => g.until > now), norm = (x) => String(x ?? "").trim().toLowerCase();
  out = out.filter((i) => {
    if (age[i.tag] != null && i.since && now - Date.parse(i.since) > age[i.tag] * 3600e3) { gone.push({ id: i.id, title: norm(i.title), tag: i.tag, until: now + 48 * 3600e3 }); return false; }
    // cleared.json (the panel's Clear button) hides items under any tag; expiry tombstones only the same tag
    return !gone.concat((spec._cleared ?? []).filter((g) => g.until > now)).some((g) => (g.anyTag || g.tag === i.tag) && (g.id === i.id || g.title === norm(i.title)));
  });
  if (spec._expired) spec._expired = gone.slice(-50);
  const cap = spec.max_per_tag ?? {};
  const count = {};
  return out.filter((i) => (count[i.tag] = (count[i.tag] ?? 0) + 1) <= (cap[i.tag] ?? Infinity));
}

// Hash of gathered data that ignores volatile fields, to skip the model when nothing changed.
function dataHash(data, extra = "") {
  let t = data;
  try { const o = JSON.parse(data); delete o.previousItems; delete o.at; t = JSON.stringify(o); } catch {}
  return crypto.createHash("sha1").update(t + "\0" + extra).digest("hex");
}

// ---------- refresh = gather + judge, writes state.json ----------
export async function refresh(root, name, { sample = false, main } = {}) {
  const spec = await loadSpec(root, name);
  const dir = dirOf(root, name);
  const file = path.join(dir, "state.json");
  let prev = null;
  try { prev = JSON.parse(await fs.readFile(file, "utf8")); } catch {}
  const state = { at: new Date().toISOString(), mode: sample ? "sample" : "live", status: "ok", items: [], error: null, hash: null };
  try {
    let data;
    if (sample) {
      const p = path.join(dir, "sample.json");
      if (!existsSync(p)) throw new Error(`No sample saved. Run /widget sample ${name} first.`);
      // Pipe the saved sample to the gather script so sample mode applies the same
      // dismissed/kept/memory filters as live mode.
      data = await gather(root, spec, main, await fs.readFile(p, "utf8"));
    } else data = await gather(root, spec, main);
    // instructions, model and tuning are part of the hash: editing them forces a new judgement.
    // Action record files (dismissed.md, kept.md, etc.) are also part of the hash so that
    // Dismiss/Keep actions in sample mode invalidate the cached judgement.
    const instr = await fs.readFile(path.join(dir, "instructions.md"), "utf8").catch(() => "");
    const records = [];
    for (const a of spec.actions || []) {
      if (!a.record) continue;
      try { records.push([a.record, await fs.readFile(path.join(root, a.record), "utf8")]); } catch {}
    }
    state.hash = dataHash(data, JSON.stringify([instr, spec.model, spec.thinking, spec.order, spec.max_per_tag, spec.actions, spec.item_ids, records]));
    const same = prev?.mode === state.mode;
    let cleared = [];
    try { cleared = JSON.parse(await fs.readFile(path.join(dir, "cleared.json"), "utf8")); } catch {}
    const sp = { ...spec, _cleared: cleared, _prev: same ? prev?.items ?? [] : [], _expired: same ? [...(prev?.expired ?? [])] : [] };
    if (prev?.status === "ok" && prev.mode === state.mode && prev.hash === state.hash) state.items = normalize(prev.items ?? [], sp); // nothing changed; age rules still apply
    else state.items = await judge(root, name, sp, data);
    state.expired = sp._expired;
  } catch (e) {
    // keep the last good list; show the error next to it
    state.status = "error"; state.error = String(e.message ?? e);
    if (prev?.mode === state.mode) { state.items = prev.items ?? []; state.hash = prev.hash ?? null; state.expired = prev.expired ?? []; }
  }
  await writeJson(file, state);
  return state;
}

export async function saveSample(root, name, main) {
  const spec = await loadSpec(root, name);
  const data = await gather(root, spec, main);
  await fs.writeFile(path.join(dirOf(root, name), "sample.json"), data);
  return data.length;
}

// ---------- create ----------
export const QUESTIONS = [
  { key: "source", q: 'Where does the data come from? (shell command, script, or "mcp: <cmd args> | <tool> | <json args>")' },
  { key: "judge", q: "What should the model judge about the data?" },
  { key: "model", q: "Which model? (small and fast by default)" },
  { key: "thinking", q: `Thinking level? (${THINKING.join(", ")})` },
  { key: "actions", q: "What can you do with each item? (comma list: message, write, open)" },
  { key: "refresh", q: "How often to refresh, in seconds? (0 = only when you press r)" },
];

// Model reads the description only: extracts what it says, suggests the rest.
export async function draft(root, name, description) {
  const sys = `You help configure a small dashboard widget. Read the person's description. Reply with ONE JSON object only:
{"source":{"given":bool,"value":"shell command or 'mcp: cmd args | tool | {json}'"},"judge":{"given":bool,"value":"what to judge"},"actions":{"given":bool,"value":"comma list from: message, write, open"},"refresh":{"given":bool,"value":"seconds as a number string"}}
given=true only if the description states it. If not stated, given=false and value is your best suggestion. Prefer simple shell commands (git, gh, ls, cat) as the source.`;
  const r = await run("pi", ["-p", "--no-session", "--no-tools", "--no-extensions", "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-mcp",
    "--model", DEFAULT_MODEL, "--thinking", "off", "--system-prompt", sys, `Widget name: ${name}\nDescription: ${description}`], { cwd: root, timeout: 90000 });
  const fallback = { source: { given: false, value: "git log --oneline -n 20" }, judge: { given: false, value: description }, actions: { given: false, value: "message, open" }, refresh: { given: false, value: "300" } };
  if (r.code !== 0) return { d: fallback, note: `Suggestions are generic: model call failed (${(r.stderr || r.stdout).trim().slice(0, 120)})` };
  try {
    const s = r.stdout.indexOf("{"), e = r.stdout.lastIndexOf("}");
    return { d: { ...fallback, ...JSON.parse(r.stdout.slice(s, e + 1)) } };
  } catch { return { d: fallback, note: "Suggestions are generic: model reply was not JSON" }; }
}

// ask(question, suggestion, given) -> string. If given, the description already said it: skip asking.
export async function createWidget(root, name, description, ask, say = () => {}) {
  checkName(name);
  const dir = dirOf(root, name);
  if (existsSync(path.join(dir, "widget.json"))) throw new Error(`Widget "${name}" exists: ${dir}`);
  const { d, note } = await draft(root, name, description);
  if (note) say(note);
  const ans = {};
  for (const { key, q } of QUESTIONS) {
    const g = d[key];
    if (g?.given && g.value) { ans[key] = String(g.value); say(`${key}: ${g.value}  (from your description)`); continue; }
    const sug = key === "model" ? DEFAULT_MODEL : key === "thinking" ? DEFAULT_THINKING : String(g?.value ?? "");
    const a = await ask(q, sug);
    if (a === undefined) throw new Error("cancelled, nothing saved");
    ans[key] = a.trim() || sug;
  }
  if (!THINKING.includes(ans.thinking)) throw new Error(`thinking must be one of: ${THINKING.join(", ")}`);
  const kinds = ans.actions.split(/[ ,]+/).filter(Boolean);
  for (const k of kinds) if (!ACTION_KINDS[k]) throw new Error(`unknown action "${k}". Use: ${Object.keys(ACTION_KINDS).join(", ")}`);
  const refreshSeconds = Number(ans.refresh);
  if (!Number.isFinite(refreshSeconds) || refreshSeconds < 0) throw new Error("refresh must be a number of seconds");
  const spec = {
    name, description, source: parseSource(ans.source), model: ans.model, thinking: ans.thinking,
    actions: kinds.map((k) => ({ id: k, kind: k, key: ACTION_KINDS[k].key, label: ACTION_KINDS[k].label })),
    refresh_seconds: refreshSeconds,
  };
  await fs.mkdir(dir, { recursive: true });
  await writeJson(path.join(dir, "widget.json"), spec);
  await fs.writeFile(path.join(dir, "instructions.md"),
    `# ${name}\n\nYou read data that code gathered. You fetch nothing.\n\n## Task\n${ans.judge}\n\n## Rules\n- Use only the data. Do not invent facts.\n- One item per thing worth the person's attention. Short titles.\n- Fill "message" / "file"+"content" / "url" only when an action needs it.\n`);
  return { dir, spec };
}

// ---------- herdr: panes ----------
const panePath = (root, name) => path.join(dirOf(root, name), ".pane.json");
async function readPane(root, name) { try { return await readJson(panePath(root, name)); } catch { return null; } }

async function herdrLs() {
  const r = await run("herdr-app", ["ls"]);
  if (r.code !== 0) throw new Error(`herdr-app ls failed. Is the Herdr app open? ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
  return JSON.parse(r.stdout);
}
const allTerminals = (ls) => ls.spaces.flatMap((s) => s.tabs.flatMap((t) => t.terminals.map((x) => ({ ...x, tab: t.id, space: s.id }))));

export function requireHerdr(env = process.env) {
  if (!env.HC_TERMINAL_ID) throw new Error("Not inside a Herdr app pane (HC_TERMINAL_ID is not set). Start pi in a Herdr pane. /widget --help works anywhere.");
  return env.HC_TERMINAL_ID;
}

export async function openWidget(root, name, { sample = false } = {}) {
  await loadSpec(root, name);
  const main = requireHerdr();
  const ls = await herdrLs();
  const terms = allTerminals(ls);
  const mine = terms.find((x) => x.terminal === main);
  if (!mine) throw new Error(`Main terminal ${main} not found in the Herdr window.`);
  const prev = await readPane(root, name);
  if (prev) {
    const f = await run("herdr-app", ["do", "pane.focus", JSON.stringify({ pane: prev.pane })]);
    if (f.code === 0 && !/error/i.test(f.stdout)) return { pane: prev.pane, reused: true };
    await fs.rm(panePath(root, name), { force: true });
  }
  const props = { name, root, dir: dirOf(root, name), kit: KIT, main, mode: sample ? "sample" : "live" };
  const r = await run("herdr-app", ["do", "pane.split", JSON.stringify({ direction: "right", pane: mine.pane, mod: "widget", props })]);
  let out; try { out = JSON.parse(r.stdout); } catch { out = {}; }
  if (r.code !== 0 || out.error || !out.pane) throw new Error(`pane.split failed: ${(out.error || r.stderr || r.stdout).toString().trim().slice(0, 300)}. Is the widget mod linked? Run: node widget-kit/widget.mjs install`);
  await writeJson(panePath(root, name), { pane: out.pane, main, at: new Date().toISOString() });
  return { pane: out.pane, reused: false };
}

export async function closeWidget(root, name) {
  await loadSpec(root, name);
  const prev = await readPane(root, name);
  if (!prev) throw new Error(`Widget "${name}" is not open (no pane saved).`);
  const r = await run("herdr-app", ["do", "pane.close", JSON.stringify({ pane: prev.pane })]);
  await fs.rm(panePath(root, name), { force: true });
  if (r.code !== 0) throw new Error(`pane.close failed (pane may be gone already): ${(r.stdout || r.stderr).trim().slice(0, 200)}`);
  return prev.pane;
}

// ---------- install: link the mod into the Herdr app ----------
/** Copy the widgets bundled with this package (widgets/<name>/) into the project's .agents/widgets/ folder. Never overwrites: a widget that already exists there, edited or not, is left alone. */
export async function seedWidgets(root) {
  const src = path.join(KIT, "widgets");
  let names = [];
  try { names = (await fs.readdir(src, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; }
  const added = [];
  for (const name of names) {
    const dest = dirOf(root, name);
    try { await fs.access(dest); continue; } catch { /* missing: copy it */ }
    await fs.mkdir(widgetsDir(root), { recursive: true });
    await fs.cp(path.join(src, name), dest, { recursive: true, errorOnExist: true, force: false });
    added.push(name);
  }
  return added;
}

export async function installMod() {
  const home = process.env.HERDR_APP_HOME || path.join(os.homedir(), ".config", "herdr-app");
  const dest = path.join(home, "mods", "widget");
  await fs.mkdir(path.dirname(dest), { recursive: true });
  const src = path.join(KIT, "mod");
  try { const cur = await fs.readlink(dest); if (cur === src) return { dest, already: true }; await fs.rm(dest); } catch (e) { if (e.code !== "ENOENT" && e.code !== "EINVAL") throw e; if (e.code === "EINVAL") throw new Error(`${dest} exists and is not a link. Move it first.`); }
  await fs.symlink(src, dest);
  return { dest, already: false };
}
