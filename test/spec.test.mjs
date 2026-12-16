// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSource, sourceText, splitArgs, validateSpec } from "../spec.mjs";

test("splitArgs groups quotes and escapes like a shell", () => {
  assert.deepEqual(splitArgs(`npx -y "my server" 'a b' c\\ d ""`), ["npx", "-y", "my server", "a b", "c d", ""]);
  assert.throws(() => splitArgs(`a "b`), /unclosed quote/);
});

test("parseSource: pipe form keeps a | inside the JSON args", () => {
  const s = parseSource(`mcp: npx -y "srv x" | search | {"q": "a | b"}`);
  assert.deepEqual(s, { kind: "mcp", command: "npx", args: ["-y", "srv x"], tool: "search", arguments: { q: "a | b" } });
});

test("parseSource: a quoted | in the command is not a separator", () => {
  const s = parseSource(`mcp: sh -c 'echo a|b' | tool`);
  assert.equal(s.kind, "mcp");
  assert.deepEqual(s.kind === "mcp" && s.args, ["-c", "echo a|b"]);
  assert.equal(s.kind === "mcp" && s.tool, "tool");
});

test("parseSource: JSON form, plain commands, and errors", () => {
  assert.deepEqual(parseSource(`mcp: {"command":"srv","args":["--x"],"tool":"t","arguments":{"a":1}}`), { kind: "mcp", command: "srv", args: ["--x"], tool: "t", arguments: { a: 1 } });
  assert.deepEqual(parseSource("git log | head"), { kind: "command", command: "git log | head" });
  assert.throws(() => parseSource("mcp: srv"), /MCP source format/);
  assert.throws(() => parseSource("mcp: srv | t | {bad"), /not JSON/);
});

test("sourceText round-trips through parseSource", () => {
  const s = parseSource(`mcp: npx -y "my server" | t | {"q":"x|y"}`);
  assert.deepEqual(parseSource(sourceText(s)), s);
});

const base = { name: "w", source: { kind: "command", command: "echo" } };
test("validateSpec refuses keys the panel uses, duplicates, and writes without a target", () => {
  assert.throws(() => validateSpec({ ...base, actions: [{ id: "a", kind: "message", key: "r", label: "A" }] }), /used by the panel/);
  assert.throws(() => validateSpec({ ...base, actions: [{ id: "a", kind: "message", key: "y", label: "A" }] }), /used by the panel/);
  assert.throws(() => validateSpec({ ...base, actions: [{ id: "a", kind: "message", key: "m", label: "A" }, { id: "b", kind: "open", key: "M", label: "B" }] }), /two actions use the key/);
  assert.throws(() => validateSpec({ ...base, actions: [{ id: "a", kind: "write", key: "w", label: "A" }] }), /needs "file".*or "dir"/);
  assert.throws(() => validateSpec({ ...base, actions: [{ id: "a", kind: "nope", key: "w", label: "A" }] }), /unknown kind/);
  assert.throws(() => validateSpec({ ...base, actions: [{ id: "a", kind: "write", key: "w", label: "A", file: "x", max_length: 0 }] }), /max_length/);
  assert.ok(validateSpec({ ...base, actions: [{ id: "a", kind: "write", key: "w", label: "A", dir: "docs" }] }));
});
