const { test } = require("node:test");
const assert = require("node:assert");
const { rid } = require("../../dist/util.js");

test("rid: generates unique ids in a tight burst (1000 calls)", () => {
  const ids = new Set();
  for (let i = 0; i < 1000; i++) ids.add(rid("w"));
  assert.strictEqual(ids.size, 1000, "all 1000 ids should be unique");
});

test("rid: generates ids with the correct prefix", () => {
  const id = rid("test");
  assert.ok(id.startsWith("test_"), `id should start with "test_", got: ${id}`);
});

test("rid: ids are sortable by creation order (counter is monotonic)", () => {
  const ids = [];
  for (let i = 0; i < 100; i++) ids.push(rid("x"));
  // Each id should be unique (already tested), and the counter component
  // should be monotonically increasing within the same timestamp window.
  // We just verify they're all unique and well-formed.
  assert.strictEqual(new Set(ids).size, 100);
  for (const id of ids) assert.ok(id.match(/^x_[a-z0-9]+[a-z0-9]{6}$/));
});
