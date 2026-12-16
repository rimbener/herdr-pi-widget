// @ts-check
// Core of /widget. Plain code. The model never fetches: it only reads gathered data.
import { spawn } from "node:child_process";
import { promises as fs, existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { KIT, WIDGETS_REL, checkName, dirOf, hcRun, readJson, readText, run, sha1, stateDir, widgetsDir, writeJson, writeTextAtomic } from "./util.mjs";
import { ACTION_KINDS, actionNote, loadSpec, parseSource, validateSpec } from "./spec.mjs";
import { describeCode, requireTrusted, trustStatus, trustWidget } from "./trust.mjs";
import { extensionsFor } from "./providers.mjs";
import { MAX } from "./actions.mjs";

export { KIT, WIDGETS_REL, checkName, dirOf, widgetsDir, run } from "./util.mjs";
export { ACTION_KINDS, RESERVED_KEYS, actionNote, loadSpec, parseSource, sourceText, splitArgs, validateSpec } from "./spec.mjs";
export { codeHash, describeCode, requireTrusted, trustStatus, trustWidget } from "./trust.mjs";
export { extensionsFor } from "./providers.mjs";
export { applyAction, planAction, resolveInProject } from "./actions.mjs";

/** @typedef {import("./spec.mjs").Spec} Spec */

export const DEFAULT_MODEL = "openrouter/~anthropic/claude-haiku-latest";
export const DEFAULT_THINKING = "off";
export const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export const HELP = `/widget: small panels beside Main in Herdr

  /widget                      list saved widgets (and bundled ones you can add)
  /widget add <name|all>       copy a bundled widget (memories, todos) into ${WIDGETS_REL}/
  /widget new <name> <text>    create a widget from a description (asks for what is missing)
  /widget trust <name>         allow a widget's source command and scripts to run (asks first)
  /widget open <name> [--sample]   show it beside Main, keep it there
  /widget close <name>         remove the panel
  /widget refresh <name> [--sample]  gather and judge once, now (no panel needed)
  /widget sample <name>        gather live data and save it as ${WIDGETS_REL}/<name>/sample.json
  /widget --help               this guide

Trust: widget.json and the scripts in a widget's folder are code that runs on your machine (the
source command, an MCP server, cleanup.mjs when the panel closes). Nothing runs until you trust the
widget with /widget trust, and a change to widget.json or a script needs trust again. Widgets you
add or create are trusted when you confirm. Trust does not cover scripts outside the widget folder
that a source command calls.

Gather scripts get env WIDGET_MAIN (the Main terminal, e.g. t4r), WIDGET_MAIN_SESSION (Main's current
session file, recorded by this extension in Main; empty until Main has run /reload or restarted with it;
WIDGET_MAIN_SESSION_WHY says why when it is empty), WIDGET_ROOT and WIDGET_STATE.

Files, per widget, in ${WIDGETS_REL}/<name>/:
  widget.json       settings: source, model, thinking, actions, refresh
  instructions.md   what the model judges and writes (edit it freely)
  sample.json       saved data, used by --sample. It is piped to the source command's stdin:
                    a script must print stdin as is when stdin is not empty, or --sample runs live.
  state.json        last judged result (written by refresh)

How it works:
  1. Code gathers data: a shell command, a script, or an MCP call
     ("mcp: <cmd args> | <tool> | <json args>", or "mcp: {"command":..,"args":[..],"tool":..,"arguments":{..}}").
  2. Model reads that data + instructions.md, writes items (JSON). It fetches nothing.
  3. The panel shows the items. Nothing is applied on its own.

Keys in the panel (also shown under the list):
  up/down      select item          r   refresh now (from sample if opened with --sample)
  space / e    expand               x   clear all (when "clear" is on)
  an action's key (m, w, o, ...), or enter for a "message" action: shows exactly what would be
  sent, written or opened. y or enter confirms, n or esc cancels. Nothing runs without that.
  A write action needs "file" (a fixed path) or "dir" (a folder the model may pick a file in;
  .git, .pi, .agents, node_modules and .env files are refused). Also: "field" (default "content"),
  "append": true, "one_line": true, "max_length": N, "record": "<path>" (appends the item's id
  there after the write). "item_ids": "<key>" drops any item whose id is not an id in data[<key>].
  An open action opens http/https links only; a project file is opened in its viewer or shown in Finder.

/widget never adds a turn to Main: it is a pi extension command, not a prompt.
Needs: Herdr app (herdr-app, hc on PATH) and pi on PATH. The panel mod links itself when pi starts.`;

// ---------- Main's session record ----------
// Where Main's pi records its session file, so gather scripts read Main and not the newest session on disk.
// Keyed by terminal AND pi's pid: a pi started from Main's shell inherits HC_TERMINAL_ID but has another
// pid, so it cannot overwrite Main's record. The reader trusts only the terminal's foreground pid.
const recordDir = () => stateDir();
const safe = (/** @type {unknown} */ x) => String(x).replace(/[^\w-]/g, "_");
/** @param {string} main @param {number | string} pid */
export const mainSessionRecord = (main, pid) => path.join(recordDir(), `main-${safe(main)}-${safe(pid)}.json`);
/** @param {number} pid */
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return /** @type {any} */ (e).code === "EPERM"; }
}
/** Removes records of pi processes that are gone (a crash or a closed terminal leaves them behind). */
export async function pruneSessionRecords() {
  let names = [];
  try { names = await fs.readdir(recordDir()); } catch { return; }
  for (const n of names) {
    const m = /^main-.+-(\d+)\.json$/.exec(n);
    if (m && !alive(Number(m[1]))) await fs.rm(path.join(recordDir(), n), { force: true });
  }
}
/** @param {string | undefined} main @param {string | undefined} sessionFile @param {string} cwd */
export async function recordMainSession(main, sessionFile, cwd, pid = process.pid) {
  if (!main || !sessionFile) return; // no file (--no-session): nothing a widget could read
  await fs.mkdir(recordDir(), { recursive: true });
  await pruneSessionRecords();
  await writeJson(mainSessionRecord(main, pid), { main, pid, sessionFile, cwd, at: new Date().toISOString() });
}
/** @param {string | undefined} main */
export async function forgetMainSession(main, pid = process.pid) {
  if (main) await fs.rm(mainSessionRecord(main, pid), { force: true });
}
/** -> { file, why }: why says what went wrong when file is "" (gather scripts can show it). @param {string | undefined} main */
async function mainSessionFile(main) {
  if (!main) return { file: "", why: "no Main terminal given" };
  const g = await hcRun(["get", main, "--json"]);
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

// ---------- listing ----------
/** Names of the widgets bundled with this package. */
export async function bundledWidgets() {
  try { return (await fs.readdir(path.join(KIT, "widgets"), { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort(); }
  catch { return []; }
}

/** @param {string} root */
export async function listWidgets(root) {
  const d = widgetsDir(root);
  const out = [];
  if (existsSync(d)) {
    for (const e of await fs.readdir(d, { withFileTypes: true })) {
      if (!e.isDirectory() || !existsSync(path.join(d, e.name, "widget.json"))) continue;
      let spec = {}, problem = "";
      try { spec = await readJson(path.join(d, e.name, "widget.json")); } catch (err) { problem = `widget.json: ${/** @type {Error} */ (err).message}`; }
      const pane = await readPane(root, e.name);
      out.push({ name: e.name, description: String(spec.description ?? ""), open: !!pane, sample: existsSync(path.join(d, e.name, "sample.json")), refresh: spec.refresh_seconds ?? 0, model: spec.model ?? DEFAULT_MODEL, trust: await trustStatus(root, e.name), problem });
    }
  }
  const have = new Set(out.map((w) => w.name));
  const addable = (await bundledWidgets()).filter((n) => !have.has(n));
  // widgets/ was the folder before .agents/widgets
  let legacy = [];
  try { legacy = (await fs.readdir(path.join(root, "widgets"), { withFileTypes: true })).filter((e) => e.isDirectory() && existsSync(path.join(root, "widgets", e.name, "widget.json"))).map((e) => e.name); } catch {}
  return { widgets: out, addable, legacy };
}
/** @param {Awaited<ReturnType<typeof listWidgets>>} list */
export function formatList({ widgets, addable, legacy }) {
  const lines = [];
  if (!widgets.length) lines.push(`No widgets in ${WIDGETS_REL}/ yet. Create one: /widget new <name> <description>`);
  for (const w of widgets) {
    const flag = w.trust === "trusted" ? "" : w.trust === "changed" ? "  ⚠ changed: /widget trust " + w.name : "  ⚠ not trusted: /widget trust " + w.name;
    lines.push(`${w.open ? "●" : "○"} ${w.name}  ${w.description.slice(0, 70)}  [${w.model}, ${w.refresh ? `every ${w.refresh}s` : "on r"}${w.sample ? ", sample saved" : ""}]${flag}${w.problem ? `  ⚠ ${w.problem}` : ""}`);
  }
  if (addable.length) lines.push(`Bundled, not added: ${addable.join(", ")}. /widget add <name> copies one into ${WIDGETS_REL}/.`);
  if (legacy.length) lines.push(`Old location: widgets/${legacy.join(", widgets/")} are not used any more. Move them to ${WIDGETS_REL}/ and update the paths in their widget.json.`);
  if (widgets.length) lines.push("● = open. /widget --help for the guide.");
  return lines.join("\n");
}

// ---------- 1. gather (plain code, no model) ----------
/** @param {string} root @param {Spec} spec @param {string | undefined} [main] */
export async function gather(root, spec, main = process.env.HC_TERMINAL_ID, input = "") {
  await requireTrusted(root, spec.name);
  const src = spec.source;
  if (src.kind === "mcp") return input ? input : mcpCall(root, src); // --sample never calls the live server
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, WIDGET_ROOT: root, WIDGET_STATE: path.join(dirOf(root, spec.name), "state.json"), ...(main ? { WIDGET_MAIN: main } : {}) };
  const ms = await mainSessionFile(main);
  env.WIDGET_MAIN_SESSION = ms.file; env.WIDGET_MAIN_SESSION_WHY = ms.why;
  const r = await run("/bin/sh", ["-c", src.command], { cwd: root, timeout: 60000, env, input });
  if (r.code !== 0) throw new Error(`source command failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 400)}`);
  return r.stdout;
}

/**
 * Minimal MCP stdio client: initialize, tools/call, exit. Requests the server sends us are
 * answered "not supported"; only responses (no "method") settle our own requests.
 * @param {string} root @param {{ command: string, args?: string[], tool: string, arguments?: Record<string, unknown> }} src
 * @returns {Promise<string>}
 */
export function mcpCall(root, { command, args = [], tool, arguments: toolArgs = {} }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: ["pipe", "pipe", "pipe"] });
    let buf = "", id = 0, err = "", settled = false;
    /** @type {Map<number, { res: (v: any) => void, rej: (e: Error) => void }>} */
    const pending = new Map();
    const finish = () => { settled = true; clearTimeout(timer); child.kill(); };
    const fail = (/** @type {Error} */ e) => {
      if (settled) return;
      finish();
      for (const p of pending.values()) p.rej(e);
      pending.clear();
      reject(e);
    };
    const timer = setTimeout(() => fail(new Error("MCP call timed out after 60s")), 60000);
    const write = (/** @type {object} */ msg) => { if (!settled && child.stdin.writable) child.stdin.write(JSON.stringify(msg) + "\n"); };
    /** @param {string} method @param {object} params @param {boolean} [notify] */
    const send = (method, params, notify) => new Promise((res, rej) => {
      /** @type {any} */
      const msg = { jsonrpc: "2.0", method, params };
      if (!notify) { msg.id = ++id; pending.set(msg.id, { res, rej }); }
      write(msg);
      if (notify) res(undefined);
    });
    child.stdin.on("error", (e) => fail(new Error(`MCP server "${command}" closed its input: ${e.message}. ${err.trim().slice(0, 300)}`)));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => fail(new Error(`cannot start MCP server "${command}": ${e.message}`)));
    child.on("close", () => fail(new Error(`MCP server exited. ${err.trim().slice(0, 300)}`)));
    child.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m?.method !== undefined) { // a request or notification from the server
          if (m.id !== undefined && m.id !== null) write({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not supported by this client" } });
          continue;
        }
        const p = pending.get(m?.id);
        if (p) { pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); }
      }
    });
    (async () => {
      await send("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "widget", version: "1" } });
      await send("notifications/initialized", {}, true);
      const r = await send("tools/call", { name: tool, arguments: toolArgs });
      if (r?.isError) throw new Error("MCP tool returned an error: " + JSON.stringify(r.content).slice(0, 300));
      const text = (r?.content ?? []).map((/** @type {any} */ c) => c.text ?? JSON.stringify(c)).join("\n");
      if (settled) return;
      finish();
      resolve(text);
    })().catch(fail);
  });
}

