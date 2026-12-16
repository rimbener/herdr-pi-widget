// @ts-check
// Actions on one item: plan (what exactly would happen, shown to the person) and apply (do it).
// The panel shows the plan's preview and applies only after the person confirms; apply recomputes
// the plan and refuses if it differs from the one that was shown (token).
import { promises as fs, existsSync } from "node:fs";
import path from "node:path";
import { appendLine, dirOf, hcRun, readText, run, sha1, writeTextAtomic } from "./util.mjs";
import { loadSpec } from "./spec.mjs";
import { requireTrusted } from "./trust.mjs";

export const MAX = { title: 300, detail: 1000, tag: 40, id: 120, message: 8000, file: 500, url: 2000, content: 500000 };
/** Folders the model may never pick as a write target (code that runs, tool config, secrets). */
const DENY_SEGMENTS = new Set([".git", ".pi", ".agents", ".claude", ".github", ".vscode", ".idea", "node_modules"]);
/** Files `open` shows in their viewer; anything else is only revealed in Finder (never run). */
const VIEWABLE = /\.(md|markdown|txt|log|csv|tsv|json|jsonl|yaml|yml|toml|png|jpe?g|gif|webp|heic|pdf)$/i;

/** @param {string} root @param {string} p */
const inside = (root, p) => { const r = path.relative(root, p); return r !== "" && !r.startsWith("..") && !path.isAbsolute(r); };

/** Real path of p, following symlinks, also for a file that does not exist yet (its nearest existing folder is resolved). @param {string} p */
async function realish(p) {
  let cur = p; const rest = [];
  for (;;) {
    try { return path.join(await fs.realpath(cur), ...rest.reverse()); }
    catch (e) {
      if (/** @type {any} */ (e).code !== "ENOENT") throw e;
      const up = path.dirname(cur);
      if (up === cur) return p;
      rest.push(path.basename(cur)); cur = up;
    }
  }
}

/**
 * Resolves a write/open target and checks it stays in the project after symlinks are followed.
 * `modelChosen`: the path came from the model, so tool and code folders are refused too.
 * `within`: a project folder the path must be inside (a write action's "dir").
 * @param {string} root @param {unknown} file @param {{ modelChosen?: boolean, within?: string }} [opts]
 */
export async function resolveInProject(root, file, { modelChosen = false, within } = {}) {
  if (typeof file !== "string" || !file.trim() || file.includes("\0") || file.length > MAX.file) throw new Error("the item has no usable file path");
  const realRoot = await fs.realpath(root);
  const real = await realish(path.resolve(root, file));
  if (!inside(realRoot, real)) throw new Error(`${file} is outside the project`);
  const rel = path.relative(realRoot, real);
  if (within) {
    const w = await realish(path.resolve(root, within));
    if (!inside(w, real)) throw new Error(`${file} is not inside ${within}/`);
  }
  if (modelChosen) {
    const segs = rel.split(path.sep);
    const hit = segs.find((s) => DENY_SEGMENTS.has(s));
    if (hit) throw new Error(`the model may not write inside ${hit}/`);
    if (/^\.env/.test(segs[segs.length - 1])) throw new Error("the model may not write .env files");
  }
  try { if ((await fs.stat(real)).isDirectory()) throw new Error(`${rel} is a folder`); } catch (e) { if (/** @type {any} */ (e).code !== "ENOENT") throw e; }
  return { abs: real, rel };
}

/** Text that is safe to paste into a terminal: no escape or control characters except newline and tab. @param {string} t */
export const terminalSafe = (t) => t.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f\u0080-\u009f]/g, "");

/** @param {string} t */
const lineCount = (t) => (t ? t.split("\n").length - (t.endsWith("\n") ? 1 : 0) : 0);

/**
 * @typedef {{ kind: "message", action: string, item: string, label: string, main: string, text: string }
 *   | { kind: "write", action: string, item: string, label: string, file: string, append: boolean, text: string, base: string | null, record: string | null }
 *   | { kind: "open", action: string, item: string, label: string, target: string, how: "url" | "view" | "reveal" }} Plan
 */

/** @param {string} root @param {string} name */
async function readState(root, name) {
  const t = await readText(path.join(dirOf(root, name), "state.json"));
  if (t == null) throw new Error("no items yet: refresh first");
  return JSON.parse(t);
}

/**
 * @param {string} root @param {string} name @param {string} actionId @param {string} itemId
 * @param {{ main?: string }} [opts]
 * @returns {Promise<{ plan: Plan, preview: string, token: string }>}
 */
