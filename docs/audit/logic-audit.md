# AgentSwarm Logic Audit — Comprehensive Improvement List

**Date:** 2026-07-12  
**Scope:** Full engine logic review across all source modules  
**Baseline:** v0.26.0 — build clean, 430 unit tests passing  

---

## 1. Architecture & Code Structure

### 1.1 executor.ts is a 6,069-line God class
The `Executor` class owns planning, scheduling, the conductor loop, worker dispatch, verification, team spawning, code-mode pipeline (recon → research → spec → design → plan → build → gate → review → completeness → visual → clean-gate), forecast aggregation, simulation, synthesis, progress snapshots, delta coalescing, git mutex, operator control, and final report writing. This is the single largest structural risk in the project.

**Improvements:**
- **Extract an `Orchestrator` facade** that owns only the main loop, conductor turns, and scheduling. Move code-mode pipeline stages (`planCode`, `greenGate`, `codeReviewPass`, `codeCompletenessPass`, `codeVisualPass`, `finalCleanGate`, `runEnsemble`) into a dedicated `CodePipeline` module. Move forecast stages (`planForecast`, `aggregateAndLedger`, `coherenceProbe`, `simulationStage`) into a `ForecastPipeline` module. Each receives the executor via a narrow interface, not the full class.
- **Extract a `Scheduler` class** for `startReadyTasks`, `blockStuckTasks`, `drainSettled`, `runnableTasks`, `hasOpenWork`, `rootFailure`, `currentWave`, `activeWorkerCount`. This is pure scheduling logic with clear invariants and is independently testable.
- **Extract a `Blackboard` class** for notes management (`addNote`, `searchNotes`, `blackboardDigest`, claim/lock lifecycle, eviction). Currently the notes array is mutated in-place from at least 6 different call sites with duplicate eviction logic in both `makeToolCtx.addNote` and `finalizeTask` and `RunState.pushNote` — three copies of the same "keep decisions/conflicts, drop the tail" algorithm.

### 1.2 Duplicated state between Executor and RunState
The `Executor` holds `tasks`, `taskOrder`, `notes`, `questions`, `aggregates`, `repoProfile`, `codeCommit`, `buildPlan`, `acceptanceItems`, `productSpec`, etc. — and `RunState` (the journal reducer) holds the same fields. `seedFromState` manually copies ~40 fields from one to the other. This is a maintenance hazard: every new field must be added in three places (executor, state reducer, seedFromState) or resume silently loses it.

**Improvements:**
- **Introduce a shared `RunModel`** that both the live executor and the journal reducer derive from. The executor writes events; the RunModel is the authoritative in-memory projection. `seedFromState` becomes a one-liner: `this.model = state.model`.
- **Generate the `seedFromState` mapping** from a metadata table (field name → event type → setter) so a new journaled field can't be forgotten on resume.

### 1.3 No dependency injection / interface boundaries
Modules import concrete classes directly. `Executor` imports `chat`, `reconRepo`, `gitCommitGreen`, etc. This makes unit-testing the orchestration logic impossible without the full e2e mock harness.

**Improvements:**
- **Define narrow interfaces** for the LLM client (`ChatClient`), sandbox (`SandboxRuntime` already exists), journal (`JournalLike` already exists), and git operations (`GitOps`). The executor constructor takes them, enabling fast isolated tests of scheduling, verification, and synthesis without mocking `fetch`.
- **The `chat()` function is a module-level free function** with a global gate map. Inject the gate so tests can control concurrency without touching global state.

---

## 2. Concurrency & Scheduling

### 2.1 `startReadyTasks` is O(n) per scheduling tick with no priority
`startReadyTasks` calls `this.runnableTasks()[0]` in a while loop — each call scans the entire task list. With 200 tasks and a fast-settling wave, this is O(n²) per tick.

**Improvements:**
- **Maintain a ready queue** (a simple array or heap keyed by wave+creation order). When a task settles, push newly-unblocked dependents. `startReadyTasks` pops from the queue in O(1).
- **Add task priority**: critical-path tasks (integration, gate-fix) should jump the queue over cheap scouts when worker slots free up. Currently FIFO by taskOrder.

### 2.2 The conductor debounce is a fixed 2s / `settleCap` heuristic
The debounce logic (`SWARM_SETTLE_DEBOUNCE_MS=2000`, `settleCap = max(3, ceil(activeWorkers/8))`) is a static heuristic. At low parallelism it's fine; at 100+ workers it can either starve the conductor (too many settles per update) or delay it (fixed 2s quiet period while work piles up).

