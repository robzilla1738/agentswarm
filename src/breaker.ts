/**
 * Rolling-window circuit breaker for the conductor (and any orchestration-level
 * LLM call loop). Replaces the consecutive-failure-only breaker that could spin
 * forever on a flaky provider: a provider that succeeds 1 in 5 calls never hits
 * 5 consecutive failures, yet the run burns tokens on repeated doomed turns.
 *
 * Design:
 *  - A sliding window of the last N attempt outcomes (success/failure).
 *  - **Fast-trip**: 5+ consecutive failures trip immediately (a hard outage).
 *  - **Rate-trip**: >70% failure rate over a full window of 10 trips a flaky
 *    provider that interleaves successes with failures.
 *  - **Degrade**: 3+ consecutive failures or >50% rate over 5+ attempts signals
 *    a struggling provider — the executor reduces effective parallelism and
 *    skips non-essential passes (completeness, visual) to minimize the conductor
 *    interactions that are the bottleneck.
 *  - **Recover**: any success resets the consecutive count; the window keeps
 *    rolling so a recovering provider earns back trust gradually (the rate
 *    naturally drops as successes dilute the window).
 */
export class CircuitBreaker {
  private window: boolean[] = []; // true = success, false = failure
  private readonly windowSize: number;
  private consecutive = 0;

  constructor(windowSize = 10) {
    this.windowSize = Math.max(3, windowSize);
  }

  recordSuccess(): void {
    this.window.push(true);
    if (this.window.length > this.windowSize) this.window.shift();
    this.consecutive = 0;
  }

  recordFailure(): void {
    this.window.push(false);
    if (this.window.length > this.windowSize) this.window.shift();
    this.consecutive++;
  }

  /** Fraction of the window that are failures (0–1). */
  get failureRate(): number {
    if (!this.window.length) return 0;
    let n = 0;
    for (const s of this.window) if (!s) n++;
    return n / this.window.length;
  }

  /** Total attempts recorded in the window. */
  get attempts(): number {
    return this.window.length;
  }

  /** Current consecutive failure streak (reset by any success). */
  get consecutiveFailures(): number {
    return this.consecutive;
  }

  /**
   * Whether the breaker should trip (end the run). Fast-trip on 5 consecutive,
   * rate-trip on >70% over a full window.
   */
  get shouldTrip(): boolean {
    return this.consecutive >= 5 || (this.attempts >= this.windowSize && this.failureRate > 0.7);
  }

  /**
   * Whether the executor should degrade (reduce parallelism, skip non-essential
   * passes). 3+ consecutive or >50% over 5+ attempts.
   */
  get shouldDegrade(): boolean {
    return this.consecutive >= 3 || (this.attempts >= 5 && this.failureRate > 0.5);
  }

  /** Reset all state (used on resume). */
  reset(): void {
    this.window = [];
    this.consecutive = 0;
  }
}
