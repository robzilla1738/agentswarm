const { test } = require("node:test");
const assert = require("node:assert");
const { LruCache } = require("../../dist/util.js");

test("LruCache: stores and retrieves values", () => {
  const c = new LruCache(3);
  c.set("a", 1);
  c.set("b", 2);
  assert.strictEqual(c.get("a"), 1);
  assert.strictEqual(c.get("b"), 2);
  assert.strictEqual(c.get("missing"), undefined);
});

test("LruCache: evicts oldest when over capacity", () => {
  const c = new LruCache(2);
  c.set("a", 1);
  c.set("b", 2);
  c.set("c", 3); // "a" should be evicted
  assert.strictEqual(c.get("a"), undefined);
  assert.strictEqual(c.get("b"), 2);
  assert.strictEqual(c.get("c"), 3);
  assert.strictEqual(c.size, 2);
});

test("LruCache: get marks entry as recently used", () => {
  const c = new LruCache(2);
  c.set("a", 1);
  c.set("b", 2);
  c.get("a"); // "a" is now most-recently-used
  c.set("c", 3); // "b" should be evicted (not "a")
  assert.strictEqual(c.get("a"), 1);
  assert.strictEqual(c.get("b"), undefined);
  assert.strictEqual(c.get("c"), 3);
});

test("LruCache: set on existing key updates and marks as recent", () => {
  const c = new LruCache(2);
  c.set("a", 1);
  c.set("b", 2);
  c.set("a", 10); // update "a", marks it as recent
  c.set("c", 3); // "b" should be evicted
  assert.strictEqual(c.get("a"), 10);
  assert.strictEqual(c.get("b"), undefined);
  assert.strictEqual(c.get("c"), 3);
});

test("LruCache: delete removes entries", () => {
  const c = new LruCache(5);
  c.set("a", 1);
  c.set("b", 2);
  assert.strictEqual(c.delete("a"), true);
  assert.strictEqual(c.get("a"), undefined);
  assert.strictEqual(c.size, 1);
  assert.strictEqual(c.delete("missing"), false);
});

test("LruCache: handles max size of 1", () => {
  const c = new LruCache(1);
  c.set("a", 1);
  c.set("b", 2); // "a" evicted
  assert.strictEqual(c.get("a"), undefined);
  assert.strictEqual(c.get("b"), 2);
  assert.strictEqual(c.size, 1);
});
