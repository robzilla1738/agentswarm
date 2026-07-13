const { test } = require("node:test");
const assert = require("node:assert");
const { gateFor, CallGate } = require("../../dist/deepseek.js");

// Minimal config for gateFor testing
function makeCfg(apiKey, baseUrl = "https://api.deepseek.com", provider = "deepseek") {
  return { apiKey, baseUrl, provider, maxConcurrentCalls: 16 };
}

test("gateFor returns the same gate for the same apiKey + baseUrl", () => {
  const cfg1 = makeCfg("sk-key1");
  const cfg2 = makeCfg("sk-key1");
  const g1 = gateFor(cfg1);
  const g2 = gateFor(cfg2);
  assert.strictEqual(g1, g2, "same key+baseUrl should return the same gate");
});

test("gateFor returns different gates for different apiKeys on the same baseUrl", () => {
  const cfg1 = makeCfg("sk-keyAAA");
  const cfg2 = makeCfg("sk-keyBBB");
  const g1 = gateFor(cfg1);
  const g2 = gateFor(cfg2);
  assert.notStrictEqual(g1, g2, "different keys should get independent gates");
});

test("gateFor returns the same gate for keyless providers with the same baseUrl", () => {
  const cfg1 = makeCfg("", "http://localhost:11434/v1", "ollama");
  const cfg2 = makeCfg("", "http://localhost:11434/v1", "ollama");
  const g1 = gateFor(cfg1);
  const g2 = gateFor(cfg2);
  assert.strictEqual(g1, g2, "same keyless baseUrl should share a gate");
});

test("gateFor returns different gates for different local servers", () => {
  const cfg1 = makeCfg("", "http://localhost:11434/v1", "ollama");
  const cfg2 = makeCfg("", "http://localhost:1234/v1", "lmstudio");
  const g1 = gateFor(cfg1);
  const g2 = gateFor(cfg2);
  assert.notStrictEqual(g1, g2, "different baseUrls should get different gates");
});

test("gateFor respects provider maxConcurrency cap", () => {
  // Ollama has maxConcurrency=4, so even with maxConcurrentCalls=100, the gate should be capped
  const cfg = makeCfg("", "http://localhost:11434/v1", "ollama");
  cfg.maxConcurrentCalls = 100;
  const g = gateFor(cfg);
  const state = g.state();
  assert.ok(state.ceiling <= 4, `ceiling should be <= 4 for ollama, got ${state.ceiling}`);
});

test("CallGate AIMD: halves on rate-limit, recovers additively on success", () => {
  const g = new CallGate(16);
  assert.strictEqual(g.state().ceiling, 16);
  // Simulate a rate limit: ceiling should halve
  g.reportRateLimit();
  assert.strictEqual(g.state().ceiling, 8);
  g.reportRateLimit();
  assert.strictEqual(g.state().ceiling, 4);
  // Simulate successes: ceiling should recover additively (1 per 10 successes)
  for (let i = 0; i < 10; i++) g.reportSuccess();
  assert.strictEqual(g.state().ceiling, 5);
  for (let i = 0; i < 10; i++) g.reportSuccess();
  assert.strictEqual(g.state().ceiling, 6);
});
