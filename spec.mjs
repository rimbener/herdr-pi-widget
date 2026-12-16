// @ts-check
// widget.json: reading, checking, and the source syntax.
import path from "node:path";
import { existsSync } from "node:fs";
import { checkName, dirOf, readJson, WIDGETS_REL } from "./util.mjs";

/**
 * @typedef {{ id: string, kind: "message" | "write" | "open", key: string, label: string,
 *   file?: string, dir?: string, field?: string, append?: boolean, one_line?: boolean,
 *   max_length?: number, record?: string }} Action
 * @typedef {{ kind: "command", command: string } |
 *   { kind: "mcp", command: string, args: string[], tool: string, arguments: Record<string, unknown> }} Source
 * @typedef {{ name: string, description?: string, source: Source, model?: string, thinking?: string,
 *   actions?: Action[], refresh_seconds?: number, order?: string[], max_per_tag?: Record<string, number>,
 *   max_age_hours?: Record<string, number>, clear?: boolean, item_ids?: string, colors?: Record<string, string>,
 *   _prev?: any[], _expired?: any[], _cleared?: any[] }} Spec
 */

export const ACTION_KINDS = {
  message: { key: "m", label: "Send to Main", note: "item.message is typed into Main" },
  write: { key: "w", label: "Apply change", note: "item.file + item.content replace that file" },
  open: { key: "o", label: "Open", note: "item.url (an http/https link) is opened, or item.file is shown" },
};

/** Keys the panel uses itself: an action cannot take them. */
export const RESERVED_KEYS = ["up", "down", "j", "k", "home", "end", "r", "x", "e", "space", " ", "enter", "y", "n", "escape"];

/** What the model is told each action does. @param {Action} a */
export function actionNote(a) {
  if (a.kind === "write" && a.file) return `writes item.${a.field ?? "content"}${a.one_line ? " (as one line)" : ""}${a.max_length ? ` (at most ${a.max_length} characters)` : ""} to ${a.file}${a.append ? " (appended)" : ""}`;
  if (a.kind === "write" && a.dir) return `writes item.${a.field ?? "content"} to item.file, a path inside ${a.dir}/${a.append ? " (appended)" : ""}`;
  return ACTION_KINDS[a.kind]?.note ?? a.kind;
}

/** Throws on a widget.json the panel or the actions could not use safely. @param {any} spec @returns {Spec} */
export function validateSpec(spec) {
  const bad = (/** @type {string} */ m) => { throw new Error(`widget.json of "${spec?.name}": ${m}`); };
  if (!spec || typeof spec !== "object") bad("not a JSON object");
  const src = spec.source;
  if (!src || typeof src !== "object") bad("no source");
  if (src.kind === "command") { if (typeof src.command !== "string" || !src.command.trim()) bad("source.command is empty"); }
  else if (src.kind === "mcp") { if (typeof src.command !== "string" || typeof src.tool !== "string") bad("an mcp source needs command and tool"); }
  else bad(`unknown source kind "${src.kind}"`);
  const actions = spec.actions ?? [];
  if (!Array.isArray(actions)) bad("actions must be a list");
  const ids = new Set(), keys = new Set();
  for (const a of actions) {
    if (!a || typeof a.id !== "string" || !a.id) bad("every action needs an id");
    if (!ACTION_KINDS[a.kind]) bad(`action "${a.id}": unknown kind "${a.kind}"`);
    if (ids.has(a.id)) bad(`two actions have the id "${a.id}"`);
    ids.add(a.id);
    if (typeof a.key !== "string" || !/^[a-z0-9]$/i.test(a.key)) bad(`action "${a.id}": key must be one letter or digit`);
    if (RESERVED_KEYS.includes(a.key.toLowerCase())) bad(`action "${a.id}": key "${a.key}" is used by the panel (${RESERVED_KEYS.filter((k) => k.length === 1 && k !== " ").join(", ")} are taken)`);
    if (keys.has(a.key.toLowerCase())) bad(`two actions use the key "${a.key}"`);
    keys.add(a.key.toLowerCase());
    if (a.kind === "write") {
      if (!a.file && !a.dir) bad(`write action "${a.id}" needs "file" (a fixed path) or "dir" (the folder the model may write into)`);
      for (const k of ["file", "dir", "record", "field"]) if (a[k] != null && (typeof a[k] !== "string" || !a[k])) bad(`action "${a.id}": ${k} must be a non-empty string`);
      if (a.max_length != null && !(Number.isInteger(a.max_length) && a.max_length > 0)) bad(`action "${a.id}": max_length must be a positive whole number`);
    }
  }
  return spec;
}

