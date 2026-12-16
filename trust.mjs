// @ts-check
// A widget's widget.json and scripts are code that runs on your machine (the source command, an
// MCP server, cleanup.mjs). They run only after you trust that widget, and only while its code is
// unchanged: trust stores a hash of widget.json plus every script in the widget folder.
import { promises as fs } from "node:fs";
import path from "node:path";
import { dirOf, readJson, sha1, stateDir, writeJson, WIDGETS_REL } from "./util.mjs";
import { sourceText } from "./spec.mjs";

const trustFile = () => path.join(stateDir(), "trust.json");
/** Files that count as code. Data the widget writes (state.json, kept.md, ...) does not. */
const CODE = /\.(m?[jt]s|cjs|cts|mts|sh|bash|zsh|py|rb|pl|php|lua)$/i;
/** Data and runtime files; never part of the hash. */
const DATA = new Set(["state.json", "sample.json", "cleared.json", ".pane.json", ".dump.txt"]);

/** Files hashed for trust, relative to the widget folder, sorted. @param {string} dir */
export async function codeFiles(dir) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} d @param {number} depth */
  const walk = async (d, depth) => {
    for (const e of await fs.readdir(d, { withFileTypes: true })) {
      if (e.name === "node_modules" || e.name === ".git") continue;
      const p = path.join(d, e.name), rel = path.relative(dir, p);
      if (e.isDirectory()) { if (depth < 3) await walk(p, depth + 1); continue; }
      if (DATA.has(rel)) continue;
      let exec = false;
      try { exec = ((await fs.stat(p)).mode & 0o111) !== 0; } catch {}
      if (rel === "widget.json" || CODE.test(e.name) || exec || e.isSymbolicLink()) out.push(rel);
    }
  };
  await walk(dir, 0);
  return out.sort();
}

/** Hash of the widget's code. A symlink is hashed by its target path, not followed. @param {string} dir */
export async function codeHash(dir) {
  const parts = [];
  for (const rel of await codeFiles(dir)) {
    const p = path.join(dir, rel);
    const st = await fs.lstat(p);
    parts.push(rel, st.isSymbolicLink() ? "link:" + (await fs.readlink(p)) : sha1(await fs.readFile(p)));
  }
  return sha1(parts.join("\0"));
}

async function store() { try { return await readJson(trustFile()); } catch { return {}; } }
/** @param {string} root @param {string} name */
const keyOf = async (root, name) => { const d = dirOf(root, name); try { return await fs.realpath(d); } catch { return path.resolve(d); } };

/** @param {string} root @param {string} name @returns {Promise<"trusted" | "changed" | "new">} */
export async function trustStatus(root, name) {
  const rec = (await store())[await keyOf(root, name)];
  if (!rec) return "new";
  return rec.hash === (await codeHash(dirOf(root, name))) ? "trusted" : "changed";
}

/** Throws unless the widget's code is trusted and unchanged. @param {string} root @param {string} name */
export async function requireTrusted(root, name) {
  const s = await trustStatus(root, name);
  if (s === "trusted") return;
  throw new Error(s === "changed"
    ? `Widget "${name}" changed since you trusted it (widget.json or a script in ${WIDGETS_REL}/${name}/). Review it, then run /widget trust ${name}.`
    : `Widget "${name}" is not trusted yet: its source command or scripts would run on your machine. Review ${WIDGETS_REL}/${name}/, then run /widget trust ${name}.`);
}

/** Records the current code as trusted. @param {string} root @param {string} name */
export async function trustWidget(root, name) {
  const s = await store();
  s[await keyOf(root, name)] = { hash: await codeHash(dirOf(root, name)), at: new Date().toISOString() };
  await fs.mkdir(stateDir(), { recursive: true });
  await writeJson(trustFile(), s);
}

/** What trusting runs, for the confirmation. @param {string} root @param {import("./spec.mjs").Spec} spec */
export async function describeCode(root, spec) {
  const dir = dirOf(root, spec.name);
  const files = (await codeFiles(dir)).filter((f) => f !== "widget.json");
  const lines = [`Source (runs on every refresh): ${sourceText(spec.source)}`];
  if (files.length) lines.push(`Scripts in ${WIDGETS_REL}/${spec.name}/: ${files.join(", ")}`);
  if (files.includes("cleanup.mjs")) lines.push("cleanup.mjs runs when the panel closes.");
  for (const a of spec.actions ?? []) if (a.kind === "write") lines.push(`Action "${a.label}" may write ${a.file ?? `inside ${a.dir}/`}${a.record ? ` and ${a.record}` : ""} (you confirm each write).`);
  return lines.join("\n");
}
