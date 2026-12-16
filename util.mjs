// @ts-check
// Small helpers shared by lib.mjs, spec.mjs, trust.mjs, providers.mjs and actions.mjs.
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

/** Folder of this package (where widget.mjs, mod/ and the bundled widgets/ live). */
export const KIT = path.dirname(fileURLToPath(import.meta.url));

/** Widgets live in <project>/.agents/widgets/<name>/. */
export const widgetsDir = (/** @type {string} */ root) => path.join(root, ".agents", "widgets");
export const dirOf = (/** @type {string} */ root, /** @type {string} */ name) => path.join(widgetsDir(root), name);
/** Project-relative form of the widgets folder, for messages. */
export const WIDGETS_REL = ".agents/widgets";

/** @param {string | undefined} name */
export function checkName(name) {
  if (!name || !/^[a-z0-9][a-z0-9_-]{0,40}$/i.test(name)) throw new Error(`Bad widget name "${name ?? ""}". Use letters, digits, - or _.`);
  return name;
}

/**
 * Per-user state of this extension (session records, trust, provider cache): <Pi agent dir>/state/widget,
 * so a separate Pi profile (PI_CODING_AGENT_DIR, e.g. a lab) has its own trust. WIDGET_STATE_DIR overrides it.
 */
export const stateDir = () => process.env.WIDGET_STATE_DIR || path.join(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"), "state", "widget");

/** @param {string} p */
export const readJson = async (p) => JSON.parse(await fs.readFile(p, "utf8"));

/** @param {string} p */
export async function readText(p) {
  try { return await fs.readFile(p, "utf8"); } catch (e) { if (/** @type {any} */ (e).code === "ENOENT") return null; throw e; }
}

/**
 * Atomic write: a temp file next to the target, then rename, so a reader never sees half a file.
 * Keeps the mode of an existing file.
 * @param {string} p @param {string} text
 */
export async function writeTextAtomic(p, text) {
  const tmp = `${p}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  let mode;
  try { mode = (await fs.stat(p)).mode & 0o777; } catch {}
  try {
    await fs.writeFile(tmp, text, mode != null ? { mode } : {});
    await fs.rename(tmp, p);
  } catch (e) { await fs.rm(tmp, { force: true }); throw e; }
}
/** @param {string} p @param {unknown} v */
export const writeJson = (p, v) => writeTextAtomic(p, JSON.stringify(v, null, 2) + "\n");

/** Appends one line, adding the newline the file may be missing. Empty lines are not written. @param {string | null} current @param {string} line */
export function appendLine(current, line) {
  const trimmed = line.replace(/\n+$/, "");
  if (!trimmed) return current ?? "";
  if (!current) return `${trimmed}\n`;
  return current.endsWith("\n") ? `${current}${trimmed}\n` : `${current}\n${trimmed}\n`;
}

/**
 * @typedef {{ code: number, stdout: string, stderr: string }} RunResult
 * @param {string} cmd @param {string[]} args
 * @param {{ cwd?: string, input?: string, timeout?: number, env?: NodeJS.ProcessEnv }} [opts]
 * @returns {Promise<RunResult>}
 */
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

/** Runs hc; the Herdr app may start us without ~/.local/bin on PATH, so that location is tried too. @param {string[]} args @param {number} [timeout] */
export async function hcRun(args, timeout = 10000) {
  const r = await run("hc", args, { timeout });
  if (r.code !== -1) return r;
  return run(path.join(os.homedir(), ".local", "bin", "hc"), args, { timeout });
}

/** @param {string | Buffer} t */
export const sha1 = (t) => crypto.createHash("sha1").update(t).digest("hex");