export async function planAction(root, name, actionId, itemId, { main } = {}) {
  const spec = await loadSpec(root, name);
  await requireTrusted(root, name);
  const action = (spec.actions ?? []).find((a) => a.id === actionId);
  if (!action) throw new Error(`no action "${actionId}" in widget.json`);
  const item = ((await readState(root, name)).items ?? []).find((/** @type {any} */ i) => String(i.id) === itemId);
  if (!item) throw new Error("that item is gone: the list changed. Look again.");
  const base = { action: action.id, item: String(item.id), label: action.label };
  /** @type {Plan} */
  let plan;
  let preview;

  if (action.kind === "message") {
    if (!main) throw new Error("no Main terminal known for this panel");
    if (typeof item.message !== "string" || !item.message.trim()) throw new Error("this item has no message");
    const text = terminalSafe(item.message).trim();
    if (text.length > MAX.message) throw new Error(`the message is longer than ${MAX.message} characters`);
    plan = { kind: "message", ...base, main, text };
    preview = `${action.label}: type this into Main (${main}) and press Enter:\n\n${text}`;
  } else if (action.kind === "write") {
    const target = action.file ?? item.file;
    const { abs, rel } = await resolveInProject(root, target, action.file ? {} : { modelChosen: true, within: action.dir });
    const field = action.field ?? "content";
    let content = item[field];
    if (typeof content === "number") content = String(content);
    if (typeof content !== "string") throw new Error(`this item has no ${field}`);
    if (action.one_line) content = content.replace(/\s+/g, " ").trim();
    if (!content.trim()) throw new Error(`this item has an empty ${field}`);
    if (action.max_length && content.length > action.max_length) throw new Error(`the ${field} is ${content.length} characters; this action takes at most ${action.max_length}. Dismiss it or refresh.`);
    if (content.length > MAX.content) throw new Error("the content is too large");
    const append = action.append === true;
    const cur = append ? null : await readText(abs);
    const record = action.record ? (await resolveInProject(root, action.record)).rel : null;
    plan = { kind: "write", ...base, file: rel, append, text: content, base: cur == null ? null : sha1(cur), record };
    const what = append ? `append ${lineCount(content) || 1} line${lineCount(content) > 1 ? "s" : ""} to ${rel}` : cur == null ? `create ${rel}` : `replace all of ${rel} (${lineCount(cur)} lines now, ${lineCount(content)} after)`;
    preview = `${action.label}: ${what}:\n\n${content}${record ? `\n\n(and record the item id in ${record})` : ""}`;
  } else {
    const url = typeof item.url === "string" ? item.url.trim() : "";
    if (url && /^[a-z][a-z0-9+.-]*:/i.test(url)) {
      let u;
      try { u = new URL(url); } catch { throw new Error("the item's url is not a valid link"); }
      if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`only http and https links open (this one is ${u.protocol})`);
      plan = { kind: "open", ...base, target: u.href, how: "url" };
      preview = `${action.label}: open this link in the browser:\n\n${u.href}`;
    } else {
      const f = url || item.file;
      if (!f) throw new Error("this item has nothing to open");
      const { rel } = await resolveInProject(root, f);
      if (!existsSync(path.join(root, rel))) throw new Error(`${rel} does not exist`);
      const how = VIEWABLE.test(rel) ? "view" : "reveal";
      plan = { kind: "open", ...base, target: rel, how };
      preview = how === "view" ? `${action.label}: open ${rel} in its viewer` : `${action.label}: show ${rel} in Finder (it is not opened or run)`;
    }
  }
  return { plan, preview, token: sha1(JSON.stringify(plan)) };
}

/**
 * Applies an action after the person confirmed the preview with this token.
 * @param {string} root @param {string} name @param {string} actionId @param {string} itemId
 * @param {{ main?: string, token: string }} opts
 * @returns {Promise<string>} what was done, for the panel
 */
export async function applyAction(root, name, actionId, itemId, { main, token }) {
  const { plan, token: now } = await planAction(root, name, actionId, itemId, { main });
  if (!token || token !== now) throw new Error("this changed since you looked at it. Look again.");
  if (plan.kind === "message") {
    const r = await hcRun(["send", plan.main, plan.text], 30000);
    if (r.code !== 0) throw new Error(`hc send failed: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
    return `Sent to Main: ${plan.text.slice(0, 60)}`;
  }
  if (plan.kind === "open") {
    const r = plan.how === "url" ? await run("open", [plan.target]) : await run("open", plan.how === "reveal" ? ["-R", path.join(root, plan.target)] : [path.join(root, plan.target)]);
    if (r.code !== 0) throw new Error(`open failed: ${(r.stderr || r.stdout).trim().slice(0, 200)}`);
    return `Opened ${plan.target}`;
  }
  const { abs } = await resolveInProject(root, plan.file);
  const cur = await readText(abs);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await writeTextAtomic(abs, plan.append ? appendLine(cur, plan.text) : plan.text);
  if (plan.record) {
    // the id is recorded after the write; if that fails, the write is undone so the two never disagree
    const rec = (await resolveInProject(root, plan.record)).abs;
    try { await fs.mkdir(path.dirname(rec), { recursive: true }); await writeTextAtomic(rec, appendLine(await readText(rec), plan.item)); }
    catch (e) {
      if (cur == null) await fs.rm(abs, { force: true }); else await writeTextAtomic(abs, cur);
      throw new Error(`could not record the item in ${plan.record}, so nothing was written: ${/** @type {Error} */ (e).message}`);
    }
  }
  return `${plan.label}: wrote ${plan.file}${plan.append ? `: ${plan.text.slice(0, 60)}` : ""}`;
}