// ---------- 2. judge (model reads data, writes items) ----------
const CONTRACT = `
OUTPUT CONTRACT (fixed by the program, not editable):
Reply with ONE JSON object and nothing else: {"items":[{"id":"short-unique","title":"one line","detail":"1-2 lines","tag":"optional short label","message":"optional text for Main","file":"optional path","content":"optional full new file text","url":"optional url or path"}]}
All values are strings. Use only what is in the data. Never invent facts. Use "message" only if an action sends to Main, "file"+"content" only if an action writes a file, "url" only if an action opens something.
Nothing you write is applied automatically; the person sees it and decides per item. If nothing qualifies, return {"items":[]}.`;

/** @param {string} root @param {string} name @param {Spec} spec @param {string} data */
export async function judge(root, name, spec, data) {
  const dir = dirOf(root, name);
  const instr = await fs.readFile(path.join(dir, "instructions.md"), "utf8");
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "widget-"));
  const tmp = path.join(tmpDir, `${name}.txt`);
  await fs.writeFile(tmp, data.length > 120000 ? data.slice(0, 120000) + "\n[truncated]" : data, { mode: 0o600 });
  const kinds = (spec.actions ?? []).map((a) => `${a.id}: ${actionNote(a)}`).join("; ");
  const model = spec.model ?? DEFAULT_MODEL;
  const ext = (await extensionsFor(model, root)).flatMap((x) => ["-e", x]);
  const args = ["-p", "--no-session", "--no-tools", "--no-extensions", ...ext, "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-mcp",
    "--model", model, "--thinking", spec.thinking ?? DEFAULT_THINKING,
    "--system-prompt", instr + `\n\nActions available to the person: ${kinds || "none"}.\n` + CONTRACT,
    `@${tmp}`, "Judge the attached data as the instructions say. Reply with the JSON object only."];
  try {
    let lastErr;
    for (let k = 0; k < 2; k++) { // one retry on a bad reply
      const r = await run("pi", args, { cwd: root, timeout: 100000, env: judgeEnv() });
      if (r.code !== 0) throw new Error(`pi failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 500)}`);
      try { return normalize(onlyKnownIds(parseItems(r.stdout), spec, data), spec); } catch (e) { lastErr = e; }
    }
    throw lastErr;
  } finally { await fs.rm(tmpDir, { recursive: true, force: true }); }
}
/** The judge is not Main: it must not record itself as Main's session. */
function judgeEnv() { const env = { ...process.env }; delete env.HC_TERMINAL_ID; return env; }

