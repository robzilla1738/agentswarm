const { test } = require("node:test");
const assert = require("node:assert");
const { CircuitBreaker } = require("../../dist/breaker.js");

test("CircuitBreaker: starts in a healthy state", () => {
  const b = new CircuitBreaker();
  assert.strictEqual(b.shouldTrip, false);
  assert.strictEqual(b.shouldDegrade, false);
  assert.strictEqual(b.failureRate, 0);
  assert.strictEqual(b.attempts, 0);
  assert.strictEqual(b.consecutiveFailures, 0);
});

test("CircuitBreaker: fast-trips on 5 consecutive failures", () => {
  const b = new CircuitBreaker();
  for (let i = 0; i < 4; i++) {
    b.recordFailure();
    assert.strictEqual(b.shouldTrip, false, `should not trip at ${i + 1} failures`);
  }
  b.recordFailure();
  assert.strictEqual(b.shouldTrip, true, "should trip at 5 consecutive failures");
  assert.strictEqual(b.consecutiveFailures, 5);
});

test("CircuitBreaker: rate-trips on >70% failure rate over full window", () => {
  const b = new CircuitBreaker(10);
  // Interleave successes and failures: 3 successes, 7 failures = 70% rate
  // But we need >70%, so let's do 2 successes, 8 failures = 80%
  b.recordSuccess();
  b.recordFailure();
  b.recordSuccess();
  b.recordFailure();
  b.recordFailure();
  b.recordFailure();
  b.recordFailure();
  b.recordFailure();
  b.recordFailure();
  b.recordFailure();
  assert.strictEqual(b.attempts, 10);
  assert.strictEqual(b.failureRate, 0.8);
  assert.strictEqual(b.shouldTrip, true, "should trip at 80% failure rate over 10 attempts");
});

test("CircuitBreaker: does NOT rate-trip when failures are interleaved with successes (<70%)", () => {
  const b = new CircuitBreaker(10);
  // 5 successes, 5 failures = 50% rate — should NOT trip
  for (let i = 0; i < 5; i++) {
    b.recordSuccess();
    b.recordFailure();
  }
  assert.strictEqual(b.attempts, 10);
  assert.strictEqual(b.failureRate, 0.5);
  assert.strictEqual(b.shouldTrip, false, "should not trip at 50% failure rate");
  // But consecutive is only 1 (last was failure), so no fast-trip either
});

test("CircuitBreaker: flaky provider (1 success in 5) eventually trips via rate", () => {
  const b = new CircuitBreaker(10);
  // Simulate: success, fail, fail, fail, fail (repeated)
  // After 10 attempts: 2 successes, 8 failures = 80%
  b.recordSuccess();
  b.recordFailure();
  b.recordFailure();
  b.recordFailure();
  b.recordFailure();
  b.recordSuccess();
  b.recordFailure();
  b.recordFailure();
  b.recordFailure();
  b.recordFailure();
  assert.strictEqual(b.attempts, 10);
  assert.strictEqual(b.failureRate, 0.8);
  assert.strictEqual(b.shouldTrip, true, "flaky provider should trip via rate even with intermittent successes");
});

test("CircuitBreaker: degrades at 3 consecutive failures", () => {
  const b = new CircuitBreaker();
  b.recordFailure();
  b.recordFailure();
  assert.strictEqual(b.shouldDegrade, false, "should not degrade at 2 failures");
  b.recordFailure();
  assert.strictEqual(b.shouldDegrade, true, "should degrade at 3 consecutive failures");
});

test("CircuitBreaker: degrades at >50% rate over 5+ attempts", () => {
  const b = new CircuitBreaker(10);
  b.recordSuccess();
  b.recordFailure();
  b.recordFailure();
  b.recordFailure();
  b.recordSuccess();
  b.recordFailure();
  // 4 failures out of 6 = 67% rate, consecutive = 1
  assert.strictEqual(b.attempts, 6);
  assert.strictEqual(b.failureRate, 2/3);
  assert.strictEqual(b.shouldDegrade, true, "should degrade at >50% rate over 5+ attempts");
});

test("CircuitBreaker: success resets consecutive count but rolling rate persists", () => {
  const b = new CircuitBreaker();
  b.recordFailure();
  b.recordFailure();
  b.recordFailure();
  b.recordFailure();
  assert.strictEqual(b.consecutiveFailures, 4);
  assert.strictEqual(b.shouldTrip, false);
  b.recordSuccess();
  assert.strictEqual(b.consecutiveFailures, 0);
  // Consecutive reset → no fast-trip. Only 5 attempts < 10 → no rate-trip.
  assert.strictEqual(b.shouldTrip, false);
  // But the window is still 80% failures → shouldDegrade stays true until
  // successes dilute the window. This is correct: a single success doesn't
  // mean the provider has fully recovered.
  assert.strictEqual(b.shouldDegrade, true);
});

test("CircuitBreaker: recovering provider earns back trust gradually", () => {
  const b = new CircuitBreaker(10);
  // Fill window with 8 failures, 2 successes = 80% rate → trips
  for (let i = 0; i < 8; i++) b.recordFailure();
  b.recordSuccess();
  b.recordSuccess();
  assert.strictEqual(b.shouldTrip, true, "80% rate should trip");

  // Provider recovers: 4 more successes evict 4 failures.
  // Window is now [F,F,F,F,S,S,S,S,S,S] = 40% rate → un-trips
  for (let i = 0; i < 4; i++) b.recordSuccess();
  assert.ok(b.failureRate <= 0.5, `failure rate should be <= 50%, got ${b.failureRate}`);
  assert.strictEqual(b.shouldTrip, false, "should un-trip as successes dilute the window");
  // Still degraded (>50% was the degrade threshold, but 40% < 50% and consecutive=0)
  assert.strictEqual(b.shouldDegrade, false);

  // Full recovery: 6 more successes evict the remaining failures.
  for (let i = 0; i < 6; i++) b.recordSuccess();
  assert.strictEqual(b.failureRate, 0);
  assert.strictEqual(b.shouldTrip, false);
  assert.strictEqual(b.shouldDegrade, false);
});

test("CircuitBreaker: reset clears all state", () => {
  const b = new CircuitBreaker();
  for (let i = 0; i < 5; i++) b.recordFailure();
  assert.strictEqual(b.shouldTrip, true);
  b.reset();
  assert.strictEqual(b.attempts, 0);
  assert.strictEqual(b.consecutiveFailures, 0);
  assert.strictEqual(b.shouldTrip, false);
  assert.strictEqual(b.shouldDegrade, false);
});

test("CircuitBreaker: window evicts old entries (sliding window)", () => {
  const b = new CircuitBreaker(5);
  // Fill with failures
  for (let i = 0; i < 5; i++) b.recordFailure();
  assert.strictEqual(b.attempts, 5);
  assert.strictEqual(b.failureRate, 1.0);
  // Add successes — old failures should be evicted
  for (let i = 0; i < 5; i++) b.recordSuccess();
  assert.strictEqual(b.attempts, 5);
  assert.strictEqual(b.failureRate, 0.0);
  assert.strictEqual(b.shouldTrip, false);
});