/** @param {string} root @param {string} name @returns {Promise<Spec>} */
export async function loadSpec(root, name) {
  checkName(name);
  const p = path.join(dirOf(root, name), "widget.json");
  if (!existsSync(p)) throw new Error(`No widget "${name}" in ${WIDGETS_REL}/. Run /widget to list, /widget new ${name} <description> to create.`);
  return validateSpec({ ...(await readJson(p)), name }); // folder name is the id
}

// ---------- source syntax ----------

/** Splits a command line like a shell does for words: spaces separate, quotes group, backslash escapes. @param {string} s */
export function splitArgs(s) {
  const out = [];
  let cur = "", has = false, q = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q === "'") { if (c === "'") q = ""; else cur += c; continue; }
    if (q === '"') {
      if (c === '"') q = "";
      else if (c === "\\" && i + 1 < s.length && '"\\$`'.includes(s[i + 1])) cur += s[++i];
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') { q = c; has = true; continue; }
    if (c === "\\" && i + 1 < s.length) { cur += s[++i]; has = true; continue; }
    if (/\s/.test(c)) { if (has) out.push(cur); cur = ""; has = false; continue; }
    cur += c; has = true;
  }
  if (q) throw new Error("unclosed quote in the command");
  if (has) out.push(cur);
  return out;
}

/** Index of the first "|" outside quotes, from `from`. @param {string} s @param {number} from */
function unquotedBar(s, from) {
  let q = "";
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = ""; else if (c === "\\" && q === '"') i++; continue; }
    if (c === "'" || c === '"') q = c;
    else if (c === "\\") i++;
    else if (c === "|") return i;
  }
  return -1;
}

/**
 * Parses "mcp: <command and args> | <tool> | <json args>", "mcp: {json}" or a plain shell command.
 * The JSON args are everything after the second "|", so they may contain "|".
 * @param {string} text @returns {Source}
 */
export function parseSource(text) {
  const t = text.trim();
  const m = /^mcp:\s*([\s\S]+)$/i.exec(t);
  if (!m) return { kind: "command", command: t };
  const body = m[1].trim();
  if (body.startsWith("{")) {
    const o = JSON.parse(body);
    if (typeof o.command !== "string" || typeof o.tool !== "string") throw new Error('MCP source JSON needs "command" and "tool"');
    return { kind: "mcp", command: o.command, args: (o.args ?? []).map(String), tool: o.tool, arguments: o.arguments ?? {} };
  }
  const a = unquotedBar(body, 0);
  const b = a < 0 ? -1 : unquotedBar(body, a + 1);
  const cmdline = (a < 0 ? body : body.slice(0, a)).trim();
  const tool = (a < 0 ? "" : b < 0 ? body.slice(a + 1) : body.slice(a + 1, b)).trim();
  const json = b < 0 ? "" : body.slice(b + 1).trim();
  if (!cmdline || !tool) throw new Error("MCP source format: mcp: <command args> | <tool> | <json args>");
  const [command, ...args] = splitArgs(cmdline);
  /** @type {Record<string, unknown>} */
  let toolArgs = {};
  if (json) { try { toolArgs = JSON.parse(json); } catch (e) { throw new Error(`MCP tool arguments are not JSON: ${/** @type {Error} */ (e).message}`); } }
  return { kind: "mcp", command, args, tool, arguments: toolArgs };
}

/** @param {string} a */
const quoteArg = (a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`);
/** The text form parseSource reads back. @param {Source | undefined} s */
export const sourceText = (s) => (s?.kind === "mcp" ? `mcp: ${[s.command, ...s.args].map(quoteArg).join(" ")} | ${s.tool} | ${JSON.stringify(s.arguments)}` : s?.command ?? "");
