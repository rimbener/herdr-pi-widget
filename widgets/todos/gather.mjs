#!/usr/bin/env node
// @ts-check
// Gather Main's conversation for the todos widget: terminal status + the recent part of Main's session.
// - Reads Main's own session (WIDGET_MAIN_SESSION, recorded by the widget extension in Main), following
//   only the current branch. Without it, it guesses the newest session in Main's folder and says so.
// - Redacts secret-looking text before anything goes to the model.
// - If stdin is not empty (--sample), prints it as is.
import { spawn } from "node:child_process";
import { promises as fs, existsSync, realpathSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

/** @param {string} cmd @param {string[]} args @returns {Promise<{ code: number, stdout: string, stderr: string }>} */
function run(cmd, args) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => resolve({ code: -1, stdout, stderr: String(e.message) }));
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end();
  });
}
/** hc, also from ~/.local/bin when the Herdr app started us without it on PATH. @param {string[]} args */
async function hc(args) {
  const r = await run("hc", args);
  return r.code === -1 ? run(path.join(os.homedir(), ".local", "bin", "hc"), args) : r;
}

/** @param {string} cwd */
function sessionDirForCwd(cwd) {
  const encoded = cwd.replace(/^\//, "").replace(/\//g, "-");
  return path.join(os.homedir(), ".pi", "agent", "sessions", `--${encoded}--`);
}

/** Fallback only: session files of the folder, newest first. @param {string} cwd @param {number | undefined} pid */
async function guessSessionFiles(cwd, pid) {
  /** @type {string | null} */
  let dir = sessionDirForCwd(cwd);
  if (!existsSync(dir)) {
    dir = null;
    const root = path.join(os.homedir(), ".pi", "agent", "sessions");
    try {
      for (const d of await fs.readdir(root)) {
        const files = (await fs.readdir(path.join(root, d))).filter((n) => n.endsWith(".jsonl"));
        if (!files.length) continue;
        const head = (await fs.readFile(path.join(root, d, files[0]), "utf8").catch(() => "")).split("\n", 1)[0];
        try { if (JSON.parse(head).cwd === cwd) { dir = path.join(root, d); break; } } catch {}
      }
    } catch {}
  }
  if (!dir) return [];
  const files = [];
  for (const name of await fs.readdir(dir)) {
    if (!name.endsWith(".jsonl")) continue;
    const p = path.join(dir, name);
    files.push({ p, mtime: (await fs.stat(p)).mtimeMs });
  }
  files.sort((a, b) => b.mtime - a.mtime);
  // Files not written since Main's pi started cannot be its live session, unless nothing was written yet.
  // macOS ps has etime ([[dd-]hh:]mm:ss), not etimes
  const et = pid ? (await run("ps", ["-o", "etime=", "-p", String(pid)])).stdout.trim() : "";
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(et);
  const secs = m ? (+(m[1] ?? 0)) * 86400 + (+(m[2] ?? 0)) * 3600 + (+m[3]) * 60 + +m[4] : NaN;
  if (secs > 0) {
    const live = files.filter((f) => f.mtime >= Date.now() - secs * 1000 - 2000);
    if (live.length) return live;
  }
  return files;
}

/** Redact common secret shapes before data goes to a third-party model. @param {string} t */
export function redact(t) {
  return t.slice(0, 4000) // bound the work; callers cut to 1500 anyway
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted key]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, "[redacted jwt]")
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})/g, "[redacted]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1[redacted]")
    .replace(/(:\/\/[^\s/:@]+:)[^\s/@]+@/g, "$1[redacted]@")
    .replace(/(\b[A-Za-z0-9_-]{0,30}(?:api[_-]?key|access[_-]?key|secret|token|passw(?:or)?d|passwd|private[_-]?key)[A-Za-z0-9_-]{0,30}["']?\s*[=:]\s*["']?)([^\s"',;}]{6,})/gi, (m0, k, v) => (/\d|[A-Z]/.test(v) ? k + "[redacted]" : m0));
}

