#!/usr/bin/env node
// Gather the prompts typed in Main for the memories widget.
// - Reads Main's own session (WIDGET_MAIN_SESSION, recorded by the widget extension in Main),
//   following only the current branch, like /agent does with getBranch().
// - Prompt ids are a hash of the text, so they stay the same across sessions and refreshes.
// - Drops prompts already dismissed (dismissed.md) or kept (kept.md; the Keep button records ids there).
// - Only reads files; writes nothing.
// - If stdin is not empty (--sample), prints it as is.
import { promises as fs, existsSync } from "node:fs";
import crypto from "node:crypto";
import path from "node:path";

const MAX_PROMPT = 1200;

const lines = (t) => t.split("\n").map((l) => l.trim()).filter(Boolean);
const oneLine = (t) => String(t ?? "").replace(/\s+/g, " ").trim();
export const promptId = (text) => "p-" + crypto.createHash("sha1").update(oneLine(text)).digest("hex").slice(0, 12);

async function readText(p) {
  try { return await fs.readFile(p, "utf8"); } catch { return ""; }
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((c) => c?.type === "text" && c.text).map((c) => c.text).join("\n");
}

// Entries from the current leaf (the last entry, as SessionManager.open sets it) back to the root.
function currentBranch(entries) {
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

async function mainPrompts(sessionFile) {
  const raw = await readText(sessionFile);
  const entries = [];
  for (const l of raw.split("\n")) { if (!l) continue; try { entries.push(JSON.parse(l)); } catch {} }
  const prompts = [];
  for (const e of currentBranch(entries)) {
    if (e.type !== "message" || e.message?.role !== "user") continue;
    const text = textOf(e.message.content).trim();
    if (!text) continue;
    prompts.push({
      id: promptId(text),
      text: text.length > MAX_PROMPT ? text.slice(0, MAX_PROMPT) + " [cut]" : text,
      timestamp: e.timestamp,
    });
  }
  // the same prompt typed twice is one suggestion
  return [...new Map(prompts.map((p) => [p.id, p])).values()];
}

async function main() {
  const stdin = process.stdin.isTTY ? "" : await new Promise((resolve) => {
    let b = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => (b += d)).on("end", () => resolve(b));
  });
  if (stdin.trim()) {
    // Sample mode: apply the same dismissed/kept/memory filters as live mode,
    // so actions like Dismiss and Keep change what the widget shows.
    try {
      const data = JSON.parse(stdin);
      const root = process.env.WIDGET_ROOT || process.cwd();
      const dir = path.join(root, "widgets", "memories");
      const currentMemories = await readText(path.join(root, "MEMORIES.md"));
      const memoryLines = new Set(lines(currentMemories).map(oneLine));
      const dismissed = new Set(lines(await readText(path.join(dir, "dismissed.md"))));
      const kept = new Set(lines(await readText(path.join(dir, "kept.md"))));
      const prompts = (data.prompts || []).filter((p) => !dismissed.has(p.id) && !kept.has(p.id) && !memoryLines.has(oneLine(p.text)));
      console.log(JSON.stringify({ ...data, currentMemories, prompts }, null, 2));
    } catch {
      process.stdout.write(stdin);
    }
    return;
  }

  const root = process.env.WIDGET_ROOT || process.cwd();
  const dir = path.join(root, "widgets", "memories");
  const sessionFile = process.env.WIDGET_MAIN_SESSION || "";

  const currentMemories = await readText(path.join(root, "MEMORIES.md"));
  const memoryLines = new Set(lines(currentMemories).map(oneLine));
  const dismissed = new Set(lines(await readText(path.join(dir, "dismissed.md"))));
  const kept = new Set(lines(await readText(path.join(dir, "kept.md"))));

  const all = sessionFile && existsSync(sessionFile) ? await mainPrompts(sessionFile) : [];
  const prompts = all.filter((p) => !dismissed.has(p.id) && !kept.has(p.id) && !memoryLines.has(oneLine(p.text)));

  console.log(JSON.stringify({
    main: process.env.WIDGET_MAIN ?? null,
    sessionFile: sessionFile ? path.basename(sessionFile) : null,
    note: sessionFile ? undefined : `Main's session is unknown (${process.env.WIDGET_MAIN_SESSION_WHY || "no WIDGET_MAIN_SESSION"}). Showing nothing.`,
    currentMemories,
    prompts,
  }, null, 2));
}

main().catch((e) => {
  console.error(String(e?.message ?? e));
  process.exit(1);
});
