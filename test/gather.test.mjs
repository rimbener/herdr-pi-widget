// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mainPrompts, redact } from "../widgets/memories/gather.mjs";
import { recentMessages } from "../widgets/todos/gather.mjs";
import { project } from "./helpers.mjs";

const pexec = promisify(execFile);
const msg = (/** @type {string} */ id, /** @type {string | null} */ parentId, /** @type {string} */ role, /** @type {string} */ text) =>
  ({ type: "message", id, parentId, timestamp: "2026-01-01T00:00:00Z", message: { role, content: [{ type: "text", text }] } });

// a — b — c (abandoned)
//      \— d — e (current leaf)
const branchy = [
  msg("a", null, "user", "Always use UTC"), msg("b", "a", "assistant", "ok"),
  msg("c", "b", "user", "Abandoned branch prompt"),
  msg("d", "b", "user", "Store cents as integers. token=Abc123secret"), msg("e", "d", "assistant", "done"),
];

test("memories: current branch only, secrets redacted before the model sees them", async () => {
  const p = await project();
  const file = path.join(p.base, "s.jsonl");
  await fs.writeFile(file, branchy.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const prompts = await mainPrompts(file);
  assert.deepEqual(prompts.map((x) => x.text), ["Always use UTC", "Store cents as integers. token=[redacted]"]);
  await p.cleanup();
});

test("redact covers common key shapes", () => {
  assert.equal(redact("key sk-abcdefghijklmnopqrstuv end"), "key [redacted] end");
  assert.equal(redact("Authorization: Bearer abcdefghijklmnop"), "Authorization: Bearer [redacted]");
  assert.equal(redact("https://user:hunter22@host/x"), "https://user:[redacted]@host/x");
  assert.equal(redact("password: simple"), "password: simple"); // plain words stay
});

test("memories in sample mode filters kept and dismissed prompts and redacts", async () => {
  const p = await project();
  const dir = path.join(p.root, ".agents/widgets/memories");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "kept.md"), "p-kept\n");
  await fs.writeFile(path.join(p.root, "MEMORIES.md"), "Already a rule\n");
  const sample = JSON.stringify({ prompts: [{ id: "p-kept", text: "x" }, { id: "p-2", text: "Already a rule" }, { id: "p-3", text: "Use ghp_abcdefghijklmnopqrstuvwx always" }] });
  const script = path.resolve("widgets/memories/gather.mjs");
  const child = execFile(process.execPath, [script], { cwd: p.root, env: { ...process.env, WIDGET_ROOT: p.root } });
  child.stdin?.end(sample);
  const out = await new Promise((res, rej) => { let o = ""; child.stdout?.on("data", (d) => (o += d)); child.on("close", (c) => (c ? rej(new Error("exit " + c)) : res(o))); });
  assert.deepEqual(JSON.parse(/** @type {string} */ (out)).prompts, [{ id: "p-3", text: "Use [redacted] always" }]);
  await p.cleanup();
});

test("todos: follows the current branch, not the whole file", () => {
  const out = recentMessages(branchy);
  assert.deepEqual(out.map((m) => m.role === "toolResult" ? m.result : m.text), ["Always use UTC", "ok", "Store cents as integers. token=[redacted]", "done"]);
});

test("gather scripts run as scripts (main guard) and as modules (no side effects)", async () => {
  const r = await pexec(process.execPath, ["-e", `import("${path.resolve("widgets/todos/gather.mjs")}").then(() => console.log("loaded"))`]);
  assert.equal(r.stdout.trim(), "loaded");
});