/** Visible text only. No thinking (private reasoning is not fact). Tool calls as names. @param {unknown} content */
function parts(content) {
  if (typeof content === "string") return { text: content, tools: [] };
  /** @type {string[]} */
  const texts = [], tools = [];
  for (const c of Array.isArray(content) ? content : []) {
    if (typeof c === "string") texts.push(c);
    else if (c?.type === "text" && c.text) texts.push(c.text);
    else if (c?.type === "toolCall" && c.name) tools.push(c.name);
  }
  return { text: texts.join("\n"), tools };
}

const FULL_READ_MAX = 64 * 1024 * 1024, TAIL_BYTES = 2 * 1024 * 1024, PROMPTS = 6, CAP_TEXT = 1500, CAP_ERR = 150;

/** Session entries. The whole file when it is not huge, so the branch can be followed to the root. @param {string} filePath */
async function readEntries(filePath) {
  const fh = await fs.open(filePath, "r");
  try {
    const { size } = await fh.stat();
    const start = size > FULL_READ_MAX ? size - TAIL_BYTES : 0;
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    let lines = buf.toString("utf8").split("\n");
    if (start > 0) lines = lines.slice(1); // first line may be cut
    const out = [];
    for (const l of lines) { if (!l) continue; try { out.push(JSON.parse(l)); } catch {} }
    return out;
  } finally { await fh.close(); }
}

/** Entries from the current leaf (the last entry, as SessionManager.open sets it) back to the root. @param {any[]} entries */
export function currentBranch(entries) {
  const byId = new Map(entries.filter((e) => e.id).map((e) => [e.id, e]));
  const out = [];
  let e = entries.findLast((x) => x.id);
  const seen = new Set();
  while (e && !seen.has(e.id)) {
    seen.add(e.id);
    out.push(e);
    e = e.parentId ? byId.get(e.parentId) : undefined;
  }
  return out.reverse();
}

/**
 * @typedef {{ role: "user" | "assistant", text: string, tools?: string[], at: string }
 *   | { role: "toolResult", tool: string, result: string, at: string, count?: number }} Msg
 */

/** The current branch from the PROMPTS-th last user prompt on, sized for the model. @param {any[]} entries @returns {Msg[]} */
export function recentMessages(entries) {
  /** @type {Msg[]} */
  const msgs = [];
  for (const e of currentBranch(entries)) {
    const m = e.message;
    if (e.type !== "message" || !m?.role) continue;
    const { text, tools } = parts(m.content);
    if (m.role === "user") msgs.push({ role: "user", text: redact(text).slice(0, CAP_TEXT), at: e.timestamp });
    else if (m.role === "assistant") {
      if (!text && !tools.length) continue;
      msgs.push({ role: "assistant", text: redact(text).slice(0, CAP_TEXT), tools: tools.length ? tools : undefined, at: e.timestamp });
    } else if (m.role === "toolResult") {
      const failed = m.isError === true;
      msgs.push({ role: "toolResult", tool: m.toolName, result: failed ? "error: " + redact(text).slice(0, CAP_ERR) : "ok", at: e.timestamp });
    }
  }
  const users = msgs.map((x, i) => (x.role === "user" ? i : -1)).filter((i) => i >= 0);
  const from = users.length > PROMPTS ? users[users.length - PROMPTS] : 0;
  // collapse runs of ok tool results into one count
  /** @type {Msg[]} */
  const out = [];
  for (const x of msgs.slice(from)) {
    const last = out[out.length - 1];
    if (x.role === "toolResult" && x.result === "ok" && last?.role === "toolResult" && last.result === "ok") last.count = (last.count ?? 1) + 1;
    else out.push(x);
  }
  // size budget: shorten old assistant text first, then drop the oldest entries
  const size = () => JSON.stringify(out).length;
  for (let i = 0; i < out.length - 10 && size() > 60000; i++) { const x = out[i]; if (x.role !== "toolResult" && x.text) x.text = x.text.slice(0, 400); }
  while (out.length > 12 && size() > 60000) out.shift();
  return out;
}