/** widget.json "item_ids": "<key>" keeps only items whose id is the id of an entry in data[<key>],
 *  so the model cannot invent an item (or rename a duplicate) that an action would then write.
 *  @param {any[]} items @param {Spec} spec @param {string} data */
export function onlyKnownIds(items, spec, data) {
  const key = spec.item_ids;
  if (!key) return items;
  /** @type {Set<string>} */
  let ids = new Set();
  try { ids = new Set((JSON.parse(data)[key] ?? []).map((/** @type {any} */ x) => String(x?.id))); } catch {}
  const seen = new Set();
  return items.filter((i) => ids.has(i.id) && !seen.has(i.id) && seen.add(i.id));
}

/** Known fields and their caps. A field over its cap is truncated (title, detail, tag) or dropped (the rest: never half a file or link). */
const TRUNCATE = new Set(["title", "detail", "tag"]);
/** One model item, cleaned: string fields only, capped. null when it has no usable title. @param {unknown} raw @param {number} n */
export function cleanItem(raw, n) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const i = /** @type {Record<string, unknown>} */ (raw);
  const title = typeof i.title === "string" ? i.title.replace(/\s+/g, " ").trim() : "";
  if (!title) return null;
  /** @type {Record<string, string>} */
  const out = { id: typeof i.id === "string" || typeof i.id === "number" ? String(i.id).trim().slice(0, MAX.id) || String(n) : String(n), title: title.slice(0, MAX.title) };
  for (const [k, v] of Object.entries(i)) {
    if (k === "id" || k === "title") continue;
    const s = typeof v === "string" ? v : typeof v === "number" ? String(v) : null;
    if (s == null) continue;
    const cap = /** @type {Record<string, number>} */ (MAX)[k] ?? MAX.content;
    if (s.length <= cap) out[k] = s;
    else if (TRUNCATE.has(k)) out[k] = s.slice(0, cap - 1) + "…";
  }
  if (out.tag) out.tag = out.tag.replace(/\s+/g, " ");
  return out;
}

