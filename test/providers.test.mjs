// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { listedModels, packageDir } from "../providers.mjs";

const where = { settingsDir: "/home/u/.pi/agent", installDir: "/home/u/.pi/agent" };

test("packageDir finds local, npm and git packages", () => {
  assert.equal(packageDir("/abs/pkg", where), "/abs/pkg");
  assert.equal(packageDir("./rel", where), "/home/u/.pi/agent/rel");
  assert.equal(packageDir("npm:pi-thing@1.2.3", where), "/home/u/.pi/agent/npm/node_modules/pi-thing");
  assert.equal(packageDir("npm:@scope/pi-thing", where), "/home/u/.pi/agent/npm/node_modules/@scope/pi-thing");
  assert.equal(packageDir("npm:@scope/pi-thing@2", where), "/home/u/.pi/agent/npm/node_modules/@scope/pi-thing");
  assert.equal(packageDir("git:github.com/a/b@v1", where), "/home/u/.pi/agent/git/github.com/a/b");
  assert.equal(packageDir("https://github.com/a/b.git", where), "/home/u/.pi/agent/git/github.com/a/b");
  assert.equal(packageDir("git:github.com/a/b", { settingsDir: "/p/.pi", installDir: "/p/.pi" }), path.join("/p/.pi/git/github.com/a/b"));
  assert.equal(packageDir("weird", where), null);
});

test("listedModels reads pi --list-models", () => {
  const out = "provider       model              context\nclaude-bridge  claude-haiku-5-5   1M\nopenrouter     ~anthropic/claude-haiku-latest  1M\n";
  assert.deepEqual(listedModels(out), [["claude-bridge", "claude-haiku-5-5"], ["openrouter", "~anthropic/claude-haiku-latest"]]);
});
