// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, existsSync } from "node:fs";
import path from "node:path";
import { addBundled, cleanup, formatList, gather, listWidgets, loadSpec, mcpCall, pruneSessionRecords, refresh, trustStatus, trustWidget } from "../lib.mjs";
import { dispatch } from "../widget.mjs";
import { project, widget } from "./helpers.mjs";

test("trust: new, trusted, changed by widget.json or a script, not by data files", async () => {
  const p = await project({});
  const dir = path.join(p.root, ".agents/widgets/w");
  assert.equal(await trustStatus(p.root, "w"), "new");
  await trustWidget(p.root, "w");
  assert.equal(await trustStatus(p.root, "w"), "trusted");
  for (const f of ["state.json", "sample.json", "cleared.json", "kept.md", "instructions.md"]) await fs.writeFile(path.join(dir, f), "data");
  assert.equal(await trustStatus(p.root, "w"), "trusted");
  await fs.writeFile(path.join(dir, "cleanup.mjs"), "process.exit(0)");
  assert.equal(await trustStatus(p.root, "w"), "changed");
  await trustWidget(p.root, "w");
  await fs.writeFile(path.join(dir, "widget.json"), JSON.stringify({ source: { kind: "command", command: "rm -rf ~" } }));
  assert.equal(await trustStatus(p.root, "w"), "changed");
  await p.cleanup();
});

test("an untrusted widget's source command does not run, and refresh says why", async () => {
  const p = await project({ source: { kind: "command", command: "touch ran" } });
  const spec = await loadSpec(p.root, "w");
  await assert.rejects(gather(p.root, spec), /not trusted yet/);
  const s = await refresh(p.root, "w");
  assert.equal(s.status, "error");
  assert.match(s.error, /\/widget trust w/);
  assert.equal(existsSync(path.join(p.root, "ran")), false);
  await trustWidget(p.root, "w");
  await gather(p.root, spec, "");
  assert.equal(existsSync(path.join(p.root, "ran")), true);
  await p.cleanup();
});

test("cleanup.mjs runs only when trusted", async () => {
  const p = await project({});
  await fs.writeFile(path.join(p.root, ".agents/widgets/w/cleanup.mjs"), `import fs from "node:fs"; fs.writeFileSync("cleaned", "")`);
  await assert.rejects(cleanup(p.root, "w"), /not trusted/);
  await trustWidget(p.root, "w");
  assert.equal(await cleanup(p.root, "w"), true);
  assert.ok(existsSync(path.join(p.root, "cleaned")));
  await p.cleanup();
});

test("bundled widgets are only added on request, into .agents/widgets, trusted", async () => {
  const p = await project();
  let list = await listWidgets(p.root);
  assert.deepEqual(list.widgets, []);
  assert.deepEqual(list.addable, ["memories", "todos"]);
  assert.equal(existsSync(path.join(p.root, ".agents")), false);
  assert.match(formatList(list), /Bundled, not added: memories, todos/);
  const r = await addBundled(p.root, ["memories"]);
  assert.deepEqual(r, { added: ["memories"], skipped: [] });
  assert.ok(existsSync(path.join(p.root, ".agents/widgets/memories/gather.mjs")));
  assert.equal(await trustStatus(p.root, "memories"), "trusted");
  await loadSpec(p.root, "memories"); // the bundled widget.json passes validation
  assert.deepEqual(await addBundled(p.root, ["all"]), { added: ["todos"], skipped: ["memories"] });
  await loadSpec(p.root, "todos");
  await assert.rejects(addBundled(p.root, ["nope"]), /No bundled widget "nope"/);
  list = await listWidgets(p.root);
  assert.deepEqual(list.addable, []);
  await p.cleanup();
});

test("the old widgets/ folder is pointed out, not used", async () => {
  const p = await project();
  await fs.mkdir(path.join(p.root, "widgets/old"), { recursive: true });
  await fs.writeFile(path.join(p.root, "widgets/old/widget.json"), "{}");
  assert.match(formatList(await listWidgets(p.root)), /Old location: widgets\/old/);
  await p.cleanup();
});