/** @param {string} text */
export function parseItems(text) {
  const s = text.indexOf("{"), e = text.lastIndexOf("}");
  if (s < 0 || e < s) throw new Error("model reply has no JSON: " + text.trim().slice(0, 200));
  const obj = JSON.parse(text.slice(s, e + 1));
  if (!Array.isArray(obj?.items)) throw new Error('model JSON has no "items" array');
  return obj.items.map(cleanItem).filter(Boolean);
}

/**
 * Tag lowercase, unique ids. widget.json "order" (tags, in sort order) drops unknown tags and sorts;
 * "max_per_tag" caps items per tag, e.g. {"done": 5}. Each item gets "since": when it first had its current tag.
 * @param {any[]} items @param {Partial<Spec>} [spec]
 */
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
  // Expired items are remembered (spec._expired) so the model cannot bring them back under a new id;
  // tombstones last 48 h, so a genuinely new task with the same title can return later.
  const age = spec.max_age_hours ?? {}, now = Date.now();
  const gone = (spec._expired ?? []).filter((g) => g.until > now), norm = (/** @type {unknown} */ x) => String(x ?? "").trim().toLowerCase();
  const cleared = (spec._cleared ?? []).filter((g) => g.until > now);
  out = out.filter((i) => {
    if (age[i.tag] != null && i.since && now - Date.parse(i.since) > age[i.tag] * 3600e3) { gone.push({ id: i.id, title: norm(i.title), tag: i.tag, until: now + 48 * 3600e3 }); return false; }
    // cleared.json (the panel's Clear button) hides items under any tag; expiry tombstones only the same tag
    return !gone.concat(cleared).some((g) => (g.anyTag || g.tag === i.tag) && (g.id === i.id || g.title === norm(i.title)));
  });
  if (spec._expired) spec._expired = gone.slice(-50);
  const cap = spec.max_per_tag ?? {};
  /** @type {Record<string, number>} */
  const count = {};
  return out.filter((i) => (count[i.tag] = (count[i.tag] ?? 0) + 1) <= (cap[i.tag] ?? Infinity));
}

