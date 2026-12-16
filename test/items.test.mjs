// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import { normalize, onlyKnownIds, parseItems } from "../lib.mjs";

test("parseItems keeps only items with a string title, and only string fields", () => {
  const items = parseItems(`Sure! {"items":[
    {"id": 7, "title": "  one\\n line ", "message": {"x": 1}, "tag": "Done", "extra": ["a"]},
    {"title": {"oops": true}},
    {"id": "b", "title": ""},
    "nope",
    {"title": "no id", "detail": 42}
  ]}`);
  assert.deepEqual(items, [
    { id: "7", title: "one line", tag: "Done" },
    { id: "4", title: "no id", detail: "42" },
  ]);
});

test("parseItems truncates long text fields and drops long payloads", () => {
  const [i] = parseItems(JSON.stringify({ items: [{ id: "x", title: "t".repeat(500), detail: "d".repeat(2000), message: "m".repeat(9000), url: "u".repeat(3000) }] }));
  assert.equal(i.title.length, 300);
  assert.equal(i.detail.length, 1000);
  assert.ok(i.detail.endsWith("…"));
  assert.equal(i.message, undefined);
  assert.equal(i.url, undefined);
});

test("parseItems rejects replies without items", () => {
  assert.throws(() => parseItems("no json"), /no JSON/);
  assert.throws(() => parseItems(`{"x":1}`), /no "items"/);
});

test("normalize: unique ids, lowercase tags, order, caps", () => {
  const out = normalize([
    { id: "a", title: "A", tag: "Done" }, { id: "a", title: "A2", tag: "doing" },
    { id: "c", title: "C", tag: "other" }, { id: "d", title: "D", tag: "done" },
  ], { order: ["doing", "done"], max_per_tag: { done: 1 } });
  assert.deepEqual(out.map((i) => [i.id, i.tag]), [["a-2", "doing"], ["a", "done"]]);
});

test("normalize: expired items are tombstoned and cleared items hidden", () => {
  const old = new Date(Date.now() - 13 * 3600e3).toISOString();
  /** @type {any} */
  const spec = { max_age_hours: { done: 12 }, _expired: [], _prev: [{ id: "x", tag: "done", since: old }], _cleared: [{ id: "z", title: "zed", anyTag: true, until: Date.now() + 1000 }] };
  const out = normalize([{ id: "x", title: "Old task", tag: "done" }, { id: "y", title: "New", tag: "done" }, { id: "q", title: "Zed", tag: "doing" }], spec);
  assert.deepEqual(out.map((i) => i.id), ["y"]);
  assert.equal(spec._expired.length, 1);
  // the model cannot bring it back under a new id
  const again = normalize([{ id: "x2", title: "old task", tag: "done" }], spec);
  assert.deepEqual(again, []);
});

test("onlyKnownIds keeps ids from the data, once", () => {
  const data = JSON.stringify({ prompts: [{ id: "p1" }, { id: "p2" }] });
  const out = onlyKnownIds([{ id: "p1" }, { id: "p1" }, { id: "made-up" }, { id: "p2" }], { name: "w", source: { kind: "command", command: "x" }, item_ids: "prompts" }, data);
  assert.deepEqual(out.map((i) => i.id), ["p1", "p2"]);
});