async function previousItems() {
  try {
    const st = JSON.parse(await fs.readFile(process.env.WIDGET_STATE ?? "", "utf8"));
    if (st.mode !== "live") return [];
    return (st.items ?? []).map((/** @type {any} */ i) => ({ id: i.id, title: i.title, tag: i.tag }));
  } catch { return []; }
}

// Sample mode: /widget pipes sample.json to stdin. Pass it through, no live calls.
async function stdinText() {
  if (process.stdin.isTTY) return "";
  return await new Promise((resolve) => {
    let t = ""; const timer = setTimeout(() => { process.stdin.destroy(); resolve(t); }, 1500);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => (t += d));
    process.stdin.on("end", () => { clearTimeout(timer); resolve(t); });
    process.stdin.on("error", () => { clearTimeout(timer); resolve(t); });
  });
}

/** @param {string} error */
function fail(error) {
  console.error(JSON.stringify({ error, conversations: [] }));
  process.exit(1);
}

async function main() {
  const piped = (await stdinText()).trim();
  if (piped) { console.log(piped); return; }

  // Only Main: the terminal this widget sits beside (WIDGET_MAIN, set by /widget).
  const main = process.env.WIDGET_MAIN || process.env.HC_TERMINAL_ID;
  if (!main) return fail("WIDGET_MAIN is not set: run through /widget inside a Herdr pane");
  const ls = await hc(["ls", "--json"]);
  if (ls.code !== 0) return fail(`hc ls failed: ${(ls.stderr || ls.stdout).trim()}`);
  let terminals = [];
  try { terminals = JSON.parse(ls.stdout).terminals ?? []; } catch (e) { return fail(`hc ls output is not JSON: ${/** @type {Error} */ (e).message}`); }
  terminals = terminals.filter((/** @type {any} */ t) => t.address === main);

  const conversations = [];
  for (const t of terminals) {
    const g = await hc(["get", t.address, "--json"]);
    let info = {};
    try { info = JSON.parse(g.stdout); } catch {}

    const warnings = [];
    const cwd = info.foreground?.cwd || info.cwd || t.cwd;
    /** @type {string | null} */
    let sessionPath = null;
    const recorded = process.env.WIDGET_MAIN_SESSION || "";
    if (recorded && existsSync(recorded)) sessionPath = recorded;
    else {
      // No record from Main's pi: guess the newest session of its folder, and say it is a guess.
      warnings.push(`Main's session is unknown (${process.env.WIDGET_MAIN_SESSION_WHY || "not recorded"}); guessed the newest session in ${cwd}`);
      if (g.code !== 0 || !info.foreground?.cwd) warnings.push("hc get gave no foreground cwd; session may be wrong");
      if (cwd === os.homedir()) warnings.push("cwd is the home folder; session may be wrong");
      const files = await guessSessionFiles(cwd, info.foreground?.pid);
      if (!files.length) warnings.push(`no session files found for ${cwd}`);
      if (files.length > 1 && Date.now() - files[1].mtime < 300000) warnings.push("another session in this folder was active within 5 minutes; tasks may be mixed up");
      sessionPath = files[0]?.p ?? null;
    }
    const tail = sessionPath ? recentMessages(await readEntries(sessionPath)) : [];

    conversations.push({
      address: t.address,
      title: info.title || t.where || t.address,
      where: info.labels?.where || t.where,
      cwd,
      status: info.status?.state || t.status,
      statusSince: info.status_ms,
      app: info.status?.app || t.agent,
      sessionFile: sessionPath ? path.basename(sessionPath) : null,
      warnings: warnings.length ? warnings : undefined,
      recentMessages: tail,
    });
  }

  // No timestamp of "now" here: the widget skips the model when this output is unchanged.
  const previous = await previousItems();
  console.log(JSON.stringify({ count: conversations.length, previousItems: previous, conversations }, null, 2));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  main().catch((e) => fail(String(e?.message ?? e)));
}
