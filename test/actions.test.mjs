// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { applyAction, planAction, terminalSafe } from "../actions.mjs";
import { trustWidget } from "../trust.mjs";
import { project, state } from "./helpers.mjs";

const KEEP = { id: "keep", kind: "write", key: "w", label: "Keep", file: "MEMORIES.md", field: "title", append: true, one_line: true, max_length: 40, record: "rec/kept.md" };
const DOCS = { id: "doc", kind: "write", key: "w", label: "Write doc", dir: "docs" };
const MSG = { id: "send", kind: "message", key: "m", label: "Send to Main" };
const OPEN = { id: "open", kind: "open", key: "o", label: "Open" };

/** @param {any[]} actions @param {any[]} items */
async function setup(actions, items) {
  const p = await project({ actions });
  await state(p.root, "w", items);
  await trustWidget(p.root, "w");
  return p;
}

test("nothing is planned for an untrusted widget", async () => {
  const p = await project({ actions: [KEEP] });
  await state(p.root, "w", [{ id: "a", title: "Rule" }]);
  await assert.rejects(planAction(p.root, "w", "keep", "a"), /not trusted/);
  await p.cleanup();
});

test("a write shows the full text and target, and apply writes exactly that, then records the id", async () => {
  const p = await setup([KEEP], [{ id: "a", title: "Keep money   in\ncents" }]);
  const { preview, token, plan } = await planAction(p.root, "w", "keep", "a");
  assert.match(preview, /append 1 line to MEMORIES\.md:\n\nKeep money in cents/);
  assert.match(preview, /record the item id in rec\/kept\.md/);
  assert.equal(plan.kind, "write");
  await applyAction(p.root, "w", "keep", "a", { token });
  assert.equal(await fs.readFile(path.join(p.root, "MEMORIES.md"), "utf8"), "Keep money in cents\n");
  assert.equal(await fs.readFile(path.join(p.root, "rec/kept.md"), "utf8"), "a\n");
  await p.cleanup();
});

test("apply refuses without the token of what was shown, or when it changed since", async () => {
  const p = await setup([KEEP], [{ id: "a", title: "Rule one" }]);
  const { token } = await planAction(p.root, "w", "keep", "a");
  await assert.rejects(applyAction(p.root, "w", "keep", "a", { token: "" }), /changed since/);
  await state(p.root, "w", [{ id: "a", title: "Rule two" }]);
  await assert.rejects(applyAction(p.root, "w", "keep", "a", { token }), /changed since/);
  assert.equal(await fs.readFile(path.join(p.root, "MEMORIES.md"), "utf8").catch(() => null), null);
  await p.cleanup();
});

test("a replace is refused if the file changed after the preview", async () => {
  const p = await setup([DOCS], [{ id: "a", title: "T", file: "docs/a.md", content: "new\n" }]);
  await fs.mkdir(path.join(p.root, "docs"));
  await fs.writeFile(path.join(p.root, "docs/a.md"), "old\n");
  const { token, preview } = await planAction(p.root, "w", "doc", "a");
  assert.match(preview, /replace all of docs\/a\.md \(1 lines now, 1 after\)/);
  await fs.writeFile(path.join(p.root, "docs/a.md"), "edited meanwhile\n");
  await assert.rejects(applyAction(p.root, "w", "doc", "a", { token }), /changed since/);
  await p.cleanup();
});

test("max_length is enforced, not just asked of the model", async () => {
  const p = await setup([KEEP], [{ id: "a", title: "x".repeat(41) }]);
  await assert.rejects(planAction(p.root, "w", "keep", "a"), /41 characters; this action takes at most 40/);
  await p.cleanup();
});

