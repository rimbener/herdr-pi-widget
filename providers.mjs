// @ts-check
// The judge runs `pi -p --no-extensions`. A model from an extension (claude-bridge/...) then needs
// exactly that one extension, loaded with -e. This finds it by asking pi itself (--list-models),
// first with no extension, then with each installed package that registers a provider, and loads
// only the package that really provides the model. WIDGET_PI_EXTENSIONS (paths split by ":")
// replaces the search.
import { promises as fs, existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { readJson, run, stateDir, writeJson } from "./util.mjs";

const agentDir = () => process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const cacheFile = () => path.join(stateDir(), "providers.json");
const CACHE_MS = 24 * 3600e3;

/**
 * Folder of one package source from a settings file. `scope` "user" is ~/.pi/agent/settings.json,
 * "project" is <root>/.pi/settings.json (its packages live under <root>/.pi).
 * @param {string} src @param {{ settingsDir: string, installDir: string }} where
 * @returns {string | null}
 */
export function packageDir(src, { settingsDir, installDir }) {
  if (/^(~|\.{1,2})?\//.test(src) || src === "." || src === "..") return path.resolve(settingsDir, src.replace(/^~(?=$|\/)/, os.homedir()));
  if (src.startsWith("npm:")) {
    const spec = src.slice(4);
    const at = spec.lastIndexOf("@");
    const name = at > 0 ? spec.slice(0, at) : spec;
    return path.join(installDir, "npm", "node_modules", name);
  }
  let g = null;
  if (src.startsWith("git:")) g = src.slice(4);
  else if (/^(https?|ssh):\/\//.test(src)) g = src.replace(/^[a-z]+:\/\/(?:[^@/]+@)?/, "");
  else if (/^git@/.test(src)) g = src.slice(4).replace(":", "/");
  if (g == null) return null;
  g = g.replace(/@[^/]*$/, "").replace(/\.git$/, "");
  return path.join(installDir, "git", g);
}

/** Every package folder from the user's and the project's Pi settings. @param {string} root */
export async function installedPackages(root) {
  const out = [];
  const scopes = [
    { file: path.join(agentDir(), "settings.json"), installDir: agentDir() },
    { file: path.join(root, ".pi", "settings.json"), installDir: path.join(root, ".pi") },
  ];
  for (const s of scopes) {
    let settings = {};
    try { settings = await readJson(s.file); } catch { continue; }
    for (const p of settings?.packages ?? []) {
      const src = String(typeof p === "string" ? p : p?.source ?? "");
      const dir = src && packageDir(src, { settingsDir: path.dirname(s.file), installDir: s.installDir });
      if (dir && existsSync(dir)) out.push(dir);
    }
  }
  return [...new Set(out)];
}

/** Cheap filter before asking pi: does any source file call registerProvider(? @param {string} dir */
async function mentionsProvider(dir, depth = 0) {
  let entries = [];
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return false; }
  for (const e of entries) {
    if (/^(node_modules|\.git|tests?|docs|examples)$/.test(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (depth < 3 && (await mentionsProvider(p, depth + 1))) return true; }
    else if (/\.(ts|mts|mjs|js)$/.test(e.name) && (await fs.readFile(p, "utf8")).includes("registerProvider(")) return true;
  }
  return false;
}

/** Rows of `pi --list-models`: [provider, model]. @param {string} out */
export function listedModels(out) {
  return out.split("\n").slice(1).map((l) => l.trim().split(/\s+/)).filter((r) => r.length >= 2).map((r) => [r[0], r[1]]);
}
/** Does pi, with these -e extensions, know this exact model? @param {string} model @param {string[]} ext @param {string} cwd */
async function knows(model, ext, cwd) {
  const slash = model.indexOf("/");
  const provider = slash > 0 ? model.slice(0, slash) : null, id = slash > 0 ? model.slice(slash + 1) : model;
  const r = await run("pi", ["--no-extensions", ...ext.flatMap((x) => ["-e", x]), "--list-models", provider ?? id], { cwd, timeout: 30000 });
  if (r.code !== 0) return false;
  return listedModels(r.stdout).some(([p, m]) => m === id && (!provider || p === provider));
}

/** In-process cache, so one refresh never probes twice. @type {Map<string, string[]>} */
const memo = new Map();

/**
 * The -e extensions the judge needs for this model: [] for a built-in model, or the one package
 * that provides it. Throws when no installed package provides it.
 * @param {string} model @param {string} root @returns {Promise<string[]>}
 */
export async function extensionsFor(model, root) {
  const forced = (process.env.WIDGET_PI_EXTENSIONS || "").split(path.delimiter).filter(Boolean);
  if (forced.length) return forced.filter((x) => existsSync(x)).map((x) => path.resolve(x));
  const key = `${root}\0${model}`;
  if (memo.has(key)) return /** @type {string[]} */ (memo.get(key));
  /** @type {Record<string, { ext: string[], at: number }>} */
  let cache = {};
  try { cache = await readJson(cacheFile()); } catch {}
  const hit = cache[key];
  if (hit && Date.now() - hit.at < CACHE_MS && hit.ext.every((x) => existsSync(x))) { memo.set(key, hit.ext); return hit.ext; }

  let ext = null;
  if (await knows(model, [], root)) ext = [];
  else {
    for (const dir of await installedPackages(root)) {
      if (!(await mentionsProvider(dir))) continue;
      if (await knows(model, [dir], root)) { ext = [dir]; break; }
    }
  }
  if (!ext) throw new Error(`model "${model}" is not available to pi, and no installed Pi package provides it. Set "model" in widget.json, or WIDGET_PI_EXTENSIONS to the extension that provides it.`);
  memo.set(key, ext);
  cache[key] = { ext, at: Date.now() };
  try { await fs.mkdir(stateDir(), { recursive: true }); await writeJson(cacheFile(), cache); } catch {}
  return ext;
}