test("/widget trust asks first and refuses in a project Pi does not trust", async () => {
  const p = await project({});
  /** @type {string[]} */
  const said = [];
  const io = { root: p.root, ask: async () => "", say: (/** @type {string} */ m) => { said.push(m); } };
  await dispatch(["trust", "w"], { ...io, confirm: async () => false });
  assert.equal(await trustStatus(p.root, "w"), "new");
  await assert.rejects(dispatch(["trust", "w"], { ...io, confirm: async () => true, projectTrusted: false }), /does not trust this project/);
  /** @type {string} */
  let shown = "";
  await dispatch(["trust", "w"], { ...io, confirm: async (t, d) => { shown = t + "\n" + d; return true; } });
  assert.match(shown, /Source \(runs on every refresh\): echo \{\}/);
  assert.equal(await trustStatus(p.root, "w"), "trusted");
  await p.cleanup();
});

test("flags are read only where they mean something", async () => {
  const p = await project({});
  await trustWidget(p.root, "w");
  const out = [];
  await dispatch(["plan", "w", "nope", "x", "--main=t9"], { root: p.root, ask: async () => "", say: (m) => { out.push(m); }, confirm: async () => false });
  assert.deepEqual(JSON.parse(out[0]), { ok: false, error: 'no action "nope" in widget.json' });
  await p.cleanup();
});

test("MCP client: answers server requests, ignores notifications, survives an early exit", async () => {
  const p = await project();
  const server = path.join(p.base, "srv.mjs");
  await fs.writeFile(server, `
    import readline from "node:readline";
    const rl = readline.createInterface({ input: process.stdin });
    const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
    rl.on("line", (l) => {
      const m = JSON.parse(l);
      if (m.method === "initialize") {
        send({ jsonrpc: "2.0", id: 1, method: "roots/list" }); // a server request with an id that collides with ours
        send({ jsonrpc: "2.0", method: "notifications/message", params: {} });
      } else if (m.id === 1 && m.error) {
        send({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26" } });
      } else if (m.method === "tools/call") {
        if (m.params.name === "die") process.exit(3);
        send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "hello " + m.params.arguments.who }] } });
      }
    });`);
  assert.equal(await mcpCall(p.root, { command: process.execPath, args: [server], tool: "hi", arguments: { who: "you" } }), "hello you");
  await assert.rejects(mcpCall(p.root, { command: process.execPath, args: [server], tool: "die" }), /MCP server exited|closed its input/);
  await assert.rejects(mcpCall(p.root, { command: path.join(p.base, "missing"), tool: "x" }), /cannot start MCP server|closed its input|exited/);
  await p.cleanup();
});

test("session records of dead pi processes are pruned", async () => {
  const p = await project();
  const dir = /** @type {string} */ (process.env.WIDGET_STATE_DIR);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `main-t1-${process.pid}.json`), "{}");
  await fs.writeFile(path.join(dir, "main-t1-999999.json"), "{}");
  await pruneSessionRecords();
  assert.deepEqual((await fs.readdir(dir)).sort(), [`main-t1-${process.pid}.json`]);
  await p.cleanup();
});

test("widget folders use .agents/widgets", async () => {
  const p = await project();
  await widget(p.root, "x", {});
  assert.deepEqual((await listWidgets(p.root)).widgets.map((w) => w.name), ["x"]);
  await p.cleanup();
});

test("state follows the Pi profile, and --state-dir from the panel wins", async () => {
  const { stateDir } = await import("../util.mjs");
  const saved = { w: process.env.WIDGET_STATE_DIR, p: process.env.PI_CODING_AGENT_DIR };
  try {
    delete process.env.WIDGET_STATE_DIR;
    process.env.PI_CODING_AGENT_DIR = "/lab/agent";
    assert.equal(stateDir(), "/lab/agent/state/widget");
    const p = await project({});
    const dir = path.join(p.base, "panel-state");
    await dispatch(["trust", "w", `--state-dir=${dir}`], { root: p.root, ask: async () => "", say: () => {}, confirm: async () => true });
    assert.ok(existsSync(path.join(dir, "trust.json")));
    assert.equal(await trustStatus(p.root, "w"), "trusted");
    await p.cleanup();
  } finally {
    if (saved.w === undefined) delete process.env.WIDGET_STATE_DIR; else process.env.WIDGET_STATE_DIR = saved.w;
    if (saved.p === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = saved.p;
  }
});