test("model-chosen paths stay inside the action's dir and out of tool folders", async () => {
  const p = await setup([DOCS, { ...DOCS, id: "any", key: "a", dir: "." }], [
    { id: "up", title: "t", file: "../evil.md", content: "x" },
    { id: "abs", title: "t", file: "/etc/hosts", content: "x" },
    { id: "side", title: "t", file: "src/a.js", content: "x" },
    { id: "git", title: "t", file: ".git/hooks/pre-commit", content: "x" },
    { id: "wid", title: "t", file: ".agents/widgets/w/gather.mjs", content: "x" },
    { id: "env", title: "t", file: ".env.local", content: "x" },
    { id: "ok", title: "t", file: "docs/sub/new.md", content: "x" },
  ]);
  await assert.rejects(planAction(p.root, "w", "doc", "up"), /outside the project/);
  await assert.rejects(planAction(p.root, "w", "doc", "abs"), /outside the project/);
  await assert.rejects(planAction(p.root, "w", "doc", "side"), /not inside docs\//);
  await assert.rejects(planAction(p.root, "w", "any", "git"), /may not write inside \.git/);
  await assert.rejects(planAction(p.root, "w", "any", "wid"), /may not write inside \.agents/);
  await assert.rejects(planAction(p.root, "w", "any", "env"), /\.env/);
  const { token } = await planAction(p.root, "w", "doc", "ok");
  await applyAction(p.root, "w", "doc", "ok", { token });
  assert.equal(await fs.readFile(path.join(p.root, "docs/sub/new.md"), "utf8"), "x");
  await p.cleanup();
});

test("a symlink cannot carry a write out of the project", async () => {
  const p = await setup([DOCS, { ...KEEP, key: "z", file: "docs/out/file.md", max_length: undefined }], [{ id: "a", title: "t", file: "docs/out/x.md", content: "x" }]);
  await fs.mkdir(path.join(p.root, "docs"));
  await fs.mkdir(path.join(p.base, "outside"));
  await fs.symlink(path.join(p.base, "outside"), path.join(p.root, "docs/out"));
  await assert.rejects(planAction(p.root, "w", "doc", "a"), /outside the project/);
  await assert.rejects(planAction(p.root, "w", "keep", "a"), /outside the project/);
  await p.cleanup();
});

test("names with two dots are fine; only real parent steps are refused", async () => {
  const p = await setup([DOCS], [{ id: "a", title: "t", file: "docs/v1..v2.md", content: "x" }]);
  await planAction(p.root, "w", "doc", "a");
  await p.cleanup();
});

test("if recording the id fails, the write is undone", async () => {
  const p = await setup([KEEP], [{ id: "a", title: "Rule" }]);
  await fs.writeFile(path.join(p.root, "MEMORIES.md"), "Old rule\n");
  await fs.mkdir(path.join(p.root, "rec"));
  const { token } = await planAction(p.root, "w", "keep", "a");
  await fs.chmod(path.join(p.root, "rec"), 0o555);
  try {
    await assert.rejects(applyAction(p.root, "w", "keep", "a", { token }), /nothing was written/);
    assert.equal(await fs.readFile(path.join(p.root, "MEMORIES.md"), "utf8"), "Old rule\n");
  } finally { await fs.chmod(path.join(p.root, "rec"), 0o755); await p.cleanup(); }
});

test("a message shows its full text and drops terminal control characters", async () => {
  const p = await setup([MSG], [{ id: "a", title: "t", message: "run tests\u001b[201~\u0003 now" }, { id: "b", title: "t" }]);
  const { preview, plan } = await planAction(p.root, "w", "send", "a", { main: "t1" });
  assert.equal(plan.kind === "message" && plan.text, "run tests[201~ now");
  assert.match(preview, /into Main \(t1\).*\n\nrun tests\[201~ now$/s);
  await assert.rejects(planAction(p.root, "w", "send", "a"), /no Main terminal/);
  await assert.rejects(planAction(p.root, "w", "send", "b", { main: "t1" }), /no message/);
  assert.equal(terminalSafe("a\r\nb\tc"), "a\nb\tc");
  await p.cleanup();
});

test("open: http(s) links only; project files are viewed or only revealed", async () => {
  const p = await setup([OPEN], [
    { id: "web", title: "t", url: "https://example.com/x?y=1" },
    { id: "js", title: "t", url: "javascript:alert(1)" },
    { id: "file", title: "t", url: "file:///Applications/Calculator.app" },
    { id: "md", title: "t", file: "README.md" },
    { id: "sh", title: "t", file: "run.command" },
    { id: "out", title: "t", file: "/Applications/Calculator.app" },
  ]);
  await fs.writeFile(path.join(p.root, "README.md"), "x");
  await fs.writeFile(path.join(p.root, "run.command"), "x");
  assert.deepEqual((await planAction(p.root, "w", "open", "web")).plan, { kind: "open", action: "open", item: "web", label: "Open", target: "https://example.com/x?y=1", how: "url" });
  await assert.rejects(planAction(p.root, "w", "open", "js"), /only http and https/);
  await assert.rejects(planAction(p.root, "w", "open", "file"), /only http and https/);
  const md = (await planAction(p.root, "w", "open", "md")).plan;
  assert.equal(md.kind === "open" && md.how, "view");
  const sh = await planAction(p.root, "w", "open", "sh");
  assert.equal(sh.plan.kind === "open" && sh.plan.how, "reveal");
  assert.match(sh.preview, /show run\.command in Finder \(it is not opened or run\)/);
  await assert.rejects(planAction(p.root, "w", "open", "out"), /outside the project/);
  await p.cleanup();
});

test("an action that is not in widget.json or an item that is gone is refused", async () => {
  const p = await setup([KEEP], [{ id: "a", title: "Rule" }]);
  await assert.rejects(planAction(p.root, "w", "nope", "a"), /no action "nope"/);
  await assert.rejects(planAction(p.root, "w", "keep", "zzz"), /item is gone/);
  await p.cleanup();
});