**Improvements:**
- **Adaptive debounce based on conductor turn latency**: if the last conductor turn took 5s, debounce for ~1s (don't serialize). If it took 500ms, debounce for 3s (batch more). Track a rolling median.
- **Flush immediately when a wave boundary completes** (all tasks in wave N settled) — the conductor needs to react to wave completion without waiting for the quiet period.

### 2.3 No backpressure on team spawning
`runTeam` creates a child `Executor` with `maxWorkers = min(teamMaxWorkers, run.maxWorkers)` and `maxTokens = min(remaining, teamBudgetTokens || remaining/4)`. Multiple teams can spawn concurrently, each consuming up to `maxWorkers` slots. The parent's `activeWorkerCount` only counts direct inflight tasks, not the children's workers — so the run can exceed `maxWorkers` effective concurrency.

**Improvements:**
- **Track effective concurrency** including team children. A team task should reserve `teamMaxWorkers` slots in the parent's `inflight` accounting, not just 1.
- **Bound total team concurrency**: at most `floor(maxWorkers / 2)` teams running simultaneously (matching the default team size of `maxWorkers/2`).

### 2.4 The git mutex is a single global promise chain
`withGit` serializes ALL git operations through one promise chain. During best-of-N ensemble, each attempt's worktree add/remove/commit goes through this mutex sequentially — fine for correctness, but the ensemble's parallelism is partly illusory: the git plumbing is serial even though the agent runs + gates are parallel.

**Improvements:**
- **Use a per-repo lock** (or per-workdir lock) instead of a single executor-wide mutex. Worktree operations on different base repos don't conflict, and operations on different worktrees (add/remove) mostly don't conflict on `.git/index.lock` — only commits do.
- **Batch worktree creation**: create all N worktrees in one locked section, then run the parallel agents unlocked, then batch-remove in one locked section.

### 2.5 Promise.race on inflight.values() creates an unhandled-rejection risk
`await Promise.race([...this.inflight.values()])` — if the first task to settle throws and a different task wins the race, the thrown rejection may go unhandled until the next `Promise.allSettled` at the end. Node may log unhandled rejection warnings.

**Improvements:**
- **Attach a `.catch(() => {})` sentinel** to each inflight promise at creation time (in `startReadyTasks`), so rejections are always handled. The `runTaskPipeline` already has try/catch internally, but defensive .catch prevents the race window.

---

## 3. Error Handling & Resilience

### 3.1 The conductor circuit breaker counts consecutive failures but resets on ANY success
`conductorFailures` increments on error and resets to 0 on success. A flaky provider that succeeds 1 in 5 calls will never trip the breaker (5 consecutive failures is unlikely with intermittent success), but the run will burn tokens on repeated failed turns with no degradation.

**Improvements:**
- **Track a failure rate** (failures / recent attempts, rolling window of 10) instead of just consecutive count. Trip at >70% failure rate over 10 attempts.
- **Degrade gracefully**: after 3 failures, reduce `maxWorkers` temporarily (fewer conductor interactions needed) and skip non-essential passes (completeness, visual).

### 3.2 Synthesis uses `new AbortController().signal` — uncancellable
The synthesis call passes `signal: new AbortController().signal` deliberately so synthesis completes even if the run was cancelled. But this means a hung provider during synthesis will run forever (no timeout, no abort). The `chat()` function has `requestTimeoutMs` as a hard ceiling, but that's 15 minutes by default.

**Improvements:**
- **Give synthesis its own deadline**: `AbortSignal.timeout(synthTimeoutMs)` where `synthTimeoutMs` is configurable (default 10 min). The retry-once + fallback report logic already handles failure.

### 3.3 The journal `drain()` can lose events on the first failure
`drain()` sets `this.buf = chunk + this.buf` on failure — but if a second `append()` happened between the `drain` call and the failure, that new event is in `this.buf` and the failed chunk is prepended. The order is correct (failed chunk first, then new events), but if `this.buf` was non-empty when `drain` started (because another `append` raced), the new events are in the `chunk` variable that was already sliced out. Actually — looking again: `const chunk = this.buf; this.buf = "";` — if an `append` fires between these two synchronous lines... it can't, JS is single-threaded. But `drain` is async and `this.chain.then(() => this.drain())` chains them, so only one drain runs at a time. This is actually safe. However:

**The real issue:** `failures` counts consecutive failures and after 5 sets `degraded = true`, but it never resets if writes succeed again. Once degraded, the run stops — even if the disk issue (full disk, permissions) was transient.

**Improvements:**
- **Auto-recover from degraded**: if a manual `flush()` succeeds after degraded was set, clear the flag and reset failures. The main loop checks `this.journal.degraded` every tick, so recovery would let the run continue.
- **Add a disk-space check** before setting degraded permanently — a full disk is the most common cause, and the error message should say "disk full" not just "journal writes failing."

### 3.4 `readPid` uses `process.kill(pid, 0)` which can throw on EPERM
On macOS/Linux, `process.kill(pid, 0)` throws `EPERM` if the process exists but is owned by another user. The catch block returns `null` (not live), which would mark a running engine as dead and allow a duplicate launch.

**Improvements:**
- **Distinguish EPERM from ESRCH**: EPERM means the process IS alive (just not ours to signal). Return the pid on EPERM, `null` only on ESRCH (no such process).

### 3.5 No graceful shutdown on SIGTERM
The engine spawns detached processes (`launchDetached`) but there's no SIGTERM handler in the engine process. A `kill <pid>` (not -9) would leave the journal without a terminal status, and the 45s stale grace period is the only recovery.

**Improvements:**
- **Install a SIGTERM/SIGINT handler** in the root executor that calls `this.cancel()` and `journal.flushSync()` before exiting. The `flushSync` method exists but is never wired to a signal.

---

## 4. Security

### 4.1 safeMode command blocking is regex-based and bypassable
The `DANGEROUS` regex list blocks `sudo`, `rm /`, `shutdown`, etc. But:
- `s\udo` or `su\do` (with escape) won't match — though bash would interpret `\` as literal, so this doesn't actually bypass.
- `rm -rf "$HOME"` matches the home regex, but `rm -rf ~/..` may not (the `~` check is `~` followed by end/slash/star, but `~/..` has `~` followed by `/` — actually this does match).
- `eval "s"+"udo ..."` or `echo c3Vkbw== | base64 -d | sh` completely bypasses the regex.
- `python -c "import os; os.system('rm -rf /')"` bypasses entirely.

**Improvements:**
- **Document safeMode as a guardrail, not a sandbox** (the README does say this, but the code comment says "blocked by safeMode" which implies enforcement). The real isolation is the sandbox runtime; safeMode is advisory.
- **Add a warning in the conductor prompt** when safeMode is on and the mission is code mode on a real directory, so the conductor avoids destructive patterns proactively.
- **Consider a syscall-level approach** for host runs: run agent shells under a restricted user, or use `prlimit`/`setrlimit` to prevent fork bombs. This is a bigger change but would make host mode genuinely safe.

### 4.2 Secret env scrubbing is incomplete
`SECRET_ENV_KEYS` lists known key envs, but any custom env the operator set (e.g. `DATABASE_URL`, `STRIPE_SECRET_KEY`) leaks into agent shell commands on the host runtime. The agent could exfiltrate them via `curl`.

**Improvements:**
- **Scrub ALL env vars matching a denylist pattern** (`/KEY|SECRET|TOKEN|PASSWORD|PASS|CREDENTIAL|PRIVATE/i`) in addition to the known list. This is aggressive but safer for host mode.
- **Alternatively, use an allowlist** (PATH, HOME, LANG, TERM, SHELL, + whitelisted) instead of a denylist for host shell execution. This is the industry-standard approach for sandboxed execution.

### 4.3 The `resolveWrite` realpath check is host-only and skipped for remote sandboxes
For remote sandboxes (`localFs = false`), `resolveWrite` returns the raw `abs` without any path confinement check. An agent on an E2B sandbox could write to `/etc/passwd` or `~/.ssh/authorized_keys`.

**Improvements:**
- **Enforce workdir confinement on remote sandboxes too**: check `path.posix.rel(workdir, abs)` doesn't start with `..`. The realpath check can't work remotely, but a lexical confinement check still prevents most attacks.
- **Run remote sandboxes as a non-root user** (E2B's `base` template runs as `user`, but the image config should be verified).

### 4.4 API keys stored in plaintext JSON
`config.json` is written with mode 0o600, but the keys are plaintext. A backup, a sync tool, or a shared filesystem exposes them.

**Improvements:**
- **Use the OS keychain** (macOS Keychain, Linux Secret Service, Windows Credential Manager) via a lightweight native addon or `keytar`. Fall back to the encrypted file if unavailable.
- **At minimum, support an env-only mode** where keys are never written to disk — `DEEPSEEK_API_KEY` env vars already work, but the hub's Settings page writes to the file.

---

## 5. Forecasting & Calibration

### 5.1 The extremization exponent k is a fixed default with crude learning
`forecastExtremizeK` defaults to 2.5 and is learned from the ledger once it has 20+ resolved binary forecasts. But:
- The learning (`fitExtremizeK`) uses a grid search over [1, 4] in 0.1 steps — coarse.
- There's no Bayesian shrinkage toward the default when the sample is small; 20 is an arbitrary threshold.
- The same k is used regardless of question difficulty or panel size.

**Improvements:**
- **Use a proper optimizer** (Brent's method or golden-section search) instead of a grid, for continuous k.
- **Apply Bayesian shrinkage**: blend the learned k toward 2.5 with weight proportional to `n / (n + priorStrength)`, where `priorStrength` ~ 30. This prevents a small-sample fluke from dominating.
- **Condition k on panel size**: a 3-person panel needs more extremization than a 7-person panel (more information per member). The literature suggests k ≈ 1 + 1/n for n panelists.

### 5.2 The market anchor's same-question check is a single cheap-model YES/NO call
The `marketAnchor` uses an 8-token max response from the cheap model to verify the market is the same question. This is the weakest link in the anchor pipeline — a wrong YES anchors the forecast to an unrelated market price, which is worse than no anchor.

**Improvements:**
- **Require a structured response**: instead of YES/NO, ask the model to output `SAME|DIFFERENT|UNCERTAIN` and reject UNCERTAIN. Add a second confirmation with the resolution criteria side-by-side.
- **Add a monetary-amount / unit check**: if the question is about "$X billion" and the market is about "X million", the term overlap passes but the magnitudes don't. A simple numeric extraction + comparison would catch this.

### 5.3 The coherence probe runs once with a single inverted framing
`coherenceProbeOne` runs one engine-owned agent arguing the inverted question. If this probe's forecast is extreme (e.g. 95% when the panel says 30%), it shifts the aggregate — but there's no check whether the probe's argument is actually grounded or just contrarian for its own sake.

**Improvements:**
- **Gate the probe's influence on evidence quality**: if the probe cites 0 sources or its rationale is <100 words, cap its weight at 0.5x. A probe that just argues the opposite without evidence shouldn't move the needle.
- **Run 2-3 probes with different inversion angles** (not just "argue NO instead of YES", but "argue the resolution criteria will be met on a technicality", "argue the timeline slips", etc.) and aggregate them like a mini-panel.

### 5.4 The ledger scoring doesn't track per-method calibration decay
`fitRecalibration` and `methodWeights` fit on ALL resolved history. But a method that was well-calibrated in 2024 may have degraded in 2026 (model change, data drift). There's no time decay or recency weighting.

**Improvements:**
- **Add exponential time decay** to the ledger fitting: weight each resolved entry by `exp(-Δt / halfLife)` where `halfLife` ~ 180 days. Recent resolutions matter more for current calibration.
- **Track per-method Brier scores over time** and surface a "method performance trend" in the UI so the operator can see if a method is degrading.

### 5.5 The scenario simulation's Gaussian copula assumes normal marginals
The simulation uses a Gaussian copula to correlate drivers, which assumes the copula captures the dependence structure. For fat-tailed drivers (financial crashes, political events), the Gaussian copula underestimates tail co-movement — the exact failure mode of the 2008 CDO crisis.

**Improvements:**
- **Offer a t-copula option** (the Student-t numerics already exist in simulation.ts) for finance/economic simulations. The t-copula has heavier tails and is the standard fix for Gaussian copula tail risk.
- **Add a tail-dependence diagnostic**: compute the empirical lower-tail dependence coefficient from the simulation output and flag it if it's near zero for drivers that should be crash-correlated.

---

## 6. Code Mode

### 6.1 The green gate runs build → typecheck → test sequentially with no parallelism
`runGateChecks` runs each check one at a time. For a large project, `npm run build` (60s) + `tsc --noEmit` (30s) + `npm test` (120s) = 210s per gate round. With 2 gate rounds + completeness + visual + clean gate, that's 1000+ seconds of serial gate time.

**Improvements:**
- **Run typecheck and test in parallel** when the build succeeds (they're independent given a built tree). Build must go first, but typecheck and test can overlap.
- **Cache the build between gate rounds**: if the diff since the last green gate is empty (no tasks settled), skip the gate entirely. Currently `greenGate` always runs after `mainLoop` returns.

### 6.2 The best-of-N ensemble doesn't share the spec test suite across attempts
Each ensemble attempt gets the same `system` prompt with the same spec test file, but the attempts run in isolated worktrees. If the spec test author task (T1) wrote tests in the main worktree, the ensemble attempts (which branch from HEAD after a snapshot commit) DO see them — but only if the snapshot commit included T1's work. If T1 hasn't settled yet, the attempts have no spec tests to validate against, and the gate judges only on "does it compile."

**Improvements:**
- **Wait for the spec task to settle before starting ensemble tasks** that depend on it. The dependency graph should already enforce this (`deps: [specTaskId]`), but verify that `runEnsemble` checks `task.deps` are all `done` before branching.
- **Inject the spec test file contents directly** into the ensemble attempt's system prompt as a fallback, so even if the worktree is stale, the attempt knows what tests it needs to pass.

### 6.3 The no-stub scan is purely lexical
`scanStubs` in codeintel.ts flags `TODO`, `FIXME`, `href="#"`, empty handlers, `console.log`-only functions, `alert()`-only handlers. This catches obvious stubs but misses:
- Functions that return hardcoded values (`return 42; // TODO: calculate`)
- Functions that call a mock service (`fetch('/api/mock')`)
- UI components that render a placeholder (`<div>Coming soon</div>`)

**Improvements:**
- **Add a "behavioral stub" heuristic**: a function whose body is a single return statement with a literal, or a component that renders only static text, is suspect. Flag these for the completeness critic.
- **Cross-reference with the acceptance criteria**: if a criterion says "user can upload a file" and the stub scan finds no `input[type=file]` or `FormData` in the diff, that's a missing capability, not just a stub.

### 6.4 The visual parity pass screenshots one viewport
`codeVisualPass` renders the app and screenshots it, but there's no indication it tests multiple viewport sizes (mobile, tablet, desktop). A responsive app may look correct at 1280px but be broken at 375px.

**Improvements:**
- **Screenshot at 3 viewports** (375px, 768px, 1280px) and compare each. The vision model can assess all three in one call.
- **Add a "responsive breakpoint" check**: if the CSS has `@media` queries, verify the layout changes between breakpoints by comparing the 375px and 1280px screenshots for visible differences.

### 6.5 commit-on-green commits the whole tree, not just the task's files
`gitCommitGreen` does `git add -A` and commits everything. If two tasks settle simultaneously (both verified), only the first one's `commitGreen` runs (the `inflight.size > 1` guard), and the second task's changes get swept into the first commit. This is documented as intentional, but the commit message only names the first task.

**Improvements:**
- **Stage only the verified task's owned files**: `git add <task.ownedFiles>` instead of `git add -A`. This gives precise per-task commits and a clean `git log` that maps commits to tasks.
- **Fall back to `git add -A`** only when the task has no `ownedFiles` (non-code tasks, research mode).

---

## 7. Provider & API Layer

### 7.1 The global CallGate map is keyed by baseUrl, not by provider+key
Two different API keys for the same provider (e.g. two OpenAI accounts) share the same gate because the key is `cfg.baseUrl`. This means they share a concurrency ceiling and rate-limit backoff, even though they're independent accounts with separate rate limits.

**Improvements:**
- **Key the gate by `baseUrl + apiKeyHash`** (first 8 chars of a sha256 of the key). Different keys → independent gates and rate-limit handling.
- **This matters for OpenRouter** where different keys may have different rate tiers.

### 7.2 No streaming error recovery — a mid-stream failure loses all progress
`chatOnce` reads the SSE stream in a for-loop. If the connection drops at token 500 of a 1000-token response, the entire call fails and retries from scratch. The retry sends the same prompt again, paying for the first 500 tokens twice.

**Improvements:**
- **For non-tool-call responses**, consider accepting the partial content on a mid-stream disconnect (if `finishReason` is not "stop", the partial may still be usable for the agent loop's nudging logic). This is risky for tool calls (incomplete JSON) but safe for prose.
- **Track the retry cost** and log a warning when a single call's total cost (including retries) exceeds 2x the expected cost.

### 7.3 The usage estimation fallback is crude
When the API doesn't return a usage chunk, `chatOnce` estimates `promptTokens = ceil(inChars / 3.5)` and `completionTokens = ceil(outChars / 3.5)`. The 3.5 chars/token ratio is a rough average — code-heavy prompts are closer to 2.5, prose closer to 4. This systematically overestimates code token costs and underestimates prose.

**Improvements:**
- **Use a better heuristic**: `2.5 for code-heavy content, 4.0 for prose`. Or just use 3.0 as a middle ground.
- **Track the estimation error**: when a real usage chunk IS available, compare it to the estimate and log the ratio. Over time, calibrate the constant per provider.

### 7.4 No provider-specific retry-After parsing for 429
The `ApiError` extracts `Retry-After` as `Number(res.headers.get("retry-after"))`, but some providers send a date string instead of seconds, and some send `retry-after-ms` or `x-ratelimit-reset`. The current code only handles the numeric-seconds case.

**Improvements:**
- **Parse `Retry-After` as both seconds and HTTP-date** (per RFC 7231). Check `x-ratelimit-reset-requests` and `x-ratelimit-reset-tokens` (OpenAI's headers).
- **Log the rate-limit headers** so the operator can see which limit is being hit (requests per minute vs tokens per minute).

---

## 8. Web Search & Data Tools

### 8.1 The web cache is unbounded and per-run only
`webCache` is a `Map<string, Promise<string>>` that grows without bound for the duration of a run. A 200-task research run with deep search can cache thousands of pages, consuming hundreds of MB of memory.

**Improvements:**
- **Add an LRU eviction** with a configurable max size (default 500 entries). The cache key is the URL; evict the least recently accessed.
- **Share the cache across runs** in the same workspace (for code-chat sessions that re-research the same product). A persistent disk-backed cache in `~/.agentswarm/webcache/` keyed by URL hash.

### 8.2 Search engine scraping has no rotating user agent or proxy support
The `UA` constant is a single Chrome user agent. DuckDuckGo and Bing may rate-limit or block it after sustained scraping from one IP.

**Improvements:**
- **Rotate among 3-4 realistic UAs** (Chrome, Firefox, Safari, recent versions).
- **Support an optional proxy configuration** (`cfg.searchProxy`) for operators running large research missions.
- **Add a retry with backoff** when a search engine returns a CAPTCHA page (detect the title/content).

### 8.3 No content-type or size guard on fetch_url
`fetchUrl` fetches a URL and processes the response, but there's no check for `Content-Type` or `Content-Length`. A 500MB binary download (video, ISO) would be read into memory and processed as text.

**Improvements:**
- **Check `Content-Type`** and refuse non-text responses (images, videos, application/octet-stream) with a clear message.
- **Enforce a max response size** (default 10MB) by aborting the fetch when the body exceeds the limit. The `ReadableStream` API supports this.

---

## 9. Testing & Quality

### 9.1 No integration tests for the core orchestration loop
The 430 unit tests cover pure functions (numerics, searchcore, config, forecast math, codeintel detection) but there are zero tests for the executor's main loop, conductor turn, task pipeline, verification, or scheduling. The only integration test is `e2e.js` which uses a mock DeepSeek and takes minutes to run.

**Improvements:**
- **Add a `MockChatClient`** that returns scripted responses (tool calls, prose, errors) and write tests for:
  - The conductor loop: spawn → settle → spawn → finish
  - Verification: worker reports → verifier fails → retry → passes
  - Budget exhaustion: tasks stop, synthesis runs with reserve
  - Stuck tasks: failed dep → blocked chain → conductor re-plans
  - Team spawning: team task → child executor → consolidated report
- **Test the scheduler independently** with a task graph and verify wave computation, dependency resolution, and `blockStuckTasks` fixpoint.

### 9.2 No tests for resume / crash recovery
`seedFromState` and the resume path are completely untested. A bug in the 40-field manual mapping would silently lose state on resume.

**Improvements:**
- **Write a resume test**: create a run, seed some tasks as done + some as in-flight, serialize to a journal, create a new executor, call `seedFromState`, and verify all fields match.
- **Test the `RunState.apply` reducer** for every event type — it's a pure function and trivially testable, but only `state.test.js` covers a subset.

### 9.3 No performance / scale tests
The `scale.test.js` exists but only tests that the state reducer handles 500 tasks. There's no test for:
- 200 concurrent inflight promises
- 10,000 journal events (file size, read time)
- 100-agent delta coalescing

**Improvements:**
- **Add a benchmark suite** that measures: main loop tick time at 100/200/500 tasks, journal replay time at 1k/10k/50k events, conductor history trim time. Track regressions.

### 9.4 Type safety gaps
Several `as any` and `Record<string, unknown>` casts in the executor, especially around event payloads (`ev.meta as RunMeta`, `ev.task as Task`). The `SwarmEvent` type is a loose union of `{ type: string; [key: string]: unknown }` rather than a discriminated union, so the compiler can't catch a typo in a payload field.

**Improvements:**
- **Make `SwarmEvent` a proper discriminated union** with per-type payload types. This is a large refactor but would catch dozens of potential bugs at compile time.
- **Replace `safeArgs`** (which silently returns `{}` on parse failure) with a version that logs the malformed JSON, so debugging conductor tool-call issues is easier.

---

## 10. Observability & Debugging

### 10.1 No structured logging — everything goes to the journal as strings
The journal records `log` events with `{ level, msg }` where `msg` is a formatted string. There's no structured data for programmatic analysis (e.g. "how long did each gate round take?" requires parsing the log text).

**Improvements:**
- **Add structured fields to log events**: `{ level, msg, kind: "gate"|"budget"|"verify"|"conductor", durationMs, taskId }`. The UI and CLI can then filter and aggregate.
- **Emit timing events**: `gate.start` / `gate.end` with the check names and durations, so the UI can show a gate timing breakdown.

### 10.2 No token-per-task tracking
Usage is tracked per-model (`usageByModel`) and per-run (`totalUsage`), but not per-task. An operator can't see which task consumed the most tokens to identify inefficiency.

**Improvements:**
- **Track `task.usage`** by accumulating the `onUsage` callback's delta while a task is in flight. Display it in the task detail view.
- **Surface the top-5 token-consuming tasks** in the final report's metadata section.

### 10.3 The conductor's reasoning is discarded after trimming
`trimConductorHistory` zeros out `reasoning_content` on old assistant messages and clips content to 400 chars. This is necessary for context management, but it means the conductor's strategic reasoning is lost forever — you can't audit why it made a particular spawning decision.

**Improvements:**
- **Save the full conductor reasoning to the journal** before trimming: `conductor.say` already clips to 4000 chars, but the reasoning_content is not journaled at all. Add a `conductor.reasoning` event type with the full text (optional, behind a config flag for journal size concerns).

---

## 11. UX & Operator Experience

### 11.1 No way to pause a run (only cancel)
The control protocol supports `cancel` and `note`, but not `pause`. A long research run can't be suspended to free the GPU / API budget for something urgent, then resumed later.

**Improvements:**
- **Add a `pause` control message** that sets a flag checked by the main loop. The loop stops starting new tasks, waits for inflight to drain, then suspends. `resume` re-enters the loop. This is close to the existing resume mechanism but without a process restart.

### 11.2 No per-task cost estimate before launch
The conductor spawns tasks without knowing how much each will cost. An operator watching a run burn through budget can't tell if the next wave will be $0.50 or $5.00.

**Improvements:**
- **Estimate per-task cost** from the historical average for that role (researcher: ~15k tokens, coder: ~40k tokens, etc.) and display it in the task table. The conductor can use this to prioritize when budget is tight.

### 11.3 The final report has no machine-readable summary
The final report is markdown + HTML. There's no JSON sidecar with the structured results (task statuses, sources, artifacts, forecast numbers) for programmatic consumption or integration with other tools.

**Improvements:**
- **Write a `final-report.json`** alongside the markdown, containing: run meta, task list with statuses/reports/artifacts, sources, forecast aggregates, total usage/cost, gate results. This enables CI integration and programmatic post-processing.

---

## 12. Specific Logic Bugs & Edge Cases

### 12.1 `trimConductorHistory` can splice into an orphaned tool result
After `this.conductorMessages.splice(2, 1)`, the while loop removes leading tool results at index 2. But if the spliced message was an assistant message with tool_calls, the tool results that follow it are now orphaned (no preceding assistant turn with matching tool_call_ids). Most APIs will reject this. The `setLedger` that follows inserts a user message at position 1, but the orphaned tool results at position 2+ remain.

**Improvement:** After splicing an assistant message, also splice any immediately following tool messages whose `tool_call_id` doesn't match any remaining assistant's `tool_calls`. Or: replace orphaned tool results with a user message summarizing them.

### 12.2 `blockStuckTasks` can block a task whose dep later becomes "done"
`blockStuckTasks` runs in a fixpoint, marking tasks as blocked when a dep is failed/blocked. But if the conductor re-spawns a failed dep (creating a new task with a new id), the blocked task's `deps` still reference the OLD failed task id. The new task has a different id, so the blocked task stays blocked forever — the conductor would need to spawn a new version of the blocked task too.

**Improvement:** When the conductor spawns a task with the same objective as a blocked task, either: (a) auto-unblock the old task and re-point its deps to the new dep, or (b) document that blocked tasks are terminal and the conductor must re-spawn them. Option (b) is simpler and may already be the intent, but it should be explicit in the prompt.

### 12.3 `estimateMessages` uses a fixed 3.5 chars/token + 6 tokens/message
The token estimate doesn't account for tool schemas (which add to the prompt but aren't in `messages`), system prompt length variations, or reasoning_content on re-sent assistant turns. A conductor with 6 tools and a 2000-token system prompt underestimates by ~2000 tokens.

**Improvement:** Include the tool schemas' JSON length in the estimate. Add the system message's length explicitly (it's in `messages[0]` but the per-message overhead of 6 tokens is too low for a 2000-token system message — actually it IS counted via `m.content?.length ?? 0`, so this is fine). The tool schemas are the main miss.

### 12.4 `handleSpawn` doesn't validate that `deps` reference real tasks in the FULL set
Deps are validated against `allowed = new Set([...this.tasks.keys(), ...batchIds.slice(0, i)])`. But if a dep references a task from a PREVIOUS batch that was accepted but later deleted (not possible in current code — tasks are never deleted), it would still be valid. This is currently safe but fragile.

**Improvement:** No change needed now, but document the invariant that tasks are never removed from `this.tasks`.

### 12.5 The `rid()` counter wraps at 1296 (36²)
`ridCounter = (ridCounter + 1) % 1296` — within a single process, if 1296+ ids are generated in the same 36-based timestamp window (same second), collisions are possible. The timestamp is `Date.now().toString(36)` which changes every ~1ms, so in practice the collision window is 1296 ids per millisecond — unlikely but not impossible in a burst.

**Improvement:** Use a larger counter modulus (e.g. 46656 = 36³) or include `process.pid` in the id for cross-process uniqueness.

### 12.6 `compact()` can produce a tail starting with an assistant message that has tool_calls but no following tool results
The compaction slices `messages.slice(cut)` where `cut` is adjusted to not start on a tool result. But it doesn't check that the tail doesn't start on an assistant message with tool_calls whose tool results were in the compacted middle. If the cut lands between an assistant tool-call message and its tool results, the tail has orphaned tool_calls.

**Improvement:** After finding `cut`, also skip forward past any assistant message at `cut` that has `tool_calls` but whose tool results are all before `cut`.

---

## 13. Performance

### 13.1 `blackboardDigest` scans all notes on every conductor update
`blackboardDigest` filters `this.notes` for pinned (decisions/conflicts) and takes the last 80. This is O(n) per call, called on every `appendConductorUpdate`. With 4000 notes (the cap), that's 4000 filter operations per conductor turn.

**Improvement:** Maintain two separate arrays: `pinnedNotes` (decisions/conflicts, unbounded) and `recentNotes` (everything else, ring buffer of 80). `blackboardDigest` concatenates them in O(1).

### 13.2 `taskTable` recomputes the wave collapse on every call
`taskTable` is called in `appendConductorUpdate` and `conductorUpdate`. When there are >30 settled tasks, it collapses by wave — scanning all tasks, grouping by wave, and formatting. This is O(n) per call, called every conductor turn.

**Improvement:** Cache the collapsed table and invalidate it only when a task status changes. Or precompute the wave grouping when tasks are created/updated.

### 13.3 The journal `drain()` is called on every `append()`
Every event triggers `this.chain = this.chain.then(() => this.drain())`. For a burst of 100 events (a wave settling), this creates 100 promise callbacks, each calling `appendFile`. The `buf` coalescing helps, but the promise chain overhead is O(n) callbacks.

**Improvement:** Use a single debounced `drain` (e.g. `setTimeout(drain, 10)`) instead of chaining per append. The `flushSync` method handles the exit case.

---

## 14. Missing Features (Industry-Leading Gaps)

### 14.1 No human-in-the-loop checkpointing for high-stakes decisions
The conductor can spawn tasks, spend budget, and finish without operator approval. Code mode has plan approval (`awaitPlanApproval`), but research and forecast modes don't. A research mission that's about to spend $50 on a 200-task wave has no approval gate.

**Improvements:**
- **Add a configurable approval threshold**: if the estimated cost of the next wave exceeds `approvalThreshold` (default $0 = off), pause and show the plan for approval before spawning.
- **Add a "review before synthesis" checkpoint** for strict mode: the operator reviews the task results and can request changes before the final report is written.

### 14.2 No streaming partial results to the operator
The operator sees deltas (text/think) and tool calls, but there's no "here's what we know so far" partial answer until the final report. For a 30-minute research run, the operator gets nothing actionable until the end.

**Improvements:**
- **Emit a "findings so far" digest** every N settled tasks (the `maybeSnapshot` mechanism exists but writes a file — surface it in the UI as a live "preliminary results" panel).
- **For forecast mode**, show the panel's forecasts as they arrive (the UI already visualizes the panel spread, but only after aggregation — show individual panelists as they submit).

### 14.3 No model routing / Mixture-of-Agents
All workers use the same model (or cheap/strong tiers). There's no capability to route specific task types to the best model for that type (e.g. code generation → Claude, reasoning → DeepSeek-R1, fast extraction → GPT-5.1-mini).

**Improvements:**
- **Add per-role model defaults**: `cfg.modelForRole.researcher`, `cfg.modelForRole.coder`, etc. The `resolveModel` function already has tiers; extend it with role-based routing.
- **Support multi-provider routing**: a single run could use DeepSeek for workers, OpenAI for the conductor, and Anthropic for the verifier — each with its own credentials and rate limits. This requires per-call provider resolution (already partially supported via `resolveVisionModel`).

### 14.4 No structured output / JSON mode for the conductor
The conductor's `spawn_tasks` tool uses a JSON schema, but the underlying `chat()` call doesn't set `response_format: { type: "json_object" }` or use OpenAI's structured output mode. A model that wraps tool-call arguments in prose will fail `safeArgs` and silently get `{}`.

**Improvements:**
- **Enable structured output mode** for providers that support it (OpenAI, DeepSeek) when the call includes tools. This guarantees valid JSON tool-call arguments.
- **Fall back gracefully**: the current `safeArgs → {}` is silent; at minimum log the malformed arguments so the operator can debug.

### 14.5 No retry budget per task — all retries share the same `verifyMaxAttempts`
A task that fails verification 2 times (the default max) is permanently failed. There's no way to say "this is a critical integration task, retry up to 5 times" vs "this is a cheap scout, retry once."

**Improvements:**
- **Add a `maxAttempts` field to TaskSpec** so the conductor can set per-task retry budgets. Default to `cfg.verifyMaxAttempts`; allow override up to 5.
- **Track retry history** in the task object (attempts, failure reasons, time spent) for the UI.

### 14.6 No diff-aware context for code workers
A code worker gets the full repo listing (`topListing`) and the repo map, but not the specific diff of what's changed so far in this run. A worker editing a file that was modified by a prior task doesn't see the prior changes — it sees the current file content (which is correct), but it doesn't know WHAT changed or WHY, which leads to reverts and conflicts.

**Improvements:**
- **Inject a "recent changes" digest** into the worker's system prompt: the last 5 file modifications (file + one-line summary of what changed) from the journal's `tool.call` events. This gives workers context about the run's trajectory.
- **For dependent code tasks**, include the dep task's `filesTouched` list with a one-line "what was added/changed" summary — currently `depReportsFor` includes the full report but not a structured file-change digest.

### 14.7 No automatic dependency inference
The conductor must manually specify `deps` for every task. For a 50-task build plan, getting the dependency graph right is error-prone — a missing dep means a task starts before its input is ready; a spurious dep means unnecessary serialization.

**Improvements:**
- **Auto-infer deps from file ownership**: if task A owns `src/api.ts` and task B owns `src/client.ts` that imports from `src/api.ts`, suggest B depends on A. The repo map already has import information.
- **Validate the dep graph at spawn time**: warn the conductor if a task has no deps but its owned files are imported by another task (potential race).

---

## Summary Priority Matrix

| Priority | Improvement | Impact |
|----------|------------|--------|
| **P0 — Critical** | 12.1 Orphaned tool results in trimConductorHistory | Can crash the conductor on long runs |
| **P0** | 12.6 Orphaned tool_calls in compact() | Can crash agent on context compaction |
| **P0** | 3.4 EPERM in readPid → false "not live" | Duplicate engine launches |
| **P0** | 4.3 No path confinement on remote sandboxes | Security: arbitrary file write on E2B/Modal/Vercel |
| **P1 — High** | 1.1 Decompose the 6K-line Executor | Maintainability, testability |
| **P1** | 2.1 O(n²) scheduling | Performance at scale (200+ tasks) |
| **P1** | 3.1 Flaky conductor circuit breaker | Token waste on flaky providers |
| **P1** | 9.1 No orchestration integration tests | Regression risk on every change |
| **P1** | 9.2 No resume tests | Silent state loss on crash recovery |
| **P1** | 4.2 Incomplete secret env scrubbing | Credential exfiltration on host mode |
| **P1** | 7.1 CallGate keyed by baseUrl only | Wrong rate-limit handling for multi-key setups |
| **P1** | 14.4 No structured output mode | Silent tool-call failures |
| **P2 — Medium** | 5.1-5.5 Forecasting improvements | Calibration quality |
| **P2** | 6.1-6.5 Code mode improvements | Build quality and speed |
| **P2** | 2.3 Team concurrency backpressure | Effective concurrency exceeding cap |
| **P2** | 3.5 SIGTERM handler | Clean shutdown |
| **P2** | 10.1-10.3 Observability | Debugging and auditing |
| **P2** | 14.1-14.3 Missing features | Industry-leading gaps |
| **P3 — Polish** | 8.1-8.3 Web search robustness | Reliability under load |
| **P3** | 13.1-13.3 Performance micro-optimizations | Marginal speed gains |
| **P3** | 11.1-11.3 UX improvements | Operator experience |
| **P3** | 12.5 rid collision window | Theoretical edge case |

---

*This audit covers the engine logic as of v0.26.0. Each improvement is grounded in specific code paths read during the review. The codebase is well-structured for its scope and demonstrates sophisticated engineering (the AIMD rate limiter, the journal-as-truth pattern, the commit-on-green resume strategy, and the forecast calibration pipeline are all notable). The improvements above would move it from "excellent hobby project" to "industry-leading production system."*