/** Hash of gathered data that ignores volatile fields, to skip the model when nothing changed. @param {string} data */
function dataHash(data, extra = "") {
  let t = data;
  try { const o = JSON.parse(data); delete o.previousItems; delete o.at; t = JSON.stringify(o); } catch {}
  return sha1(t + "\0" + extra);
}

// ---------- refresh = gather + judge, writes state.json ----------
/** @param {string} root @param {string} name @param {{ sample?: boolean, main?: string }} [opts] */
export async function refresh(root, name, { sample = false, main } = {}) {
  const spec = await loadSpec(root, name);
  const dir = dirOf(root, name);
  const file = path.join(dir, "state.json");
  let prev = null;
  try { prev = JSON.parse(await fs.readFile(file, "utf8")); } catch {}
  /** @type {any} */
  const state = { at: new Date().toISOString(), mode: sample ? "sample" : "live", status: "ok", items: [], error: null, hash: null };
  try {
    let data;
    if (sample) {
      const p = path.join(dir, "sample.json");
      if (!existsSync(p)) throw new Error(`No sample saved. Run /widget sample ${name} first.`);
      // Pipe the saved sample to the gather script so sample mode applies the same filters as live mode.
      data = await gather(root, spec, main, await fs.readFile(p, "utf8"));
    } else data = await gather(root, spec, main);
    // instructions, model and tuning are part of the hash: editing them forces a new judgement.
    // Action record files (dismissed.md, kept.md, ...) too, so Dismiss/Keep in sample mode invalidate it.
    const instr = (await readText(path.join(dir, "instructions.md"))) ?? "";
    const records = [];
    for (const a of spec.actions || []) {
      if (!a.record) continue;
      records.push([a.record, (await readText(path.join(root, a.record)).catch(() => null)) ?? ""]);
    }
    state.hash = dataHash(data, JSON.stringify([instr, spec.model, spec.thinking, spec.order, spec.max_per_tag, spec.actions, spec.item_ids, records]));
    const same = prev?.mode === state.mode;
    let cleared = [];
    try { cleared = JSON.parse(await fs.readFile(path.join(dir, "cleared.json"), "utf8")); } catch {}
    const sp = { ...spec, _cleared: cleared, _prev: same ? prev?.items ?? [] : [], _expired: same ? [...(prev?.expired ?? [])] : [] };
    if (prev?.status === "ok" && same && prev.hash === state.hash) state.items = normalize(prev.items ?? [], sp); // nothing changed; age rules still apply
    else state.items = await judge(root, name, sp, data);
    state.expired = sp._expired;
  } catch (e) {
    // keep the last good list; show the error next to it
    state.status = "error"; state.error = String(/** @type {any} */ (e)?.message ?? e);
    if (prev?.mode === state.mode) { state.items = prev.items ?? []; state.hash = prev.hash ?? null; state.expired = prev.expired ?? []; }
  }
  await writeJson(file, state);
  return state;
}

