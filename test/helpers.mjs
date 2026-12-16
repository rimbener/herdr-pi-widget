// @ts-check
// A throwaway project and state folder per test.
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";

/** @param {Record<string, unknown>} [spec] */
export async function project(spec) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "widget-test-")));
  const root = path.join(base, "proj");
  process.env.WIDGET_STATE_DIR = path.join(base, "state");
  await fs.mkdir(root, { recursive: true });
  if (spec) await widget(root, "w", spec);
  return { base, root, cleanup: () => fs.rm(base, { recursive: true, force: true }) };
}

/** @param {string} root @param {string} name @param {Record<string, unknown>} spec */
export async function widget(root, name, spec) {
  const dir = path.join(root, ".agents", "widgets", name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "widget.json"), JSON.stringify({ source: { kind: "command", command: "echo {}" }, actions: [], ...spec }));
  await fs.writeFile(path.join(dir, "instructions.md"), "# test\n");
  return dir;
}

/** @param {string} root @param {string} name @param {any[]} items */
export async function state(root, name, items) {
  await fs.writeFile(path.join(root, ".agents", "widgets", name, "state.json"), JSON.stringify({ at: new Date().toISOString(), mode: "live", status: "ok", items }));
}
