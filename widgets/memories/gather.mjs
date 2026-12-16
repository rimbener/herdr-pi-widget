#!/usr/bin/env node
// @ts-check
// Gather the prompts typed in Main for the memories widget.
// - Reads Main's own session (WIDGET_MAIN_SESSION, recorded by the widget extension in Main),
//   following only the current branch, like /agent does with getBranch().
// - Prompt ids are a hash of the text, so they stay the same across sessions and refreshes.
// - Drops prompts already dismissed (dismissed.md) or kept (kept.md; the Keep button records ids there).
// - Redacts secret-looking text before anything goes to the model.
// - Only reads files; writes nothing.
// - If stdin is not empty (--sample), filters that instead of reading the session.
import { promises as fs, existsSync, realpathSync } from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_PROMPT = 1200;
const HERE = ".agents/widgets/memories";

/** @param {string} t */
const lines = (t) => t.split("\n").map((l) => l.trim()).filter(Boolean);
/** @param {unknown} t */
const oneLine = (t) => String(t ?? "").replace(/\s+/g, " ").trim();
/** @param {string} text */
export const promptId = (text) => "p-" + crypto.createHash("sha1").update(oneLine(text)).digest("hex").slice(0, 12);

/** @param {string} p */
async function readText(p) {
  try { return await fs.readFile(p, "utf8"); } catch { return ""; }
}

/** Redact common secret shapes before data goes to a third-party model. @param {string} t */
export function redact(t) {
  return t
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted key]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, "[redacted jwt]")
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,})/g, "[redacted]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1[redacted]")
    .replace(/(:\/\/[^\s/:@]+:)[^\s/@]+@/g, "$1[redacted]@")
    .replace(/(\b[A-Za-z0-9_-]{0,30}(?:api[_-]?key|access[_-]?key|secret|token|passw(?:or)?d|passwd|private[_-]?key)[A-Za-z0-9_-]{0,30}["']?\s*[=:]\s*["']?)([^\s"',;}]{6,})/gi, (m0, k, v) => (/\d|[A-Z]/.test(v) ? k + "[redacted]" : m0));
}

/** @param {unknown} content */
function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((c) => c?.type === "text" && c.text).map((c) => c.text).join("\n");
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

/** @param {string} sessionFile */
export async function mainPrompts(sessionFile) {
  const raw = await readText(sessionFile);
  const entries = [];
  for (const l of raw.split("\n")) { if (!l) continue; try { entries.push(JSON.parse(l)); } catch {} }
  const prompts = [];
  for (const e of currentBranch(entries)) {
    if (e.type !== "message" || e.message?.role !== "user") continue;
    const text = textOf(e.message.content).trim();
    if (!text) continue;
    const safe = redact(text);
    prompts.push({
      id: promptId(text),
      text: safe.length > MAX_PROMPT ? safe.slice(0, MAX_PROMPT) + " [cut]" : safe,
      timestamp: e.timestamp,
    });
  }
  // the same prompt typed twice is one suggestion
  return [...new Map(prompts.map((p) => [p.id, p])).values()];
}

/** What filters a prompt out: already a memory, dismissed or kept. @param {string} root */
async function filters(root) {
  const dir = path.join(root, HERE);
  const currentMemories = await readText(path.join(root, "MEMORIES.md"));
  return {
    currentMemories,
    memoryLines: new Set(lines(currentMemories).map(oneLine)),
    dismissed: new Set(lines(await readText(path.join(dir, "dismissed.md")))),
    kept: new Set(lines(await readText(path.join(dir, "kept.md")))),
  };
}

async function main() {
  const stdin = process.stdin.isTTY ? "" : await new Promise((resolve) => {
    let b = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => (b += d)).on("end", () => resolve(b));
  });
  const root = process.env.WIDGET_ROOT || process.cwd();
  const f = await filters(root);
  /** @param {any} p */
  const keep = (p) => !f.dismissed.has(p.id) && !f.kept.has(p.id) && !f.memoryLines.has(oneLine(p.text));

  if (stdin.trim()) {
    // Sample mode: apply the same dismissed/kept/memory filters as live mode,
    // so actions like Dismiss and Keep change what the widget shows.
    try {
      const data = JSON.parse(stdin);
      const prompts = (data.prompts || []).map((/** @type {any} */ p) => ({ ...p, text: redact(String(p.text ?? "")) })).filter(keep);
      console.log(JSON.stringify({ ...data, currentMemories: f.currentMemories, prompts }, null, 2));
    } catch {
      process.stdout.write(stdin);
    }
    return;
  }

  const sessionFile = process.env.WIDGET_MAIN_SESSION || "";
  const all = sessionFile && existsSync(sessionFile) ? await mainPrompts(sessionFile) : [];
  console.log(JSON.stringify({
    main: process.env.WIDGET_MAIN ?? null,
    sessionFile: sessionFile ? path.basename(sessionFile) : null,
    note: sessionFile ? undefined : `Main's session is unknown (${process.env.WIDGET_MAIN_SESSION_WHY || "no WIDGET_MAIN_SESSION"}). Showing nothing.`,
    currentMemories: f.currentMemories,
    prompts: all.filter(keep),
  }, null, 2));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  main().catch((e) => {
    console.error(String(e?.message ?? e));
    process.exit(1);
  });
}