/** @param {string} root @param {string} name @param {string | undefined} main */
export async function saveSample(root, name, main) {
  const spec = await loadSpec(root, name);
  const data = await gather(root, spec, main);
  await writeTextAtomic(path.join(dirOf(root, name), "sample.json"), data);
  return data.length;
}

/** Runs the widget's cleanup.mjs, if it has one (the panel calls this when it closes). @param {string} root @param {string} name */
export async function cleanup(root, name) {
  const script = path.join(dirOf(root, name), "cleanup.mjs");
  if (!existsSync(script)) return false;
  await loadSpec(root, name);
  await requireTrusted(root, name);
  const r = await run("node", [script], { cwd: root, timeout: 30000, env: { ...process.env, WIDGET_ROOT: root } });
  if (r.code !== 0) throw new Error(`cleanup.mjs failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  return true;
}

// ---------- create ----------
export const QUESTIONS = [
  { key: "source", q: 'Where does the data come from? (shell command, script, or "mcp: <cmd args> | <tool> | <json args>")' },
  { key: "judge", q: "What should the model judge about the data?" },
  { key: "model", q: "Which model? (small and fast by default)" },
  { key: "thinking", q: `Thinking level? (${THINKING.join(", ")})` },
  { key: "actions", q: "What can you do with each item? (comma list: message, write, open)" },
  { key: "dir", q: "Which project folder may the write action write files into? (e.g. docs)", when: (/** @type {Record<string, string>} */ a) => /\bwrite\b/.test(a.actions ?? "") },
  { key: "refresh", q: "How often to refresh, in seconds? (0 = only when you press r)" },
];

/** Model reads the description only: extracts what it says, suggests the rest. @param {string} root @param {string} name @param {string} description */
export async function draft(root, name, description) {
  const sys = `You help configure a small dashboard widget. Read the person's description. Reply with ONE JSON object only:
{"source":{"given":bool,"value":"shell command or 'mcp: cmd args | tool | {json}'"},"judge":{"given":bool,"value":"what to judge"},"actions":{"given":bool,"value":"comma list from: message, write, open"},"refresh":{"given":bool,"value":"seconds as a number string"}}
given=true only if the description states it. If not stated, given=false and value is your best suggestion. Prefer simple shell commands (git, gh, ls, cat) as the source.`;
  const fallback = { source: { given: false, value: "git log --oneline -n 20" }, judge: { given: false, value: description }, actions: { given: false, value: "message, open" }, refresh: { given: false, value: "300" } };
  let ext = [];
  try { ext = (await extensionsFor(DEFAULT_MODEL, root)).flatMap((x) => ["-e", x]); }
  catch (e) { return { d: fallback, note: `Suggestions are generic: ${/** @type {Error} */ (e).message}` }; }
  const r = await run("pi", ["-p", "--no-session", "--no-tools", "--no-extensions", ...ext, "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-mcp",
    "--model", DEFAULT_MODEL, "--thinking", "off", "--system-prompt", sys, `Widget name: ${name}\nDescription: ${description}`], { cwd: root, timeout: 90000, env: judgeEnv() });
  if (r.code !== 0) return { d: fallback, note: `Suggestions are generic: model call failed (${(r.stderr || r.stdout).trim().slice(0, 120)})` };
  try {
    const s = r.stdout.indexOf("{"), e = r.stdout.lastIndexOf("}");
    const got = JSON.parse(r.stdout.slice(s, e + 1));
    /** @type {any} */
    const d = { ...fallback };
    for (const k of Object.keys(fallback)) if (got?.[k] && typeof got[k].value === "string") d[k] = { given: got[k].given === true, value: got[k].value };
    return { d };
  } catch { return { d: fallback, note: "Suggestions are generic: model reply was not JSON" }; }
}

/**
 * ask(question, suggestion) -> answer, or undefined to cancel. A part the description already gave is not asked.
 * @param {string} root @param {string} name @param {string} description
 * @param {(q: string, sug: string) => Promise<string | undefined>} ask @param {(m: string) => void} [say]
 */
export async function createWidget(root, name, description, ask, say = () => {}) {
  checkName(name);
  const dir = dirOf(root, name);
  if (existsSync(path.join(dir, "widget.json"))) throw new Error(`Widget "${name}" exists: ${dir}`);
  const { d, note } = await draft(root, name, description);
  if (note) say(note);
  /** @type {Record<string, string>} */
  const ans = {};
  for (const { key, q, when } of QUESTIONS) {
    if (when && !when(ans)) continue;
    const g = /** @type {any} */ (d)[key];
    if (g?.given && g.value) { ans[key] = String(g.value); say(`${key}: ${g.value}  (from your description)`); continue; }
    const sug = key === "model" ? DEFAULT_MODEL : key === "thinking" ? DEFAULT_THINKING : String(g?.value ?? "");
    const a = await ask(q, sug);
    if (a === undefined) throw new Error("cancelled, nothing saved");
    ans[key] = a.trim() || sug;
  }
  if (!THINKING.includes(ans.thinking)) throw new Error(`thinking must be one of: ${THINKING.join(", ")}`);
  const kinds = ans.actions.split(/[ ,]+/).filter(Boolean);
  for (const k of kinds) if (!(k in ACTION_KINDS)) throw new Error(`unknown action "${k}". Use: ${Object.keys(ACTION_KINDS).join(", ")}`);
  const refreshSeconds = Number(ans.refresh);
  if (!Number.isFinite(refreshSeconds) || refreshSeconds < 0) throw new Error("refresh must be a number of seconds");
  if (kinds.includes("write")) {
    if (!ans.dir) throw new Error("a write action needs a folder to write into");
    const real = path.resolve(root, ans.dir), rel = path.relative(root, real);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`${ans.dir} is not a folder inside the project`);
    ans.dir = rel;
  }
  const spec = validateSpec({
    name, description, source: parseSource(ans.source), model: ans.model, thinking: ans.thinking,
    actions: kinds.map((k) => {
      const kind = /** @type {keyof typeof ACTION_KINDS} */ (k);
      return { id: kind, kind, key: ACTION_KINDS[kind].key, label: ACTION_KINDS[kind].label, ...(kind === "write" ? { dir: ans.dir } : {}) };
    }),
    refresh_seconds: refreshSeconds,
  });
  await fs.mkdir(dir, { recursive: true });
  await writeJson(path.join(dir, "widget.json"), spec);
  await fs.writeFile(path.join(dir, "instructions.md"),
    `# ${name}\n\nYou read data that code gathered. You fetch nothing.\n\n## Task\n${ans.judge}\n\n## Rules\n- Use only the data. Do not invent facts.\n- One item per thing worth the person's attention. Short titles.\n- Fill "message" / "file"+"content" / "url" only when an action needs it.\n`);
  return { dir, spec };
}

// ---------- bundled widgets ----------
/** Copies bundled widgets into <root>/.agents/widgets and trusts them. Never overwrites a widget that is there.
 *  @param {string} root @param {string[]} names @returns {Promise<{ added: string[], skipped: string[] }>} */
export async function addBundled(root, names) {
  const all = await bundledWidgets();
  const want = names.includes("all") ? all : names;
  for (const n of want) if (!all.includes(n)) throw new Error(`No bundled widget "${n}". Bundled: ${all.join(", ")}.`);
  const added = [], skipped = [];
  for (const name of want) {
    const dest = dirOf(root, name);
    if (existsSync(dest)) { skipped.push(name); continue; }
    await fs.mkdir(widgetsDir(root), { recursive: true });
    await fs.cp(path.join(KIT, "widgets", name), dest, { recursive: true, errorOnExist: true, force: false });
    await trustWidget(root, name);
    added.push(name);
  }
  return { added, skipped };
}

// ---------- herdr: panes ----------
/** @param {string} root @param {string} name */
const panePath = (root, name) => path.join(dirOf(root, name), ".pane.json");
/** @param {string} root @param {string} name */
async function readPane(root, name) { try { return await readJson(panePath(root, name)); } catch { return null; } }

/** Runs `herdr-app do <command> <json>`; ok only when it exits 0 and its JSON has no "error". @param {string} command @param {object} args */
export async function herdrDo(command, args) {
  const r = await run("herdr-app", ["do", command, JSON.stringify(args)]);
  /** @type {any} */
  let out = {};
  try { out = JSON.parse(r.stdout || "{}"); } catch { out = {}; }
  const error = r.code !== 0 || out?.error ? String(out?.error || r.stderr || r.stdout || `exit ${r.code}`).trim() : null;
  return { ok: !error, out, error };
}

async function herdrLs() {
  const r = await run("herdr-app", ["ls"]);
  if (r.code !== 0) throw new Error(`herdr-app ls failed. Is the Herdr app open? ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
  return JSON.parse(r.stdout);
}
/** @param {any} ls */
const allTerminals = (ls) => ls.spaces.flatMap((/** @type {any} */ s) => s.tabs.flatMap((/** @type {any} */ t) => t.terminals.map((/** @type {any} */ x) => ({ ...x, tab: t.id, space: s.id }))));

export function requireHerdr(env = process.env) {
  if (!env.HC_TERMINAL_ID) throw new Error("Not inside a Herdr app pane (HC_TERMINAL_ID is not set). Start pi in a Herdr pane. /widget --help works anywhere.");
  return env.HC_TERMINAL_ID;
}

/** @param {string} root @param {string} name @param {{ sample?: boolean }} [opts] */
export async function openWidget(root, name, { sample = false } = {}) {
  await loadSpec(root, name);
  await requireTrusted(root, name);
  const main = requireHerdr();
  const ls = await herdrLs();
  const mine = allTerminals(ls).find((/** @type {any} */ x) => x.terminal === main);
  if (!mine) throw new Error(`Main terminal ${main} not found in the Herdr window.`);
  const prev = await readPane(root, name);
  if (prev) {
    const f = await herdrDo("pane.focus", { pane: prev.pane });
    if (f.ok) return { pane: prev.pane, reused: true };
    await fs.rm(panePath(root, name), { force: true });
  }
  const props = { name, root, kit: KIT, main, mode: sample ? "sample" : "live", stateDir: stateDir() };
  const r = await herdrDo("pane.split", { direction: "right", pane: mine.pane, mod: "widget", props });
  if (!r.ok || !r.out?.pane) throw new Error(`pane.split failed: ${(r.error ?? "no pane returned").slice(0, 300)}. Is the widget mod linked? Run: node ${path.join(KIT, "widget.mjs")} install`);
  await writeJson(panePath(root, name), { pane: r.out.pane, main, at: new Date().toISOString() });
  return { pane: r.out.pane, reused: false };
}

/** @param {string} root @param {string} name */
export async function closeWidget(root, name) {
  await loadSpec(root, name);
  const prev = await readPane(root, name);
  if (!prev) throw new Error(`Widget "${name}" is not open (no pane saved).`);
  const r = await herdrDo("pane.close", { pane: prev.pane });
  await fs.rm(panePath(root, name), { force: true });
  if (!r.ok) throw new Error(`pane.close failed (pane may be gone already): ${(r.error ?? "").slice(0, 200)}`);
  return prev.pane;
}

// ---------- install: link the mod into the Herdr app ----------
export async function installMod() {
  const home = process.env.HERDR_APP_HOME || path.join(os.homedir(), ".config", "herdr-app");
  const dest = path.join(home, "mods", "widget");
  await fs.mkdir(path.dirname(dest), { recursive: true });
  const src = path.join(KIT, "mod");
  try {
    const cur = await fs.readlink(dest);
    if (cur === src) return { dest, already: true };
    await fs.rm(dest);
  } catch (e) {
    const code = /** @type {any} */ (e).code;
    if (code === "EINVAL") throw new Error(`${dest} exists and is not a link. Move it first.`);
    if (code !== "ENOENT") throw e;
  }
  await fs.symlink(src, dest);
  return { dest, already: false };
}

/** Text shown before trusting. @param {string} root @param {string} name */
export async function trustSummary(root, name) {
  const spec = await loadSpec(root, name);
  return `Trust widget "${name}"? Its code runs on your machine:\n${await describeCode(root, spec)}`;
}
