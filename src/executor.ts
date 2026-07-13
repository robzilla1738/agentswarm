import * as fs from "fs";
import * as path from "path";
import * as net from "net";
import { AgentOutcome, estimateMessages, pruneOrphanedToolMessages, runAgent } from "./agent";
import { CircuitBreaker } from "./breaker";
import { Blackboard, SwarmNote } from "./blackboard";
import { ChatClient, ExecutorDeps } from "./interfaces";
import { Scheduler } from "./scheduler";
import { SwarmConfig, contextLimitFor, resolveVisionModel, runDir } from "./config";
import { ControlReader } from "./control";
import { ChatMsg, ChatResult, ToolSchema, chat, gateFor, isFatalAuthError, validateAuth } from "./deepseek";
import { JournalLike, TeamJournal } from "./journal";
import {
  CONDUCTOR_READ_REPORT_TOOL,
  SUBMIT_FINAL_TOOL,
  UPDATE_PLAN_TOOL,
  SET_PHASE_TOOL,
  SPAWN_TASKS_TOOL,
  WAIT_TOOL,
  FINISH_TOOL,
  REPORT_TOOL,
  VERDICT_TOOL,
  ToolCtx,
  submitForecastTool,
  synthToolset,
  verifierToolset,
  workerToolset,
  codeWorkerToolset,
  codeVerifierToolset,
} from "./tools";
import {
  acceptanceCriteriaSplitPrompt,
  aggregateBlock,
  budgetLine,
  codeConductorAddendum,
  codeReviewPrompt,
  codeParityPrompt,
  codeSynthAddendum,
  completenessPrompt,
  planBuildSpecPrompt,
  researchTriagePrompt,
  productSpecPrompt,
  specCritiquePrompt,
  specRevisePrompt,
  renderSpecMd,
  renderSpecForPrompt,
  stackLine,
  PLAN_PERSPECTIVES,
  designSpecBlock,
  designKnowledgePrompt,
  visualParityPrompt,
  conductorInitialUpdate,
  conductorSystem,
  conductorUpdate,
  depReportBlock,
  FORECASTER_KICKOFF,
  forecastConductorAddendum,
  forecastPlanPrompt,
  forecastSynthAddendum,
  questionBlock,
  reportBlock,
  sharpenQuestionPrompt,
  simStructurePrompt,
  simulationBlock,
  synthCheckPrompt,
  synthSystem,
  SYNTH_KICKOFF,
  taskTable,
  verifierSystem,
  VERIFIER_KICKOFF,
  workerSystem,
  WORKER_KICKOFF,
} from "./prompts";
import {
  aggregateBinary,
  aggregateMc,
  aggregateQuantiles,
  appendLedger,
  applyAsymmetricDilation,
  applyRecalibration,
  applyMcRecalibration,
  blendOptionProbs,
  blendQuantiles,
  blendQuantilesWithMarket,
  blendWithMarket,
  calibrationBlock,
  canonicalMethodLabel,
  chooseExtremizeK,
  chooseExtremizeKMc,
  chooseMarketWeight,
  chooseSimulationWeight,
  chooseSportsMarketWeight,
  preSimBinaryHeadline,
  clampProb,
  clampMarketProb,
  daysToIso,
  evidenceOverlap,
  extractMethodLabel,
  extractQuestionRef,
  fitIntervalCalibration,
  fitMcRecalibration,
  fitRecalibration,
  ISO_DATE,
  isoToDays,
  type LedgerCreated,
  liquidityFactor,
  loadLedger,
  MANIFOLD_VOLUME_DISCOUNT,
  isTimingMission,
  lineToQuantiles,
  methodWeights,
  monotoneQuantiles,
  normalizeOptionProbs,
  parseForecastPlan,
  parseQuestionJson,
  parseSimStructure,
  scaleK,
  sportsWinnerMarket,
  TIMING_KINDS,
  validateForecastAnalytics,
  validateSimStructure,
} from "./forecast";
import { MarketHit, marketOdds } from "./datatools";
import { runSimulation } from "./simulation";
import { detectDomain, packById } from "./domains/registry";
import type { DomainCtx, IntentMatch } from "./domains/pack";
import { getModel } from "./models";
import { appendMemory, memoryBlock } from "./memory";
import { loadSessionMeta, sessionContextBlock } from "./session";
import { canonicalizeUrl } from "./searchcore";
import { aggregateSources, renderFinalHtml, sourcesBlock } from "./report";
import { SandboxRuntime, createSandbox } from "./sandbox";
import { RunState } from "./state";
import { buildRepoMap, codeCacheCleanCommand, coerceBuildModules, coerceProductSpec, detectServeCommand, formatCheckResult, formatStubFindings, gitAddWorktree, gitCommitGreen, gitDiffSince, gitMergeWorktreeBranch, gitPrepare, gitRemoveWorktree, gitResetTo, isWebApp, parseCheckOutput, partitionWaves, reconRepo, scanStubs, serveDaemonCommand } from "./codeintel";
import { browserAvailable, HeadlessBrowser, DeadControl } from "./browser";
import { appendRepoFacts, loadRepoFacts, manifestHash, mergeConfirmedCommands, repoKey } from "./codeledger";
import { webSearch, fetchUrl, SearchHit } from "./webtools";
import { crawlSite, resolveCrawlBackend } from "./crawltools";
import { AcceptanceItem, AggregateForecast, BuildModule, BuildPlan, BuildPlanCandidate, CodeCommands, CodeDepth, CodeGateResult, DomainId, FittedParams, Forecast, ForecastQuestion, MarketAnchor, ProductSpec, RepoMap, RepoProfile, RunMeta, RunStatus, SimDriver, SourceRef, Task, TaskSpec, Usage, ZERO_USAGE, addUsage, usageCost } from "./types";
import { canonicalArtifactRel, clip, ensureDir, errMsg, normalizeWorkdirRel, oneLine, parseJsonLoose, rid, sleep, truncateMiddle, validateArtifactFormat, withTimeout , LruCache } from "./util";


export interface ExecutorOptions {
  /** DI: optional overrides for testing (mock LLM client, mock git ops). */
  deps?: ExecutorDeps;
  /** "team": this executor orchestrates a sub-swarm for one parent task — no
   *  run lifecycle events, no sandbox boot, no synthesis; finish produces a
   *  consolidated report instead. */
  mode?: "root" | "team";
  teamId?: string;
  /** Injected by the parent in team mode (the team shares its sandbox). */
  sandbox?: SandboxRuntime;
  /** Forward usage to the parent so its budget stays the single truth. */
  onUsageForward?: (model: string, usage: Usage) => void;
  /** Parent's abort signal (team cancellation). */
  parentSignal?: AbortSignal;
  /** Share the parent's blackboard. */
  sharedNotes?: SwarmNote[];
  /** Team mode: write into the parent's run directory (artifacts, control). */
  runDirPath?: string;
}

/**
 * A blackboard note. Root and team tasks share one T1..Tn id namespace, so
 * claim bookkeeping must key on (teamId, taskId), not taskId alone.
 */
export type { SwarmNote } from "./blackboard";

/**
 * Tokens held back from the schedulable budget so synthesis always has
 * headroom: 3% of the cap clamped to [30K, 120K] for root runs, a flat 8K for
 * teams (their finale is a single consolidation call) — but never more than a
 * quarter of the cap, so a deliberately tiny budget still schedules real work.
 * Exported for tests.
 */
export function synthReserve(cap: number, mode: "root" | "team"): number {
  if (cap <= 0) return 0;
  const quarter = Math.floor(cap / 4);
  if (mode === "team") return Math.min(8_000, quarter);
  return Math.min(quarter, Math.min(120_000, Math.max(30_000, Math.floor(cap * 0.03))));
}

/**
 * Above this many tasks, synthesis goes map-reduce: parallel cheap-model
 * digests of ~10-task groups feed the synthesizer instead of the raw report
 * blob, which at that size would blow the 300K-char window and silently lose
 * whole tasks to middle-truncation. The synthesizer keeps read_report for
 * drill-down, so the digests are an index, not a ceiling.
 */
export const SYNTH_MAPREDUCE_THRESHOLD = 40;
const SYNTH_GROUP_SIZE = 10;

export class Executor {
  private cfg: SwarmConfig;
  private meta: RunMeta;
  private runDirPath: string;
  private journal: JournalLike;
  private control: ControlReader;
  private ac = new AbortController();

  private tasks = new Map<string, Task>();
  private taskOrder: string[] = [];
  private taskCounter = 0;
  private inflight = new Map<string, Promise<void>>();
  private settledSinceUpdate: string[] = [];
  private blackboard!: Blackboard;
  private phase: { name: string; goal?: string; exitCriteria?: string } | null = null;
  /** Run-scoped fetch/search cache — wide swarms hit the same pages and queries constantly. */
  private webCache = new LruCache<string, Promise<string>>(500);

  private conductorMessages: ChatMsg[] = [];
  private spentTokens = 0;
  private cost = 0;
  private finishing = false;
  private finishNotes = "";
  private finishReason = "";
  private fatal: string | null = null;
  /** "error" = the turn ended in a call failure, not a decision. */
  private lastConductorAction: "spawn" | "wait" | "finish" | "none" | "error" = "none";
  private conductorBreaker = new CircuitBreaker();
  private lastConductorTurnMs = 2000;
  private scheduler!: Scheduler;
  /** Injected LLM client (defaults to the real chat() from deepseek.ts). */
  private chatClient: ChatClient = chat; // rolling default; updated after each turn
  private resumed = false;

  /**
   * Forecast mode: the sub-forecasts this run answers (1 for a clean question,
   * 2-6 when an open question decomposes), set before the conductor seeds.
   */
  private questions: ForecastQuestion[] = [];
  /** Forecast mode: the domain pack that claimed this mission (null = generic path). Set at plan time. */
  private domainMatch: IntentMatch | null = null;
  /** Forecast mode: the framing the sub-forecasts together answer (open questions). */
  private forecastBrief = "";
  /** Forecast mode: mechanical panel aggregates, keyed by question id, computed at synthesis. */
  private aggregates = new Map<string, AggregateForecast>();
  /** Forecast mode: panel tasks behind each aggregate (latest per method, per question). */
  private panelTasksByQ = new Map<string, Task[]>();
  /**
   * Forecast mode: the base "created" ledger record per sub-forecast (written
   * inline at aggregation for crash durability). The scenario-simulation stage
   * later appends an "updated" patch keyed to the same id — so a crash before
   * the simulation leaves a clean, sim-less record rather than losing it.
   */
  private forecastLedgerByQ = new Map<string, LedgerCreated>();

  /** Code mode: the detected repo profile (set once by planCode, restored on resume). */
  private repoProfile?: RepoProfile;
  /** Code mode: whether engine commit-on-green is enabled for this run (disabled on a dirty real repo). */
  private codeCommit = false;
  /** Code mode: the git branch the engine commits to (swarm/<runid> on a real repo). */
  private codeBranch: string | null = null;
  /** Code mode: a known-green SHA to hard-reset to on resume (SANDBOX-ONLY). */
  private resumeResetSha?: string;
  /** Code mode: pre-synthesis green-gate bookkeeping. */
  private gateRounds = 0;
  private gatePassDone = false;
  /** Code mode: acceptance criteria split into tracked items (set by planCode, restored on resume). */
  private acceptanceItems: AcceptanceItem[] = [];
  /** Code mode: the grounded product spec from the research phase (set by planCode, restored on resume so research never re-runs). */
  private productSpec?: ProductSpec;
  /** Code mode: scored best-of-N plan candidates (transparency; restored on resume). */
  private buildPlanCandidates?: BuildPlanCandidate[];
  /** Code mode (visual): the design-target text the visual critic judges against (from the spec or model knowledge). */
  private designText?: string;
  /** Code mode (visual): absolute path of an operator-supplied reference design IMAGE (--design-ref <path>), if any. */
  private designRefImage?: string;
  /** Code mode (visual): an operator-supplied reference design URL (--design-ref <url>) screenshotted as the compare baseline. */
  private designRefUrl?: string;
  /** Code mode (visual): the live dev-server pid + port while a visual pass is running. */
  private devServerPid?: number;
  private devServerPort?: number;
  /** Code mode: the engine-owned build plan / file partition (set by planCode, restored on resume). */
  private buildPlan?: BuildPlan;
  /** Code mode: deterministic repo symbol-map injected into workers. */
  private repoMap?: RepoMap;
  /** Code mode: the baseline commit the diff-review critic diffs against (set by gitPrepare). */
  private codeBaselineSha?: string;
  /** Code mode: the engine-seeded TDD spec-author task id (so build-plan modules can dep on it). */
  private specTaskId?: string;
  /** Code mode: whether the engine pre-created the build-plan module tasks (so the conductor doesn't re-spawn them). */
  private buildPlanSeeded = false;
  /** Code mode: set by an operator "approve" control message while awaiting plan approval (drainControl owns the read). */
  private planApproved = false;
  private paused = false;
  /** Code mode: manifest hash from the PRISTINE recon profile — the stable ledger key; load + persist must use the same value so the ledger converges. */
  private codeManifestHash?: string;
  /** Code mode: diff-review critic bookkeeping. */
  private reviewRounds = 0;
  /** Code mode: whether the most recent green-gate actually passed (the review only runs on a green tree). */
  private lastGateGreen = false;
  /** Code mode: whether the engine seeded the TDD spec-author task already (resume-idempotent). */
  private specAuthored = false;

  /** Access the raw notes array (shared with team children). */
  private get notes(): SwarmNote[] { return this.blackboard.notes; }

  /** The primary (first) sub-forecast — back-compat for readers that only need one. */
  private get question(): ForecastQuestion | null {
    return this.questions[0] ?? null;
  }
  /** The primary aggregate — back-compat for the summary/fallback singular readers. */
  private get aggregate(): AggregateForecast | null {
    const id = this.questions[0]?.id;
    return id ? (this.aggregates.get(id) ?? null) : null;
  }

  private sandbox: SandboxRuntime;
  private mode: "root" | "team";
  private teamId?: string;
  private opts: ExecutorOptions;
  /** Team-mode result: the consolidated report handed back to the parent task. */
  teamReport = "";

  constructor(cfg: SwarmConfig, meta: RunMeta, journal: JournalLike, opts: ExecutorOptions = {}) {
    this.cfg = cfg;
    this.meta = meta;
    this.runDirPath = opts.runDirPath ?? runDir(meta.id);
    this.journal = journal;
    this.control = new ControlReader(this.runDirPath);
    this.mode = opts.mode ?? "root";
    this.teamId = opts.teamId;
    this.opts = opts;
    this.blackboard = new Blackboard(opts.sharedNotes ?? [], this.journal, this.teamId);
    ensureDir(path.join(this.runDirPath, "artifacts"));
    if (opts.sandbox) {
      this.sandbox = opts.sandbox;
    } else {
      // "A directory on disk" runs always execute on the host — touching the
      // operator's real files is the entire point of that mode.
      const kind = meta.sandbox ? meta.options.sandboxRuntime ?? "host" : "host";
      this.sandbox = createSandbox(kind, { runId: meta.id, hostDir: meta.cwd, cfg });
    }
    if (opts.parentSignal) {
      if (opts.parentSignal.aborted) this.ac.abort();
      else opts.parentSignal.addEventListener("abort", () => this.ac.abort(), { once: true });
    }
    // Initialize the scheduler with callbacks into the executor's state.
    if (opts.deps?.chatClient) this.chatClient = opts.deps.chatClient;
    this.scheduler = new Scheduler({
      tasks: this.tasks,
      taskOrder: this.taskOrder,
      inflight: this.inflight,
      journal: this.journal,
      maxWorkers: () => this.meta.options.maxWorkers,
      degradedWorkers: () => this.degradedWorkers,
      isFinishing: () => this.finishing,
      runTaskPipeline: (task) => this.runTaskPipeline(task),
    });
  }

  cancel(): void {
    this.finishing = true;
    this.finishReason = "cancelled by operator";
    this.ac.abort();
  }

  /**
   * Seed orchestration state from a reduced journal (resume after an
   * interrupt). Settled tasks keep their results and never re-run; `resets`
   * are tasks that were in flight when the engine died — they go back to
   * pending and re-run from scratch. Token spend and cost carry over so the
   * run-wide budget stays a single honest number.
   */
  seedFromState(state: RunState, resets: string[]): void {
    const reset = new Set(resets);
    for (const t of state.taskList()) {
      const copy: Task = { ...t, deps: [...t.deps], artifacts: [...t.artifacts], agentIds: [...t.agentIds] };
      if (reset.has(copy.id)) {
        copy.status = "pending";
        copy.startedAt = undefined;
        copy.endedAt = undefined;
      }
      this.tasks.set(copy.id, copy);
      this.taskOrder.push(copy.id);
      const n = Number(/^T(\d+)$/.exec(copy.id)?.[1] ?? 0);
      this.taskCounter = Math.max(this.taskCounter, n);
    }
    // Drop claims held by settled tasks — they were released on task end and
    // must not resurrect across a restart.
    const settled = new Set(
      state.taskList().filter((t) => ["done", "failed", "blocked"].includes(t.status) && !reset.has(t.id)).map((t) => t.id)
    );
    this.blackboard.notes = state.notes
      .map((n) => ({ taskId: n.taskId, teamId: n.teamId, key: n.key, kind: n.kind, text: n.text, url: n.url }))
      // Team claims always drop: the owning child executor died with the
      // crash, and a re-run team task re-claims from scratch.
      .filter((n) => !(n.kind === "claim" && (n.teamId || (n.taskId && settled.has(n.taskId)))));
    const lastPhase = state.phases[state.phases.length - 1];
    if (lastPhase) this.phase = { name: lastPhase.name, goal: lastPhase.goal, exitCriteria: lastPhase.exitCriteria };
    // A sharpened/decomposed question set survives restarts via the journal —
    // never re-plan. Likewise computed aggregates: a crash between
    // forecast.aggregated and run.final must not re-aggregate and append
    // duplicate ledger records (aggregateAndLedger skips questions already
    // aggregated).
    this.questions = state.questions.length ? state.questions : state.question ? [state.question] : [];
    this.forecastBrief = state.forecastBrief;
    // Rehydrate the domain pack so per-domain learning, data-grounded drivers,
    // the ledger domain stamp, and pack resolution survive a resume — without it
    // a resumed non-sports forecast silently reverts to the generic path.
    if (state.domainPack && packById(state.domainPack as DomainId)) {
      this.domainMatch = { pack: state.domainPack as DomainId, confidence: 1, source: "operator" };
    }
    for (const a of state.aggregates) this.aggregates.set(a.questionId, a.aggregate);
    for (const q of this.questions) {
      if (q.id && this.aggregates.has(q.id)) this.panelTasksByQ.set(q.id, this.panelFromTasks(q.id));
    }
    // Code mode: rehydrate the recon profile (so recon never re-runs), the
    // commit-on-green decision + branch, and the last known-green SHA (the
    // sandbox resume-reset target). On the host the tree is never reset.
    this.repoProfile = state.repoProfile;
    this.codeCommit = state.codeCommitEnabled;
    this.codeBranch = state.codeBranch;
    this.resumeResetSha = state.lastGreenSha;
    // Code mode: rehydrate tracked criteria + build plan so the resumed run
    // reasons over the same checklist/partition and never re-splits or re-plans.
    this.acceptanceItems = state.acceptanceItems ?? [];
    this.productSpec = state.productSpec;
    this.buildPlanCandidates = state.buildPlanCandidates;
    // Resume: planDesignSpec() doesn't re-run (planCode is skipped once repoProfile
    // is restored), so re-derive the UI design context here — otherwise a resumed
    // UI build loses its design target and silently ignores --design-ref.
    if (this.codeMode() && this.codeVisualEnabled()) {
      // Prefer the persisted STYLE.md (covers BOTH the ProductSpec and the
      // model-knowledge design paths); fall back to re-deriving from the spec.
      try {
        const style = fs.readFileSync(path.join(this.runDirPath, "artifacts", "STYLE.md"), "utf8").trim();
        if (style) this.designText = style;
      } catch {
        /* no persisted design target */
      }
      if (!this.designText && this.productSpec) this.designText = designSpecBlock(this.productSpec);
      const ref = (this.meta.options.designRef ?? "").trim();
      if (ref) {
        if (/^https?:\/\//i.test(ref)) this.designRefUrl = ref;
        else {
          try {
            if (fs.existsSync(ref) && fs.statSync(ref).isFile()) this.designRefImage = path.resolve(ref);
          } catch {
            /* ignore a bad path */
          }
        }
      }
    }
    this.buildPlan = state.buildPlan;
    // The diff-review baseline (set in planCode, which doesn't re-run on resume).
    this.codeBaselineSha = state.codeBaselineSha;
    this.spentTokens = state.totalUsage.promptTokens + state.totalUsage.completionTokens;
    this.cost = state.cost;
    try {
      // The living plan survives restarts from disk, not from the journal.
      this.planDoc = fs.readFileSync(path.join(this.runDirPath, "artifacts", this.planFileName()), "utf8");
    } catch {
      /* no plan yet */
    }
    this.rebuildReadyQueue();
    this.resumed = true;
  }

  private setStatus(status: RunStatus, reason?: string): void {
    // A team is one task of the parent run, not a run of its own.
    if (this.mode === "team") return;
    this.journal.append("run.status", { status, reason });
  }

  private budgetWarned = new Set<number>();

  private onUsage = (model: string, usage: Usage) => {
    this.spentTokens += usage.promptTokens + usage.completionTokens;
    this.cost += usageCost(usage, this.cfg.pricing[model]);
    this.journal.append("usage", { model, usage, cost: this.cost });
    // Team spend also counts against the parent's (authoritative) budget.
    this.opts.onUsageForward?.(model, usage);
    const cap = this.meta.options.maxTokens;
    if (cap > 0) {
      const pct = (this.spentTokens / cap) * 100;
      for (const threshold of [50, 80, 95]) {
        if (pct >= threshold && !this.budgetWarned.has(threshold)) {
          this.budgetWarned.add(threshold);
          this.journal.append("log", {
            level: threshold >= 95 ? "warn" : "info",
            msg: `budget: ${threshold}% of the run's token cap used (est. $${this.cost.toFixed(2)})`,
          });
        }
      }
    }
  };

  private synthReserveTokens(): number {
    return synthReserve(this.meta.options.maxTokens, this.mode);
  }

  /**
   * "Exhausted" leaves a reserve for synthesis: scheduling and retries stop
   * while there is still headroom to compose the final report, so a run that
   * hits its cap ends with a deliverable instead of a budget error mid-synth.
   */
  private budgetExceeded(): boolean {
    return this.spentTokens >= this.meta.options.maxTokens - this.synthReserveTokens();
  }

  private bbCacheVersion = -1;
  private taskTableCache = "";
  private taskTableVersion = -1;
  private bbPinned: string[] = [];
  private bbRecent: string[] = [];
  private blackboardDigest(max = 1800): string {
    if (!this.notes.length) return "";
    // Cache the formatted pinned/recent slices; rebuild only when notes change
    // (O(n) on change, O(1) on every conductor turn that doesn't). Without this
    // a 4000-note run filters the full array on every conductor update.
    if (this.bbCacheVersion !== this.notes.length) {
      const fmt = (n: (typeof this.notes)[number]) =>
        `• ${n.kind && n.kind !== "finding" ? `[${n.kind}] ` : ""}${n.key ? `[${n.key}] ` : ""}${oneLine(n.text, 160)}${n.url ? ` <${n.url}>` : ""}${n.taskId ? ` (${n.taskId})` : ""}`;
      this.bbPinned = [];
      const recent: string[] = [];
      for (const n of this.notes) {
        if (n.kind === "decision" || n.kind === "conflict") this.bbPinned.push(fmt(n));
        else recent.push(fmt(n));
      }
      this.bbRecent = recent.slice(-80);
      this.bbCacheVersion = this.notes.length;
    }
    const pinnedText = this.bbPinned.join("\n");
    let tail = this.bbRecent.join("\n");
    const budget = Math.max(400, max - pinnedText.length);
    if (tail.length > budget) tail = tail.slice(tail.length - budget);
    return [pinnedText, tail].filter(Boolean).join("\n");
  }

  private searchNotes(query: string): string {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return "empty query";
    const scored = this.notes
      .map((n) => {
        const hay = `${n.key ?? ""} ${n.kind ?? ""} ${n.text}`.toLowerCase();
        const score = terms.reduce((s, t) => s + (hay.includes(t) ? 1 : 0), 0);
        return { n, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 12);
    if (!scored.length) return "no notes matched";
    return scored
      .map(({ n }) => `• ${n.kind ? `[${n.kind}] ` : ""}${n.key ? `[${n.key}] ` : ""}${clip(n.text, 400)}${n.taskId ? ` (${n.taskId})` : ""}`)
      .join("\n");
  }

  // ---------------------------------------------------------------- main

  async run(): Promise<void> {
    this.setStatus("planning");

    if (this.mode === "root" && !process.env.SWARM_CHILD) {
      const shutdown = () => {
        try { this.cancel(); this.journal.flushSync?.(); } catch { /* best effort */ }
        process.exit(130);
      };
      process.once("SIGTERM", shutdown);
      process.once("SIGINT", shutdown);
    }

    if (this.mode === "root") {
      // Surface AIMD limiter adjustments (429 pressure) in the journal/UI.
      gateFor(this.cfg).onState = (s) => {
        this.journal.append("limiter.state", { ceiling: s.ceiling, active: s.active, queued: s.queued });
      };

      // Preflight: validate auth before doing any work so the operator gets an
      // instant, clear error instead of a phantom "done" run. (Teams inherit a
      // parent that already passed.)
      const auth = await validateAuth(this.cfg);
      if (auth.status === "invalid") {
        this.fatal = `Provider authentication failed — ${auth.message || "invalid API key"}. Set a valid key in Settings (or: swarm config set apiKey <...>).`;
        this.finishReason = this.fatal;
        this.journal.append("log", { level: "error", msg: this.fatal });
        await this.fail(this.fatal);
        return;
      }

      // Boot the sandbox before any work — a dead Docker daemon or a bad cloud
      // key must fail the run instantly with a clear reason, not mid-mission.
      // (Teams share the parent's already-running sandbox.)
      try {
        await this.sandbox.start((msg) => this.journal.append("log", { level: "info", msg }));
        this.journal.append("log", { level: "info", msg: `sandbox: ${this.sandbox.label}` });
      } catch (e) {
        this.fatal = `Sandbox failed to start — ${errMsg(e)}`;
        this.finishReason = this.fatal;
        this.journal.append("log", { level: "error", msg: this.fatal });
        await this.fail(this.fatal);
        return;
      }

      // Code-mode resume re-asserts git invariants (planCode / gitPrepare's
      // guardrail does NOT re-run on resume — the profile is restored from the
      // journal — so the guarantees must be re-established here before any commit).
      if (this.resumed && this.codeMode()) {
        await this.reassertCodeGitOnResume();
      }
    }

    // Operator control must land while agents are mid-task, not only when the
    // scheduler wakes up — a Stop click aborts in-flight work within ~1s.
    const controlTimer = setInterval(() => {
      try {
        this.drainControl();
      } catch {
        /* control polling must never kill the run */
      }
    }, 750);

    // Forecast missions pin a precisely resolvable question before any
    // orchestration — the question's structure is engine-owned, not LLM-owned.
    // (Resumed runs already re-read it from the journal in seedFromState.)
    if (this.forecastMode() && !this.questions.length) {
      await this.planForecast();
    } else if (this.codeMode() && !this.repoProfile) {
      await this.planCode();
    }
    // "Show the plan first": for code runs with approval on (sessions by default,
    // --plan for CLI), surface the grounded scope + plan and block until the
    // operator approves / tweaks / cancels. Any tweak notes fold into the first
    // conductor turn. No-op (returns []) when approval is off or on resume.
    const approvalNotes = await this.awaitPlanApproval();
    const planTweaks = approvalNotes.length
      ? `\n\nOPERATOR ADJUSTMENTS TO THE PLAN (apply these before spawning — they refine the pinned plan):\n${approvalNotes.map((n) => `• ${n}`).join("\n")}`
      : "";
    const forecastDoctrine =
      this.forecastMode() && this.questions.length
        ? `\n\n${forecastConductorAddendum(this.questions, this.panelSize(), this.safeCalibrationBlock(), Boolean(this.meta.options.forecastOrigin), this.forecastBrief)}`
        : "";
    // Code doctrine overrides the generic "go wide with scouts" research doctrine
    // (appended AFTER conductorSystem, so it wins by recency).
    const codeDoctrine =
      this.codeMode() && this.repoProfile
        ? `\n\n${codeConductorAddendum(this.repoProfile, this.meta.options.acceptanceCriteria, this.acceptanceItems, this.buildPlan, this.codeTddEnabled(), this.buildPlanSeeded)}` +
          (this.designText ? `\n${this.designText}` : "")
        : "";

    // Real-directory runs remember: prior missions in the same workspace feed
    // the conductor so it builds on settled decisions instead of starting cold.
    // A code-chat TURN gets an ORDERED account of its own prior turns instead
    // (sessionContextBlock) — scoped to this chat, so unrelated runs that touched
    // the same dir don't bleed in. Session turns are non-sandbox, so memoryBlock
    // would also fire; we prefer the ordered, session-scoped block for them.
    const sessionCtx =
      this.mode === "root" && this.meta.sessionId ? sessionContextBlock(this.meta.sessionId, this.meta.cwd) : "";
    const memory =
      this.mode === "root" && !this.meta.sessionId && !this.meta.sandbox ? memoryBlock(this.meta.cwd) : "";
    const priorContext = sessionCtx || memory;
    this.conductorMessages = [
      { role: "system", content: conductorSystem(this.meta) + forecastDoctrine + codeDoctrine + (priorContext ? `\n\n${priorContext}` : "") },
      {
        role: "user",
        content: this.resumed
          ? conductorUpdate({
              blackboard: this.blackboardDigest(),
              phase: this.phaseLine(),
              plan: this.planPin(),
              nextId: this.nextId(),
              taskTable: this.cachedTaskTable(),
              budgetLine: budgetLine({ total: this.spentTokens, cost: this.cost }, this.meta.options.maxTokens),
              extra:
                "This run was interrupted (engine restart) and has just been RESUMED. " +
                "The task table above is the current truth: completed tasks keep their results; " +
                "tasks that were in flight were reset to pending and will re-run automatically. " +
                "Spawn tasks only if the plan has a gap — otherwise wait.",
            })
          : conductorInitialUpdate(this.meta, this.nextId()) + planTweaks,
      },
    ];
    if (this.resumed) {
      // The conductor's reasoning history died with the old process. Re-seed
      // the durable facts into the same slot trimConductorHistory() maintains,
      // so a resumed conductor knows what settled and what was decided.
      this.conductorMessages.splice(1, 0, {
        role: "user",
        content: this.missionLedger("This run was resumed — prior orchestration history is gone."),
      });
    }

    // TDD: engine-seed a strong-tier spec-test author as the first task so the
    // green-gate has a real oracle. Created BEFORE the conductor's first turn so
    // it appears in the task table and the conductor deps implementers on it.
    this.seedSpecTask();
    // Engine-spawn the validated build plan as concrete, dependency-ordered tasks
    // BEFORE the conductor's first turn, so the scheduler fans out the whole wave
    // at once instead of waiting on the cheap conductor to dribble tasks.
    this.seedBuildPlanTasks();
    this.rebuildReadyQueue();

    try {
      await this.conductorTurn();
      // Cost-based approval gate: if the first wave's estimated cost exceeds
      // the configured threshold, pause for operator approval before running.
      // Only fires for research/forecast modes (code mode has its own plan
      // approval via awaitPlanApproval above).
      if (this.mode === "root" && !this.resumed && !this.codeMode() && !this.finishing) {
        const threshold = this.cfg.costApprovalThreshold;
        if (threshold > 0) {
          const estCost = this.estimateWaveCost();
          if (estCost > threshold) {
            this.setStatus("awaiting-approval");
            this.journal.append("log", {
              level: "info",
              msg: `estimated first-wave cost ~$${estCost.toFixed(2)} exceeds approval threshold $${threshold.toFixed(2)} — Approve to proceed, send a note to adjust, or Stop.`,
            });
            const deadline = Date.now() + Executor.APPROVAL_TIMEOUT_MS;
            while (Date.now() < deadline && !this.planApproved && !this.ac.signal.aborted) {
              await sleep(300);
            }
            if (this.ac.signal.aborted) return;
            if (!this.planApproved) {
              this.journal.append("log", { level: "info", msg: "cost approval timed out — proceeding autonomously." });
            }
            const tweakNotes = this.consumeOperatorNotes();
            if (tweakNotes.length) {
              this.appendConductorUpdate("Operator adjustments before proceeding:\n" + tweakNotes.map((n) => `- ${n}`).join("\n"));
              await this.conductorTurn();
            }
          }
        }
      }
      this.setStatus("running");
      await this.mainLoop();
      // Strict verification: one completeness review before synthesis; if it
      // finds real gaps the conductor gets one chance to fill them.
      if (await this.completenessPass()) await this.mainLoop();
      // Code mode: the engine green-gate runs the real build+test once the run
      // is quiescent; on RED the conductor gets up to codeGateMaxRounds to fix
      // the tree before synthesis ships it.
      while (await this.greenGate()) await this.mainLoop();
      // Code mode: once the tree is green, a blind adversarial diff-review judges
      // the change against the acceptance criteria + correctness/security (what
      // "green" hides). Real findings reopen the loop; re-gate before shipping.
      while (await this.codeReviewPass()) {
        await this.mainLoop();
        while (await this.greenGate()) await this.mainLoop();
      }
      // Code mode: the completeness / parity critic judges the green tree against
      // the FULL mission (not just the reduced criteria) — the net for "compiles
      // and passes its own tests, but isn't actually what was asked for". Missing
      // capabilities reopen the build; each addition is re-gated AND re-reviewed
      // before shipping. Bounded by codeCompletenessRounds().
      while (await this.codeCompletenessPass()) {
        await this.mainLoop();
        while (await this.greenGate()) await this.mainLoop();
        while (await this.codeReviewPass()) {
          await this.mainLoop();
          while (await this.greenGate()) await this.mainLoop();
        }
      }
      // Code mode (web/UI): render the built app, compare it to the design target
      // (visually with a vision model, else structurally), and drive the primary
      // controls — the net for "the UI isn't close" and "this button does nothing"
      // that the static critics can't see. Each fix is re-gated AND re-reviewed
      // before shipping. Skips honestly when no browser / non-UI / remote sandbox.
      while (await this.codeVisualPass()) {
        await this.mainLoop();
        while (await this.greenGate()) await this.mainLoop();
        while (await this.codeReviewPass()) {
          await this.mainLoop();
          while (await this.greenGate()) await this.mainLoop();
        }
      }
      // Code mode: one authoritative COLD build (caches cleared) seals the run —
      // it catches an error a warm incremental cache hid and leaves the delivered
      // tree with a clean, reproducible cache instead of a poisoned one that fails
      // the operator's first build.
      await this.finalCleanGate();
    } catch (e) {
      if (!this.ac.signal.aborted) {
        this.journal.append("log", { level: "error", msg: `executor error: ${errMsg(e)}` });
        this.finishReason = this.finishReason || `error: ${errMsg(e)}`;
      }
    }

    clearInterval(controlTimer);

    // Drain any still-running tasks before synthesis (cancellation aborts them).
    if (this.inflight.size) {
      await Promise.allSettled([...this.inflight.values()]);
    }
    this.drainSettled();

    if (this.mode === "team") {
      await this.consolidateTeam();
      return; // the parent owns the sandbox, final flush, and run status
    }

    // Code mode: persist confirmed commands/conventions for the next run (only
    // if the gate went green — never memorize a setup that didn't actually work).
    await this.persistRepoFacts();

    await this.synthesize();
    // Teardown is best-effort AND bounded — a wedged container must not hang
    // the engine after the report is already written.
    await Promise.race([
      this.sandbox.destroy().catch(() => {}),
      new Promise((r) => setTimeout(r, 15_000).unref()),
    ]);
    await this.journal.flush();
  }

  // ---------------------------------------------------------------- teams

  /** All artifacts reported by this (team) executor's tasks. */
  teamArtifacts(): string[] {
    return [...new Set(this.taskList().flatMap((t) => t.artifacts))];
  }

  /** Whether any task here actually completed. */
  anyTaskDone(): boolean {
    return this.taskList().some((t) => t.status === "done");
  }

  /** Team-mode finale: one consolidated report instead of run synthesis. */
  private async consolidateTeam(): Promise<void> {
    const tasks = this.taskList();
    const reports = tasks.length ? tasks.map(reportBlock).join("\n\n") : "(no tasks were completed)";
    try {
      const res = await this.chatClient(this.cfg, {
        model: this.meta.options.conductorModel,
        priority: "high",
        messages: [
          {
            role: "user",
            content:
              `You led a sub-team inside a larger agent swarm. Consolidate your team's work into ONE report for the parent conductor: what was accomplished (with evidence and exact paths), what failed or remains open, and the key facts the rest of the mission needs.\n\nTEAM OBJECTIVE\n${this.meta.mission}\n\nOUTCOME: ${this.finishReason || "completed"}\nLead's closing notes: ${this.finishNotes || "(none)"}\n\nTASK REPORTS\n${truncateMiddle(reports, 60_000, "chars")}\n\nReply with the consolidated report only.`,
          },
        ],
        thinking: false,
        maxTokens: 4096,
        signal: new AbortController().signal, // consolidation runs even when cancelled
      });
      this.onUsage(this.meta.options.conductorModel, res.usage);
      this.teamReport = (res.content || "").trim();
    } catch (e) {
      this.journal.append("log", { level: "warn", msg: `team consolidation failed: ${errMsg(e)}` });
    }
    if (!this.teamReport) {
      this.teamReport = tasks
        .map((t) => `${t.id} [${t.status}] ${t.title}: ${oneLine(t.report ?? t.error ?? "(no output)", 200)}`)
        .join("\n");
    }
  }

  // ---------------------------------------------------------------- forecasting

  /** Forecast behavior is root-only: team sub-swarms inherit meta.options but never run the pipeline. */
  private forecastMode(): boolean {
    return this.mode === "root" && (this.meta.options.mode ?? "research") === "forecast";
  }

  /** Code (build) behavior is root-only — like forecast, a team inherits the mode but never runs the pipeline. */
  private codeMode(): boolean {
    return this.mode === "root" && this.meta.options.mode === "code";
  }

  /** Code mode: per-run green-gate / commit toggles (per-run option → cfg default). */
  private codeGateEnabled(): boolean {
    return this.meta.options.codeGreenGate ?? this.cfg.codeGreenGate;
  }
  /** The authoritative cold-cache build before ship — on by default, and always on for exhaustive builds. */
  private codeCleanGateEnabled(): boolean {
    if (this.codeAmbition() === "exhaustive") return true;
    return (this.meta.options.codeCleanGate ?? this.cfg.codeCleanGate) !== false;
  }
  private codeTddEnabled(): boolean {
    return this.meta.options.codeTdd ?? this.cfg.codeTdd;
  }
  private codeDesignEnabled(): boolean {
    return this.meta.options.codeDesign ?? this.cfg.codeDesign;
  }
  private codeRepoMapEnabled(): boolean {
    return this.meta.options.codeRepoMap ?? this.cfg.codeRepoMap;
  }
  private codeReviewEnabled(): boolean {
    return this.meta.options.codeReview ?? this.cfg.codeReview;
  }
  private codeEnsembleEnabled(): boolean {
    return this.meta.options.codeEnsemble ?? this.cfg.codeEnsemble;
  }
  private codeRepoFactsEnabled(): boolean {
    return this.meta.options.codeRepoFacts ?? this.cfg.codeRepoFacts;
  }
  private codeResearchEnabled(): boolean {
    return this.meta.options.codeResearch ?? this.cfg.codeResearch;
  }
  private codeResearchMaxQueries(): number {
    return Math.max(0, this.meta.options.codeResearchMaxQueries ?? this.cfg.codeResearchMaxQueries ?? 6);
  }
  private codeVisualEnabled(): boolean {
    return this.meta.options.codeVisual ?? this.cfg.codeVisual;
  }
  /** Visual-parity round budget — scales with ambition like the completeness critic (exhaustive ≥2, prototype 0). */
  private codeVisualRounds(): number {
    const a = this.codeAmbition();
    if (a === "prototype") return 0;
    const base = Math.max(0, this.cfg.codeVisualMaxRounds ?? 1);
    return a === "exhaustive" ? Math.max(2, base) : Math.max(1, base);
  }

  /**
   * Code mode build depth / ambition. An explicit per-run `codeDepth` wins;
   * otherwise it is detected from the mission — parity/clone/comprehensive/
   * polish asks scale up to "exhaustive" (more modules, capable model for craft,
   * ensemble on hard/UI modules, multi-round review + parity critic) so an
   * ambitious mission is not quietly collapsed into a prototype. Cached per run.
   */
  private _codeAmbition?: CodeDepth;
  private codeAmbition(): CodeDepth {
    if (this._codeAmbition) return this._codeAmbition;
    // An explicit --depth (prototype|standard|exhaustive) always wins.
    const requested = this.meta.options.codeDepth;
    if (requested) return (this._codeAmbition = requested);
    // Default for code mode is EXHAUSTIVE: a build with no flags should deliver
    // the full mission surface (parity critic on, scope-EXPANSION acceptance
    // split, strong-tier craft, best-of-N on hard modules) instead of quietly
    // collapsing an ambitious ask into a thin prototype. Prototype/Standard are
    // explicit opt-ins for a quick cut. (Was: regex-sniff the mission and default
    // to "standard" — that left "build Notion 1:1 parity" half-built whenever the
    // phrasing missed the keyword list.)
    return (this._codeAmbition = "exhaustive");
  }

  /** Code mode: best-of-N ensemble runs by default on HARD (and, when exhaustive, UI-craft) modules — not only when the conductor opts in. */
  private codeEnsembleByDefault(): boolean {
    return this.codeEnsembleEnabled() && this.codeAmbition() === "exhaustive";
  }

  /**
   * Code mode pre-step (the planForecast analog): recon the repo deterministically
   * and decide commit-on-green, ALL before the conductor's first turn. No LLM call —
   * the build spec rides meta.options.acceptanceCriteria and the conductor's own
   * update_plan. Resumed runs restore the profile from the journal and skip this.
   */
  private async planCode(): Promise<void> {
    const greenfield: RepoProfile = {
      greenfield: true,
      primaryLanguage: null,
      packageManager: null,
      framework: null,
      commands: {},
      monorepo: { tool: null, packages: [] },
      git: { isRepo: false, branch: null, dirty: false },
      conventions: [],
      manifestFiles: [],
    };
    const exec = this.sandbox.exec.bind(this.sandbox);
    this.repoProfile = this.meta.options.codeGreenfield
      ? greenfield
      : await reconRepo(exec, this.sandbox.workdir, this.ac.signal);

    // Cross-run repo memory: bootstrap recon with commands a prior run confirmed
    // working (detection wins where it found something; confirmed facts fill gaps).
    if (this.codeRepoFactsEnabled() && !this.repoProfile.greenfield) await this.loadRepoFactsInto(this.repoProfile);

    // Git baseline + work branch. This is SEPARATE from the operator's commit-on-
    // green toggle: the adversarial diff-review critic and best-of-N ensemble need
    // a baseline SHA (and ensemble a branch the engine owns) even when auto-commit
    // is OFF. Establishing it is safe and non-intrusive:
    //   • sandbox / greenfield (a throwaway workspace we own) → always branch +
    //     commit-on-green; there is no operator history to protect, and it makes
    //     resume, diff-review, and ensemble all coherent. (The toggle governs
    //     EXISTING repos — this is why unchecking it no longer kills quality.)
    //   • existing real repo, auto-commit on → branch as before (gitPrepare
    //     refuses a dirty tree and never touches operator config).
    //   • existing real repo, auto-commit off → do NOT switch their branch;
    //     capture HEAD read-only as the review baseline (the diff still picks up
    //     new untracked files via intent-to-add at review time).
    const autoCommit = this.meta.options.codeAutoCommit ?? this.cfg.codeAutoCommit;
    // A code-chat session pins ONE stable branch across turns (every turn commits
    // on top of the prior turn). A MANAGED session workspace is engine-owned, so
    // it commits-on-green freely even with auto-commit off; an EXISTING user repo
    // keeps the dirty-tree protection (ownTree stays false there).
    const sessMeta = this.meta.sessionId ? loadSessionMeta(this.meta.sessionId) : null;
    const isManagedSession = sessMeta?.workspaceKind === "managed";
    const sessionBranch = this.meta.sessionId ? `swarm/session-${this.meta.sessionId}` : undefined;
    const ownWorkspace = this.meta.sandbox || this.repoProfile.greenfield || isManagedSession;
    if (autoCommit || ownWorkspace) {
      const prep = await gitPrepare(exec, this.sandbox.workdir, {
        isSandbox: this.meta.sandbox,
        runId: this.meta.id,
        signal: this.ac.signal,
        branch: sessionBranch,
        ownTree: ownWorkspace,
      });
      this.codeCommit = prep.ok;
      this.codeBranch = prep.branch;
      this.journal.append("log", {
        level: prep.ok ? "info" : "warn",
        msg: prep.ok
          ? `code mode: work branch ${prep.branch} (commit-on-green${autoCommit ? "" : " — throwaway workspace"})`
          : `git baseline unavailable: ${prep.reason}`,
      });
      // Capture the pre-work HEAD as the diff-review baseline (all swarm changes
      // are diffed against it). Best-effort; absent → review falls back to skip.
      if (prep.ok) {
        try {
          const h = await exec("git rev-parse HEAD 2>/dev/null", { cwd: this.sandbox.workdir, timeoutSec: 15, signal: this.ac.signal });
          this.codeBaselineSha = (h.out ?? "").trim().split("\n")[0] || undefined;
        } catch {
          /* no baseline — codeReviewPass will skip */
        }
      }
    } else {
      // Real repo, auto-commit off: leave their branch untouched, but still give
      // the review/parity critic a baseline so it isn't silently skipped.
      try {
        const repo = await exec("git rev-parse --is-inside-work-tree 2>/dev/null", { cwd: this.sandbox.workdir, timeoutSec: 15, signal: this.ac.signal });
        if (/true/.test(repo.out ?? "")) {
          const h = await exec("git rev-parse HEAD 2>/dev/null", { cwd: this.sandbox.workdir, timeoutSec: 15, signal: this.ac.signal });
          this.codeBaselineSha = (h.out ?? "").trim().split("\n")[0] || undefined;
          if (this.codeBaselineSha) {
            this.journal.append("log", { level: "info", msg: "code mode: diff-review baseline = current HEAD (auto-commit off — no branch switch, no commits)" });
          }
        }
      } catch {
        /* not a git repo → review/ensemble skip; that's fine */
      }
    }

    this.journal.append("code.plan", { profile: this.repoProfile, commit: this.codeCommit, branch: this.codeBranch, baseline: this.codeBaselineSha });
    const p = this.repoProfile;
    this.journal.append("log", {
      level: "info",
      msg: p.greenfield
        ? "code mode: greenfield build (empty working directory)"
        : `code mode: ${p.primaryLanguage ?? "unknown stack"}${p.framework ? ` (${p.framework})` : ""} · build=${p.commands.build ?? "?"} · test=${p.commands.test ?? "?"}`,
    });

    // GROUNDED RESEARCH: before scoping, research the real target (web search +
    // crawl the named product/domain) and distill a ProductSpec, so the acceptance
    // split and the BuildPlan are derived from researched FACTS, not the model's
    // memory. This is the fix for "missing details / not close" on clone/parity
    // asks. Self-contained utilities skip it via triage. Best-effort: any failure
    // leaves productSpec undefined and the pipeline behaves exactly as before.
    await this.researchProductSpec();

    // Acceptance criteria → first-class tracked state, so the spec-test author,
    // the diff-review critic, and the synthesizer reason over one checklist and
    // "done" is never claimed for an unverified item.
    await this.splitAcceptanceCriteria();

    // Engine-owned build plan: a validated, conflict-free module/file partition
    // pinned before the conductor's first turn (the planForecast analog). The
    // cheap conductor implements against it instead of inventing a partition.
    if (this.codeDesignEnabled()) await this.planBuildSpec();

    // Deterministic repo symbol-map for workers (brownfield: edit with the
    // existing structure; greenfield has nothing to map yet — built post-scaffold).
    if (this.codeRepoMapEnabled() && !this.repoProfile.greenfield) await this.refreshRepoMap();

    // For UI builds, establish the DESIGN TARGET (researched spec or model
    // knowledge) so workers build to a concrete visual spec and the visual-parity
    // pass has something to judge against. Best-effort; no-op for non-UI builds.
    await this.planDesignSpec();

    // Conversational "here's my plan & scope" bubble for the code-chat UI.
    this.narratePlan();
  }

  /** Repo identity for the cross-run facts ledger: git remote URL when present, else the absolute path. */
  private async repoIdentity(): Promise<string> {
    let remote: string | null = null;
    try {
      const r = await this.sandbox.exec("git config --get remote.origin.url 2>/dev/null", { cwd: this.sandbox.workdir, timeoutSec: 15, signal: this.ac.signal });
      remote = (r.out ?? "").trim() || null;
    } catch {
      /* no remote */
    }
    return repoKey(remote, this.meta.cwd);
  }

  /** Code mode: bootstrap recon with a prior run's confirmed commands/conventions (cross-run memory). */
  private async loadRepoFactsInto(profile: RepoProfile): Promise<void> {
    try {
      // Hash the PRISTINE recon profile (before any merge-fill) and remember it,
      // so persist uses the identical key — otherwise a filled command changes
      // the hash and the enriched record is never found again (ledger never converges).
      this.codeManifestHash = manifestHash({ commands: profile.commands, manifestFiles: profile.manifestFiles, packageManager: profile.packageManager, primaryLanguage: profile.primaryLanguage });
      const facts = loadRepoFacts(await this.repoIdentity(), this.codeManifestHash);
      if (!facts) return;
      const { commands, filled } = mergeConfirmedCommands(profile.commands, facts.commands);
      profile.commands = commands;
      if (!profile.conventions.length && facts.conventions.length) profile.conventions = facts.conventions;
      if (filled.length || facts.conventions.length) {
        this.journal.append("log", { level: "info", msg: `code mode: applied repo memory from a prior run${filled.length ? ` (filled ${filled.join(", ")})` : ""}` });
      }
    } catch {
      /* repo memory is best-effort */
    }
  }

  /** Code mode: persist what this run confirmed about the repo (commands that ran green, conventions) for the next run. */
  private async persistRepoFacts(): Promise<void> {
    if (!this.codeMode() || !this.codeRepoFactsEnabled() || !this.repoProfile) return;
    if (!this.lastGateGreen) return; // only persist a repo whose commands actually passed
    try {
      const p = this.repoProfile;
      // Use the pristine-recon hash captured at load time so the key is stable
      // across runs even after merge-fill mutated p.commands. Fall back to a
      // fresh hash only if load never ran (e.g. greenfield path).
      const hash = this.codeManifestHash ?? manifestHash({ commands: p.commands, manifestFiles: p.manifestFiles, packageManager: p.packageManager, primaryLanguage: p.primaryLanguage });
      appendRepoFacts({
        key: await this.repoIdentity(),
        manifestHash: hash,
        at: Date.now(),
        commands: p.commands,
        conventions: p.conventions,
      });
      this.journal.append("log", { level: "info", msg: "code mode: saved repo memory (confirmed commands + conventions) for the next run" });
    } catch {
      /* best-effort */
    }
  }

  /** (Re)build the repo symbol-map and journal it. Best-effort; never throws. */
  private async refreshRepoMap(): Promise<void> {
    try {
      const map = await buildRepoMap(
        this.sandbox.exec.bind(this.sandbox),
        this.sandbox.workdir,
        this.ac.signal,
        Math.max(1000, this.cfg.codeRepoMapMaxTokens ?? 6000)
      );
      this.repoMap = map;
      this.journal.append("code.map", {
        fileCount: map.files.length,
        symbolCount: map.files.reduce((n, f) => n + f.symbols.length, 0),
        truncated: map.truncated,
      });
    } catch {
      /* map is best-effort */
    }
  }

  /**
   * GROUNDED RESEARCH: before scoping, research the real target and distill a
   * ProductSpec so the acceptance split + BuildPlan derive from facts, not the
   * model's memory. Engine-owned (cheap triage → deep web search/crawl → strong
   * distill → cheap critique loop), bounded, and strictly best-effort: any
   * failure leaves productSpec undefined and the pipeline behaves as before.
   */
  private async researchProductSpec(): Promise<void> {
    if (this.productSpec) return; // restored on resume
    if (!this.codeMode() || !this.codeResearchEnabled()) return;
    if (this.codeAmbition() === "prototype") return; // a quick cut skips grounding
    if (this.budgetExceeded()) return;
    const profile = this.repoProfile;
    if (!profile) return;
    const warn = (m: string) => this.journal.append("log", { level: "warn", msg: `research: ${m}` });
    try {
      // 1) Triage — does this need external grounding, and what to search?
      const tri = await this.chatClient(this.cfg, {
        model: this.resolveModel("cheap"),
        messages: [{ role: "user", content: researchTriagePrompt(this.meta.mission, profile) }],
        thinking: false,
        maxTokens: 700,
        signal: this.ac.signal,
      });
      this.onUsage(this.resolveModel("cheap"), tri.usage);
      const t = parseJsonLoose<{ needsResearch?: unknown; queries?: unknown; canonicalUrls?: unknown }>(tri.content || "{}") ?? {};
      if (!(t.needsResearch === true || t.needsResearch === "true")) {
        this.journal.append("code.research", { skipped: true });
        return;
      }
      const queries = (Array.isArray(t.queries) ? t.queries : []).map((q) => String(q).trim()).filter(Boolean).slice(0, this.codeResearchMaxQueries());
      const urls = (Array.isArray(t.canonicalUrls) ? t.canonicalUrls : []).map((u) => String(u).trim()).filter((u) => /^https?:\/\//.test(u)).slice(0, 3);
      if (!queries.length && !urls.length) {
        this.journal.append("code.research", { skipped: true });
        return;
      }
      this.journal.append("log", {
        level: "info",
        msg: `code mode: researching ${queries.length} quer${queries.length === 1 ? "y" : "ies"}${urls.length ? ` + ${urls.length} reference URL(s)` : ""} to ground scope`,
      });

      // 2) Gather — deep web search + crawl/fetch references, concurrent + best-effort.
      const searchP = Promise.allSettled(queries.map((q) => webSearch(this.cfg, q, 8, this.ac.signal, true, warn, false, "year")));
      const crawlBackend = resolveCrawlBackend(this.cfg);
      const refP = Promise.allSettled(
        urls.map((u) =>
          crawlBackend
            ? crawlSite(this.cfg, { url: u, maxPages: this.cfg.codeResearchMaxPages, signal: this.ac.signal }).then((o) => o.pages.map((p) => `# ${p.title}\n${p.markdown}`).join("\n\n"))
            : fetchUrl(this.cfg, u, false, 8000, this.ac.signal, warn)
        )
      );
      const [searchSettled, refSettled] = await Promise.all([searchP, refP]);
      const sources: string[] = [];
      const parts: string[] = [];
      for (const s of searchSettled) {
        if (s.status !== "fulfilled") continue;
        for (const hit of s.value as SearchHit[]) {
          const text = hit.passages && hit.passages.length ? hit.passages.join(" … ") : hit.snippet || "";
          if (text) {
            sources.push(hit.url);
            parts.push(`SOURCE ${hit.url} — ${hit.title}\n${text}`);
          }
        }
      }
      urls.forEach((u, i) => {
        const r = refSettled[i];
        if (r && r.status === "fulfilled" && r.value) {
          sources.push(u);
          parts.push(`REFERENCE ${u}\n${r.value}`);
        }
      });
      const uniqueSources = [...new Set(sources)];
      const corpus = truncateMiddle(parts.join("\n\n---\n\n"), 60_000, "chars");
      const grounded = corpus.trim().length > 200;

      // 3) Distill — strong tier produces the ProductSpec.
      let spec = await this.distillProductSpec(profile, corpus, uniqueSources);
      if (!spec) {
        this.journal.append("code.research", { skipped: true, reason: grounded ? "distill-failed" : "thin-corpus" });
        return;
      }
      if (!grounded) spec.grounded = false;

      // 4) Critique loop — what is the spec missing? Re-distill to close gaps.
      const rounds = Math.max(0, this.cfg.codeResearchCritiqueRounds ?? 1);
      for (let r = 0; r < rounds && !this.budgetExceeded(); r++) {
        const gaps = await this.critiqueSpec(spec);
        if (!gaps.length) break;
        this.journal.append("code.research.critique", { round: r + 1, gaps });
        const revised = await this.reviseSpec(corpus, spec, gaps);
        if (!revised) break;
        if (!grounded) revised.grounded = false;
        spec = revised;
      }

      this.productSpec = spec;
      try {
        fs.writeFileSync(path.join(this.runDirPath, "artifacts", "SPEC.md"), renderSpecMd(spec), "utf8");
      } catch {
        /* artifact is best-effort */
      }
      this.journal.append("code.research", {
        spec,
        productName: spec.productName,
        featureCount: spec.features.length,
        screenCount: spec.screens.length,
        stack: stackLine(spec.recommendedStack),
        sources: uniqueSources.slice(0, 12),
        grounded: spec.grounded,
      });
      this.journal.append("log", {
        level: "info",
        msg: `code mode: grounded spec — ${spec.productName}, ${spec.features.length} features / ${spec.screens.length} screens${spec.grounded ? "" : " (inferred — thin sources)"}`,
      });
    } catch (e) {
      this.journal.append("log", { level: "warn", msg: `code mode: research phase failed (${errMsg(e)}) — scoping ungrounded` });
    }
  }

  /** One strong-tier distill of the research corpus into a ProductSpec, or null on failure. */
  private async distillProductSpec(profile: RepoProfile, corpus: string, sources: string[]): Promise<ProductSpec | null> {
    try {
      const res = await this.chatClient(this.cfg, {
        model: this.resolveModel("strong"),
        messages: [{ role: "user", content: productSpecPrompt(this.meta.mission, profile, corpus, sources) }],
        thinking: true,
        maxTokens: 6144,
        signal: this.ac.signal,
      });
      this.onUsage(this.resolveModel("strong"), res.usage);
      return coerceProductSpec(parseJsonLoose(res.content || "{}"), sources);
    } catch {
      return null;
    }
  }

  /** Cheap-tier adversarial critique: concrete capabilities/screens/states the spec is missing. */
  private async critiqueSpec(spec: ProductSpec): Promise<string[]> {
    try {
      const res = await this.chatClient(this.cfg, {
        model: this.resolveModel("cheap"),
        messages: [{ role: "user", content: specCritiquePrompt(this.meta.mission, spec) }],
        thinking: false,
        maxTokens: 800,
        signal: this.ac.signal,
      });
      this.onUsage(this.resolveModel("cheap"), res.usage);
      const p = parseJsonLoose<{ complete?: unknown; gaps?: unknown }>(res.content || "{}") ?? {};
      if (p.complete === true) return [];
      return (Array.isArray(p.gaps) ? p.gaps : []).map((g) => String(g).trim()).filter(Boolean).slice(0, 8);
    } catch {
      return [];
    }
  }

  /** Strong-tier re-distill that folds reviewer gaps back into the spec, or null on failure. */
  private async reviseSpec(corpus: string, spec: ProductSpec, gaps: string[]): Promise<ProductSpec | null> {
    try {
      const res = await this.chatClient(this.cfg, {
        model: this.resolveModel("strong"),
        messages: [{ role: "user", content: specRevisePrompt(this.meta.mission, corpus, spec, gaps) }],
        thinking: true,
        maxTokens: 6144,
        signal: this.ac.signal,
      });
      this.onUsage(this.resolveModel("strong"), res.usage);
      return coerceProductSpec(parseJsonLoose(res.content || "{}"), spec.sources);
    } catch {
      return null;
    }
  }

  /** The decomposition-width ceiling for a given ambition (max modules the plan may use). */
  private maxModulesFor(ambition: CodeDepth): number {
    return ambition === "exhaustive" ? 24 : ambition === "prototype" ? 6 : 8;
  }

  /**
   * Plan-approval beat ("always show the plan first"): surface the grounded
   * scope + build plan and BLOCK until the operator approves, sends a tweak note,
   * or cancels — bounded by a timeout so a walked-away user never hangs the
   * one-live-turn slot. Default-on for sessions; opt-in (--plan) for one-shot CLI.
   * Notes that arrive during the wait are queued (drainControl) and returned so
   * the caller folds them into the conductor's very first turn. Returns the
   * captured tweak notes (empty unless the operator steered the plan).
   */
  private static readonly APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;
  private async awaitPlanApproval(): Promise<string[]> {
    if (this.mode !== "root" || this.resumed) return [];
    if (!this.codeMode()) return [];
    if (!(this.meta.options.codePlanApproval ?? false)) return [];
    if (this.fatal || this.ac.signal.aborted) return [];
    this.journal.append("code.plan.proposed", {
      spec: this.productSpec ?? null,
      criteria: this.acceptanceItems,
      modules: this.buildPlan?.modules ?? [],
      waves: this.buildPlan?.waves ?? null,
      stack: this.productSpec ? stackLine(this.productSpec.recommendedStack) : null,
    });
    this.setStatus("awaiting-approval");
    this.journal.append("log", { level: "info", msg: "code mode: awaiting plan approval — Approve & build, send a note to tweak the plan, or Stop." });
    const deadline = Date.now() + Executor.APPROVAL_TIMEOUT_MS;
    // drainControl (fired by the control timer) records approve→flag, note→queue,
    // cancel→abort. We only watch those effects so the single ControlReader is
    // never double-polled.
    while (Date.now() < deadline && !this.planApproved && !this.ac.signal.aborted) {
      await sleep(300);
    }
    if (this.ac.signal.aborted) return [];
    if (!this.planApproved) {
      this.journal.append("log", { level: "info", msg: "code mode: plan approval timed out — proceeding autonomously." });
    }
    // Fold any tweak notes the operator sent during approval into the first
    // conductor turn (consumed here so they aren't re-applied later).
    return this.consumeOperatorNotes();
  }

  /**
   * One BuildPlan proposal (a single LLM call) from an optional architectural
   * lens. Returns the raw module set (pre-validation) or null on failure. The
   * caller scores + selects; this never throws.
   */
  private async proposeBuildPlan(
    opts: { ambition: CodeDepth; maxModules: number; tier: "cheap" | "strong"; greenfield: boolean },
    perspective?: string
  ): Promise<{ modules: BuildModule[]; scaffoldFirst: boolean; integrationPerWave: boolean } | null> {
    const { ambition, maxModules, tier, greenfield } = opts;
    try {
      const res = await this.chatClient(this.cfg, {
        model: this.resolveModel(tier),
        messages: [
          {
            role: "user",
            content: planBuildSpecPrompt(this.meta.mission, this.repoProfile!, this.acceptanceItems, {
              ambition,
              maxModules,
              spec: this.productSpec,
              perspective,
            }),
          },
        ],
        thinking: ambition === "exhaustive",
        maxTokens: ambition === "exhaustive" ? 6144 : 2048,
        signal: this.ac.signal,
      });
      this.onUsage(this.resolveModel(tier), res.usage);
      const parsed = parseJsonLoose<{ modules?: unknown; scaffoldFirst?: unknown; integrationPerWave?: unknown }>(res.content || "{}");
      let modules: BuildModule[] = [];
      let scaffoldFirst = greenfield;
      let integrationPerWave = true;
      if (parsed && typeof parsed === "object") {
        modules = coerceBuildModules(parsed.modules);
        if (typeof parsed.scaffoldFirst === "boolean") scaffoldFirst = parsed.scaffoldFirst;
        if (typeof parsed.integrationPerWave === "boolean") integrationPerWave = parsed.integrationPerWave;
      }
      return { modules, scaffoldFirst, integrationPerWave };
    } catch {
      return null;
    }
  }

  /** Fraction of acceptance items whose distinctive words appear in some module (purpose/files/id/interface). */
  private planCoverage(modules: BuildModule[]): number {
    if (!this.acceptanceItems.length) return 1;
    const STOP = new Set(["the", "and", "with", "that", "this", "from", "into", "when", "must", "done", "user", "should", "able", "page", "view", "show", "have", "each", "also", "support", "allow", "every", "across", "their", "which", "where", "while"]);
    const blobs = modules.map((m) => `${m.id} ${m.purpose} ${m.files.join(" ")} ${m.interface ?? ""}`.toLowerCase());
    let covered = 0;
    for (const it of this.acceptanceItems) {
      const words = (it.text.toLowerCase().match(/[a-z][a-z0-9]{3,}/g) ?? []).filter((w) => !STOP.has(w));
      if (!words.length) {
        covered++;
        continue;
      }
      if (blobs.some((b) => words.some((w) => b.includes(w)))) covered++;
    }
    return covered / this.acceptanceItems.length;
  }

  /** Objective score for one proposal: a valid conflict-free partition dominates, then acceptance coverage, then a sane module count. */
  private scoreBuildPlan(modules: BuildModule[], ambition: CodeDepth): { waves: string[][] | null; score: number; coverage: number; validPartition: boolean } {
    const waves = partitionWaves({ modules });
    const validPartition = Boolean(waves && waves.length);
    const coverage = this.planCoverage(modules);
    const max = this.maxModulesFor(ambition);
    const [lo, hi] = ambition === "exhaustive" ? [6, max] : ambition === "prototype" ? [1, 6] : [2, max];
    const inBand = modules.length >= lo && modules.length <= hi;
    const score =
      (validPartition ? 1000 : 0) +
      Math.round(coverage * 300) +
      (inBand ? 50 : 0) -
      (modules.length === 0 ? 1000 : 0);
    return { waves, score, coverage, validPartition };
  }

  /**
   * Produce + deterministically validate the BuildPlan via a best-of-N ensemble:
   * propose a module/file partition from several architectural lenses in parallel
   * (scaled by ambition) and keep the one that validates conflict-free with the
   * best acceptance coverage. The partition (no two modules own the same file, no
   * dependency cycle) is checked by partitionWaves(); if no proposal validates the
   * winner still pins `waves:null` and the conductor falls back to the free-form
   * doctrine — never fails the run. Grounded in the researched ProductSpec when present.
   */
  private async planBuildSpec(): Promise<void> {
    if (this.buildPlan) return; // restored on resume
    const ambition = this.codeAmbition();
    const greenfield = this.repoProfile?.greenfield ?? false;
    const maxModules = this.maxModulesFor(ambition);
    const tier = ambition === "prototype" ? "cheap" : "strong";
    // N proposals from distinct lenses (exhaustive 3, standard 2, prototype 1 =
    // today's single call). Planning is pure text, so no worktrees — run in parallel.
    const n = ambition === "exhaustive" ? Math.min(3, PLAN_PERSPECTIVES.length) : ambition === "prototype" ? 1 : 2;
    const perspectives: (string | undefined)[] = n === 1 ? [undefined] : PLAN_PERSPECTIVES.slice(0, n);
    const proposals = await Promise.all(perspectives.map((p) => this.proposeBuildPlan({ ambition, maxModules, tier, greenfield }, p)));
    const scored = proposals
      .map((prop, i) => (prop ? { ...prop, ...this.scoreBuildPlan(prop.modules, ambition), perspective: perspectives[i] ?? "default" } : null))
      .filter((x): x is NonNullable<typeof x> => x !== null);

    if (!scored.length) {
      // Total failure (every proposal threw/empty): degrade to free-form doctrine.
      this.buildPlan = { modules: [], scaffoldFirst: greenfield, integrationPerWave: true, waves: null };
      this.journal.append("code.design", { plan: this.buildPlan });
      this.journal.append("log", { level: "warn", msg: "code mode: build plan unavailable — falling back to free-form build doctrine" });
      return;
    }

    const best = scored.reduce((a, b) => (b.score > a.score ? b : a));
    this.buildPlan = { modules: best.modules, scaffoldFirst: best.scaffoldFirst, integrationPerWave: best.integrationPerWave, waves: best.waves };
    this.buildPlanCandidates = scored.map((s) => ({
      perspective: String(s.perspective),
      score: s.score,
      validPartition: s.validPartition,
      coverage: Math.round(s.coverage * 100) / 100,
      moduleCount: s.modules.length,
      winner: s === best,
    }));
    this.journal.append("code.design", { plan: this.buildPlan });
    if (scored.length > 1) {
      this.journal.append("code.design.candidates", { winner: this.buildPlanCandidates.findIndex((c) => c.winner), scores: this.buildPlanCandidates });
    }
    if (best.waves && best.waves.length) {
      try {
        fs.writeFileSync(path.join(this.runDirPath, "artifacts", "DESIGN.md"), this.renderDesignMd(this.buildPlan), "utf8");
      } catch {
        /* artifact is best-effort */
      }
      this.journal.append("log", {
        level: "info",
        msg: `code mode: pinned build plan — ${best.modules.length} modules in ${best.waves.length} conflict-free wave(s)${scored.length > 1 ? ` (best of ${scored.length}, ${best.perspective})` : ""}`,
      });
    } else {
      this.journal.append("log", {
        level: "warn",
        msg: "code mode: build plan unusable (file collision / cycle / empty) — falling back to free-form build doctrine",
      });
    }
  }

  /**
   * Engine-seed the TDD spec-test author as task T1 (strong tier). For a
   * brownfield repo the project already exists, so authoring failing spec tests
   * up front is clean and gives every later wave a real fitness function.
   * Greenfield is left to the conductor doctrine (it must scaffold + establish a
   * test command first); the gate-guard enforces "0 tests ≠ green" in both cases.
   */
  private seedSpecTask(): void {
    if (this.resumed || this.specAuthored) return;
    if (!this.codeMode() || !this.codeTddEnabled() || !this.acceptanceItems.length) return;
    if (this.repoProfile?.greenfield) return; // nothing to test against yet — doctrine handles it post-scaffold
    const id = this.allocId();
    const criteria = this.acceptanceItems.map((it) => `  [${it.id}] ${it.text}`).join("\n");
    const cmds = this.repoProfile?.commands ?? {};
    const task: Task = {
      id,
      title: "Author failing spec tests from the acceptance criteria (TDD)",
      objective:
        `Write a spec test-suite that pins the acceptance criteria as executable, INITIALLY-FAILING tests — the oracle the rest of the build codes against. Do NOT implement the feature.\n\n` +
        `ACCEPTANCE CRITERIA — one or more tests per item, referencing its id in the test name:\n${criteria}\n\n` +
        `Rules:\n` +
        `- ADD tests; do not rewrite or delete the existing suite. Match the repo's existing test framework and conventions.\n` +
        `- ${cmds.test ? `Run \`${cmds.test}\` (via run_check) and confirm the NEW tests FAIL for the right reason (feature absent), not from a setup/import error.` : `Establish the project's test command if none exists, then confirm the new tests fail for the right reason.`}\n` +
        `- Tests must assert real behavior (inputs → expected outputs / errors), not tautologies that pass against missing code.\n` +
        `- report() with files_touched listing every test file you created, and key_facts noting which criterion each test covers and the exact test command.`,
      role: "test-author",
      deps: [],
      verify: false, // the spec IS the verification; we don't blind-verify the oracle
      status: "pending",
      attempt: 1,
      wave: 1,
      modelTier: "strong",
      artifacts: [],
      createdAt: Date.now(),
      agentIds: [],
    };
    this.tasks.set(id, task);
    this.taskOrder.push(id);
    this.specAuthored = true;
    this.specTaskId = id;
    this.journal.append("task.created", { task });
    this.journal.append("code.spec", { testFiles: [], criteria: this.acceptanceItems.map((it) => it.text), initiallyRed: true, taskId: id });
    this.journal.append("log", { level: "info", msg: `TDD: seeded spec-test author ${id} for ${this.acceptanceItems.length} acceptance criteria` });
  }

  /**
   * Engine-spawn the validated BuildPlan as concrete tasks, wave by wave, BEFORE
   * the conductor's first turn — the parallelism fix. The scheduler runs every
   * dependency-satisfied task up to maxWorkers at once, so pre-creating a full
   * disjoint wave gives genuinely wide fan-out instead of a cheap conductor
   * dribbling 1–2 tasks per turn (the failure mode where 10 workers collapsed to
   * a near-sequential 2,2,1,1). Each module task owns exactly its files (the
   * write-lock enforces disjointness), deps on the modules it lists as "after"
   * (plus scaffold + the TDD spec), and — when exhaustive — runs on the capable
   * tier with a best-of-N ensemble for HARD modules. The conductor is told these
   * are pre-created so it monitors/fills gaps instead of re-spawning them.
   */
  private seedBuildPlanTasks(): void {
    if (this.resumed || this.buildPlanSeeded) return;
    if (!this.codeMode() || !this.codeDesignEnabled()) return;
    const plan = this.buildPlan;
    if (!plan || !plan.waves || !plan.waves.length) return; // no validated partition → conductor free-forms
    // Pre-creation only pays off when there's real parallelism to unlock. A
    // single-module plan gains nothing and would just race the conductor, so
    // leave trivial plans to the normal free-form flow.
    if (plan.modules.length < 2) return;
    const ambition = this.codeAmbition();
    const greenfield = this.repoProfile?.greenfield ?? false;
    const ensembleN = Math.max(2, this.cfg.codeEnsembleN ?? 3);
    const tddOn = this.codeTddEnabled() && this.acceptanceItems.length > 0;
    const byId = new Map(plan.modules.map((m) => [m.id, m]));
    const criteriaBlock = this.acceptanceItems.length
      ? this.acceptanceItems.map((it) => `  [${it.id}] ${it.text}`).join("\n")
      : "";
    const register = (task: Task): void => {
      this.tasks.set(task.id, task);
      this.taskOrder.push(task.id);
      this.journal.append("task.created", { task });
    };

    // Module tasks dep on the TDD spec (brownfield seedSpecTask) when present.
    let rootDeps: string[] = this.specTaskId ? [this.specTaskId] : [];
    // Greenfield (or an explicit scaffoldFirst) needs ONE recon+scaffold task that
    // establishes the stack, build/test commands, and — greenfield, where
    // seedSpecTask was skipped — the failing spec tests. Everything deps on it.
    let scaffoldWaveOffset = 0;
    if (plan.scaffoldFirst || greenfield) {
      const sid = this.allocId();
      const cmds = this.repoProfile?.commands ?? {};
      const scaffoldTask: Task = {
        id: sid,
        title: "Recon + scaffold the project",
        objective:
          (greenfield
            ? (this.productSpec
                ? `Scaffold this greenfield build using the RESEARCHED stack (already decided — do NOT re-litigate it): ${stackLine(this.productSpec.recommendedStack)}. Lay it down, install dependencies, and establish the build + test commands as the foundation every module builds on.\n\n`
                : `Scaffold this greenfield build: choose and lay down the stack, install dependencies, and establish the build + test commands as the foundation every module builds on.\n\n`)
            : `Recon the repo and prepare the build: confirm it builds with the detected commands (install deps if missing) before any module work fans out.\n\n`) +
          (cmds.build || cmds.test ? `Detected commands — build: ${cmds.build ?? "(establish one)"} · test: ${cmds.test ?? "(establish one)"}.\n\n` : ``) +
          (tddOn && greenfield
            ? `TEST-FIRST (TDD): after the tree compiles, author an INITIALLY-FAILING spec test for EACH acceptance criterion (reference its id in the test name). Do not implement features here — the modules make these tests pass.\n\nACCEPTANCE CRITERIA:\n${criteriaBlock}\n\n`
            : ``) +
          `Run \`run_check\` to confirm the tree builds (tests may fail — that is expected under TDD). report() with files_touched and the exact build/test commands in key_facts.`,
        role: "coder",
        deps: rootDeps,
        verify: this.cfg.verification !== "off",
        status: "pending",
        attempt: 1,
        wave: 1,
        modelTier: "strong",
        artifacts: [],
        createdAt: Date.now(),
        agentIds: [],
      };
      register(scaffoldTask);
      rootDeps = [sid];
      scaffoldWaveOffset = 1;
    }

    // Pre-allocate every module's task id so module-to-module deps resolve.
    const idByModule = new Map<string, string>();
    for (const m of plan.modules) idByModule.set(m.id, this.allocId());

    let moduleCount = 0;
    for (let w = 0; w < plan.waves.length; w++) {
      for (const mid of plan.waves[w]) {
        const m = byId.get(mid);
        if (!m) continue;
        const id = idByModule.get(mid)!;
        const deps = [
          ...rootDeps,
          ...m.deps.map((d) => idByModule.get(d)).filter((x): x is string => Boolean(x)),
        ];
        // Capable tier for HARD modules always, and for everything when exhaustive
        // (craft must not be single-shot on the cheapest model). Best-of-N on HARD
        // modules when ensembles are on by default (exhaustive).
        const tier: Task["modelTier"] = m.hard || ambition === "exhaustive" ? "strong" : undefined;
        const ensemble = this.codeEnsembleByDefault() && m.hard ? ensembleN : undefined;
        const task: Task = {
          id,
          title: clip(`${m.id}: ${m.purpose || "module"}`, 120),
          objective:
            `Implement the "${m.id}" module of the build.\n\n` +
            `PURPOSE: ${m.purpose || "(see mission)"}\n` +
            (m.interface ? `INTERFACE other modules import: ${m.interface}\n` : ``) +
            `\nFILES YOU OWN (write ONLY these — the engine blocks writes to files another task owns):\n${(m.files.length ? m.files : ["(decide within this module's scope)"]).map((f) => `  - ${f}`).join("\n")}\n\n` +
            (criteriaBlock ? `RELEVANT ACCEPTANCE CRITERIA (satisfy the ones this module covers; reference ids):\n${criteriaBlock}\n\n` : ``) +
            `Read before editing; match the codebase conventions. Build it FOR REAL — no stubs, TODOs, or hard-coded fakes standing in for real behavior. Run \`run_check\` after changes and leave your files compiling. report() with files_touched and which criteria you satisfied in key_facts.`,
          role: "coder",
          deps,
          verify: this.cfg.verification !== "off",
          modelTier: tier,
          ownedFiles: m.files.length ? m.files : undefined,
          ensemble,
          status: "pending",
          attempt: 1,
          wave: w + 1 + scaffoldWaveOffset,
          artifacts: [],
          createdAt: Date.now(),
          agentIds: [],
        };
        register(task);
        moduleCount++;
      }
    }
    this.buildPlanSeeded = true;
    this.journal.append("log", {
      level: "info",
      msg: `code mode: engine pre-created ${moduleCount} module task(s)${scaffoldWaveOffset ? " + scaffold" : ""} across ${plan.waves.length} wave(s) — workers fan out wide instead of waiting on the conductor`,
    });
  }

  /** A human-readable DESIGN.md from the pinned build plan (run artifact). */
  private renderDesignMd(plan: BuildPlan): string {
    const lines = [`# Build plan`, ``, `_Mission: ${this.meta.mission}_`, ``];
    if (this.acceptanceItems.length) {
      lines.push(`## Acceptance criteria`, ``, ...this.acceptanceItems.map((it) => `- [ ] **${it.id}** ${it.text}`), ``);
    }
    lines.push(`## Modules`, ``);
    for (const m of plan.modules) {
      lines.push(`### ${m.id}${m.hard ? " · hard" : ""}`, m.purpose || "", `- Files: ${m.files.join(", ") || "(tbd)"}`);
      if (m.interface) lines.push(`- Interface: ${m.interface}`);
      if (m.deps.length) lines.push(`- Depends on: ${m.deps.join(", ")}`);
      lines.push("");
    }
    if (plan.waves) {
      lines.push(`## Waves (conflict-free)`, ``, ...plan.waves.map((w, i) => `${i + 1}. ${w.join(", ")}`), ``);
    }
    return lines.join("\n");
  }

  /**
   * Split the free-text acceptance criteria into atomic tracked items (one cheap
   * LLM call). Degrades to a single whole-blob item on any failure — never fails
   * the run. No-op when there are no criteria or they were already restored on resume.
   */
  private async splitAcceptanceCriteria(): Promise<void> {
    if (this.acceptanceItems.length) return; // restored on resume
    const raw = (this.meta.options.acceptanceCriteria ?? "").trim();
    const ambition = this.codeAmbition();
    // Exhaustive missions get a derived feature checklist even with no explicit
    // criteria (so the surface area is enumerated, not left vague). Otherwise we
    // only split when the operator actually supplied criteria.
    if (!raw && ambition !== "exhaustive") return;
    // Scale the cap with ambition — the old flat 12 collapsed broad product asks
    // into a generic subset. Use the capable tier to derive an ambitious scope.
    const cap = ambition === "exhaustive" ? 40 : ambition === "prototype" ? 10 : 28;
    const tier = ambition === "prototype" ? "cheap" : "strong";
    const greenfield = this.repoProfile?.greenfield ?? false;
    let items: string[] = [];
    try {
      const res = await this.chatClient(this.cfg, {
        model: this.resolveModel(tier),
        messages: [{ role: "user", content: acceptanceCriteriaSplitPrompt(this.meta.mission, raw, { ambition, cap, greenfield, spec: this.productSpec }) }],
        thinking: ambition === "exhaustive",
        maxTokens: ambition === "exhaustive" ? 4096 : 1024,
        signal: this.ac.signal,
      });
      this.onUsage(this.resolveModel(tier), res.usage);
      const parsed = parseJsonLoose<unknown>(res.content || "[]");
      if (Array.isArray(parsed)) items = parsed.map((x) => String(x).trim()).filter(Boolean).slice(0, cap);
    } catch {
      /* degrade below */
    }
    if (!items.length) items = raw ? [raw] : []; // never lose explicit criteria — track the whole blob as one item
    if (!items.length) return; // no criteria and the model gave nothing — skip
    this.acceptanceItems = items.map((text, i) => ({ id: `AC${i + 1}`, text, met: false }));
    this.journal.append("code.criteria", { items: this.acceptanceItems });
  }

  private panelSize(): number {
    const n = Number(this.meta.options.panelSize) || this.cfg.forecastPanelSize || 5;
    return Math.min(11, Math.max(3, Math.round(n)));
  }

  // ---- forecast tunable precedence: per-run option → cfg default. For the four
  // knobs that have a ledger-learned chooser (binary k, mc k, market weight,
  // sports market weight), the learned value wins UNLESS the operator pinned it
  // (forecastOverrides) — preserving the engine's "learned beats configured"
  // discipline while making every run reproducible. The shared ladder is
  // learnedTunable(); each fc* below only supplies the four parts that differ.
  private fcDecompose(): boolean {
    return this.meta.options.forecastDecompose ?? this.cfg.forecastDecompose;
  }
  private fcMaxSubQuestions(): number {
    return Math.max(1, this.meta.options.forecastMaxSubQuestions ?? this.cfg.forecastMaxSubQuestions ?? 6);
  }
  private fcCoherenceProbe(): boolean {
    return this.meta.options.forecastCoherenceProbe ?? this.cfg.forecastCoherenceProbe;
  }
  private fcSimulate(): boolean {
    return this.meta.options.forecastSimulate ?? this.cfg.forecastSimulate;
  }
  /**
   * The frozen fitted artifact of the active saved model, if any. A "frozen"
   * model reuses a captured statistical fit verbatim — reproducible and beating
   * the live learners (but never an explicit per-run override). Cached per run.
   */
  private _frozenFitted: FittedParams | null | undefined;
  private frozenFitted(): FittedParams | null {
    if (this._frozenFitted !== undefined) return this._frozenFitted;
    const id = this.meta.options.forecastModelId;
    if (!id) return (this._frozenFitted = null);
    try {
      const m = getModel(id);
      this._frozenFitted = m && m.fitMode === "frozen" && m.fitted ? m.fitted : null;
    } catch {
      this._frozenFitted = null;
    }
    return this._frozenFitted;
  }

  /**
   * Resolve a ledger-learned tunable under the fixed precedence: an explicit
   * per-run pin wins, else a frozen saved model's captured fit, else the live
   * ledger-learned value, else the static base (also the fallback when the
   * learner throws). Encoded once so a new learned knob is a four-field call,
   * not another copy of this ladder.
   */
  private learnedTunable<T>(p: { base: T; pinned?: boolean; frozen: (fz: FittedParams) => T; learn: () => T }): T {
    if (p.pinned) return p.base;
    const fz = this.frozenFitted();
    if (fz) return p.frozen(fz);
    try {
      return p.learn();
    } catch {
      return p.base;
    }
  }

  private fcExtremizeK(ledger: ReturnType<typeof loadLedger>, domain?: DomainId): number {
    const base = this.meta.options.forecastExtremizeK ?? this.cfg.forecastExtremizeK;
    return this.learnedTunable({
      base,
      pinned: this.meta.options.forecastOverrides?.extremizeK,
      frozen: (fz) => fz.extremizeK,
      learn: () => chooseExtremizeK(ledger, base, domain),
    });
  }
  private fcExtremizeKMc(ledger: ReturnType<typeof loadLedger>, domain?: DomainId): number {
    // Multiple-choice extremization: a separate exponent from the binary k (the
    // per-option GMO+renormalize geometry has a different optimum). Pinned by its
    // own extremizeKMc flag, inheriting the binary extremizeK pin when unset — so
    // pinning binary k still pins mc k (old behavior) until an operator detaches them.
    const base = this.meta.options.forecastExtremizeK ?? this.cfg.forecastExtremizeK;
    return this.learnedTunable({
      base,
      pinned: this.meta.options.forecastOverrides?.extremizeKMc ?? this.meta.options.forecastOverrides?.extremizeK,
      frozen: (fz) => fz.extremizeKMc ?? fz.extremizeK,
      learn: () => chooseExtremizeKMc(ledger, base, domain),
    });
  }
  private fcMarketWeight(ledger: ReturnType<typeof loadLedger>, domain?: DomainId): number {
    const base = this.meta.options.forecastMarketWeight ?? this.cfg.forecastMarketWeight;
    return this.learnedTunable({
      base,
      pinned: this.meta.options.forecastOverrides?.marketWeight,
      frozen: (fz) => fz.marketWeight,
      learn: () => chooseMarketWeight(ledger, base, domain),
    });
  }
  private fcSportsMarketWeight(ledger: ReturnType<typeof loadLedger>, domain?: DomainId): number {
    const base = this.meta.options.forecastSportsMarketWeight ?? this.cfg.forecastSportsMarketWeight;
    return this.learnedTunable({
      base,
      pinned: this.meta.options.forecastOverrides?.sportsMarketWeight,
      frozen: (fz) => fz.sportsMarketWeight,
      learn: () => chooseSportsMarketWeight(ledger, base, domain),
    });
  }

  /** The domain key for this forecast (q.sports keeps a resumed sports run keyed correctly). */
  private forecastDomain(q?: ForecastQuestion): DomainId | undefined {
    return this.domainMatch?.pack ?? (q?.sports ? "sports" : undefined);
  }

  /** Read-only context for the domain-pack hooks (registry detection, plan, etc.). */
  private domainCtx(): DomainCtx {
    return {
      cfg: this.cfg,
      mission: this.meta.mission,
      today: new Date(this.meta.createdAt).toISOString().slice(0, 10),
      operatorDate: this.meta.options.resolutionDate,
      single: Boolean(this.meta.options.forecastSingle),
      decompose: this.fcDecompose(),
      maxSubQuestions: this.fcMaxSubQuestions(),
      signal: this.ac.signal,
      ask: async (prompt: string, maxTokens: number) => {
        // Cheap tier — domain classification / milestone decomposition are
        // mechanical, matching the other cheap-model sub-tasks (sim structure,
        // coherence probe, market same-question check).
        const model = this.cfg.cheapModel || this.meta.options.model;
        const res = await this.chatClient(this.cfg, {
          model,
          priority: "high",
          messages: [{ role: "user", content: prompt }],
          thinking: false,
          maxTokens,
          signal: this.ac.signal,
        });
        this.onUsage(model, res.usage);
        return res.content || "";
      },
      log: (level, msg) => this.journal.append("log", { level, msg }),
    };
  }

  /** calibrationBlock reads the ledger from disk — a corrupt file must never kill a run. */
  private safeCalibrationBlock(): string {
    try {
      return calibrationBlock();
    } catch {
      return "";
    }
  }

  /**
   * Pre-step for forecast runs: turn the mission into the set of resolvable
   * sub-forecasts that best answers it. A clean question yields one; an
   * open-ended question fans out into several (each independently resolvable).
   * Best-effort and never blocks — decomposition → single-question sharpening
   * → a mechanically-built binary question, so a flaky model costs sharpness,
   * never the run. The chosen plan is journaled (forecast.plan) so the operator
   * sees exactly what is being forecast.
   */
  private async planForecast(): Promise<void> {
    const commit = (qs: ForecastQuestion[], brief: string) => {
      this.questions = qs.map((q, i) => ({ ...q, id: q.id ?? `sf${i + 1}` }));
      this.forecastBrief = brief;
      // Carry the domain so a resumed run rehydrates domainMatch (and thus
      // per-domain learning + data-grounded drivers); the reducer restores it.
      this.journal.append("forecast.plan", { brief, questions: this.questions, domain: this.domainMatch?.pack ?? null });
      // Per-question events keep the primary-question state path working.
      for (const q of this.questions) this.journal.append("forecast.question", { question: q });
      // Human-readable echo so a detached run surfaces its interpretation in
      // the dashboard/log — best-effort transparency, never blocks.
      const echo =
        this.questions.length > 1
          ? `forecasting ${this.questions.length} sub-forecasts${brief ? ` — ${brief}` : ""}:\n` +
            this.questions.map((q) => `  • [${q.id}] (${q.kind}, by ${q.resolutionDate}) ${oneLine(q.text, 110)}`).join("\n")
          : `forecasting: ${oneLine(this.questions[0]?.text ?? "", 140)} (${this.questions[0]?.kind}, resolves ${this.questions[0]?.resolutionDate})`;
      this.journal.append("log", { level: "info", msg: echo });
      // A durable receipt of the run's settings. The toggles + domain are the
      // EFFECTIVE values; the three *Base weights are the configured inputs
      // BEFORE frozen/ledger learning (the actual learned values land per
      // sub-forecast in the forecast.aggregated/ledger records). Ignored by the
      // state reducer — purely a receipt for the UI/operator.
      this.journal.append("forecast.config", {
        domain: this.domainMatch?.pack ?? null,
        panelSize: this.panelSize(),
        decompose: this.fcDecompose(),
        maxSubQuestions: this.fcMaxSubQuestions(),
        coherenceProbe: this.fcCoherenceProbe(),
        simulate: this.fcSimulate(),
        extremizeKBase: this.meta.options.forecastExtremizeK ?? this.cfg.forecastExtremizeK,
        marketWeightBase: this.meta.options.forecastMarketWeight ?? this.cfg.forecastMarketWeight,
        sportsMarketWeightBase: this.meta.options.forecastSportsMarketWeight ?? this.cfg.forecastSportsMarketWeight,
        overrides: this.meta.options.forecastOverrides ?? {},
        modelId: this.meta.options.forecastModelId ?? null,
      });
    };

    // Tournament imports arrive already sharp (the platform wrote the precise
    // question and criteria) — re-planning would drift from what it resolves on.
    const preset = this.meta.options.presetQuestion;
    if (preset?.text && preset.resolutionCriteria && ISO_DATE.test(preset.resolutionDate ?? "")) {
      commit([preset], "");
      return;
    }

    // Domain packs: if a registered domain claims the mission, it OWNS the
    // decomposition — e.g. sports → winner/total/margin, each anchored to the
    // sharp betting line and resolvable from the box score. Deterministic
    // matchers run first (free); the generic planner below is the fallback for
    // any mission no pack claims, so this never regresses the open-ended path.
    // Tournament imports keep their own sharp question (origin set).
    if (!this.meta.options.forecastOrigin) {
      try {
        const ctx = this.domainCtx();
        // An operator/UI domain pick wins over auto-detection; otherwise detect.
        const picked = this.meta.options.domainPack;
        const match: IntentMatch | null =
          picked && packById(picked)
            ? { pack: picked, confidence: 1, source: "operator" }
            : await detectDomain(ctx);
        if (match) {
          this.domainMatch = match;
          const pack = packById(match.pack);
          const planned = await pack?.plan?.(ctx, match);
          if (planned && planned.questions.length) {
            commit(planned.questions, planned.brief);
            return;
          }
          // Pack matched but declined to decompose (e.g. no upcoming game / no
          // API key): keep the match for the aggregation/sim/resolve seams and
          // fall through to the generic planner.
        }
      } catch (e) {
        this.journal.append("log", { level: "info", msg: `domain decomposition skipped: ${errMsg(e)}` });
      }
    }

    const today = new Date(this.meta.createdAt).toISOString().slice(0, 10);
    const operatorDate = this.meta.options.resolutionDate;
    const maxN = this.fcMaxSubQuestions();
    const decompose = this.fcDecompose() && !this.meta.options.forecastSingle;
    // A "when will X happen" mission must be forecast as TIMING (date/numeric).
    // The planner on a small model sometimes swaps it for a "which party" (mc)
    // or "will it" (binary) question — a different quantity entirely. Detect it
    // and force a re-plan, then a timing-typed mechanical fallback.
    const timing = isTimingMission(this.meta.mission);
    const timingFix =
      'the mission asks WHEN something happens — return a single "date" forecast of the TIMING (when it occurs), NOT a "which"/"who" (mc) or a "will-it-by-DATE" (binary) question. Do not change what is being forecast.';
    const ask = async (prompt: string, maxTokens: number): Promise<string> => {
      const res = await this.chatClient(this.cfg, {
        model: this.meta.options.conductorModel,
        priority: "high",
        messages: [{ role: "user", content: prompt }],
        thinking: false,
        maxTokens,
        signal: this.ac.signal,
      });
      this.onUsage(this.meta.options.conductorModel, res.usage);
      return res.content || "";
    };

    // 1) Open-ended decomposition (may return one sub-forecast for a clean mission).
    if (decompose) {
      let lastErr = "";
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const out = await ask(
            forecastPlanPrompt(this.meta.mission, today, operatorDate) +
              (lastErr ? `\n\nYour previous reply was unusable (${lastErr}). Reply with ONLY the JSON object.` : ""),
            2048
          );
          const plan = parseForecastPlan(out, operatorDate, today, maxN);
          if (plan) {
            // Quantity-swap guard: a timing ("when will X") mission must yield at
            // least one timing-typed forecast — otherwise the planner replaced
            // "when" with a different quantity (a "which party"/"will it" swap).
            // Retry (then fall through to sharpen, then a date fallback).
            if (timing && !plan.questions.some((q) => TIMING_KINDS.has(q.kind))) {
              lastErr = timingFix;
              continue;
            }
            commit(plan.questions, plan.brief);
            return;
          }
          lastErr = "not a valid {brief, questions:[...]} object";
        } catch (e) {
          if (this.ac.signal.aborted) return;
          lastErr = errMsg(e);
        }
      }
    }

    // 2) Single-question sharpening (--single, decomposition disabled, or it failed).
    let parsed: ForecastQuestion | null = null;
    let lastErr = "";
    for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
      try {
        const out = await ask(
          sharpenQuestionPrompt(this.meta.mission, today, operatorDate) +
            (lastErr ? `\n\nYour previous reply was unusable (${lastErr}). Reply with ONLY the JSON object.` : ""),
          1024
        );
        parsed = parseQuestionJson(out, operatorDate);
        if (parsed && timing && !TIMING_KINDS.has(parsed.kind)) {
          parsed = null; // quantity-swap — retry with the correction
          lastErr = timingFix;
        } else if (!parsed) {
          lastErr = "not valid JSON with the required fields";
        }
      } catch (e) {
        if (this.ac.signal.aborted) return;
        lastErr = errMsg(e);
      }
    }

    // 3) Mechanical fallback — preserve the asked quantity: a timing mission
    // becomes a date forecast (when it happens), everything else a binary.
    if (!parsed) {
      const fallbackDate =
        operatorDate && ISO_DATE.test(operatorDate)
          ? operatorDate
          : new Date(this.meta.createdAt + 90 * 86_400_000).toISOString().slice(0, 10);
      parsed = timing
        ? {
            text: oneLine(this.meta.mission, 300),
            kind: "date",
            resolutionCriteria:
              'Resolves to the date the event described in the question first occurs, per authoritative public reporting; resolves "never" if it has not occurred by the resolution date.',
            resolutionDate: fallbackDate,
          }
        : {
            text: oneLine(this.meta.mission, 300),
            kind: "binary",
            resolutionCriteria:
              "Resolves YES if the event described in the question has occurred by the resolution date, per authoritative public reporting.",
            resolutionDate: fallbackDate,
          };
      this.journal.append("log", {
        level: "warn",
        msg: `question planning failed — using the mission verbatim as a ${parsed.kind} question`,
      });
    }
    commit([parsed], "");
  }

  /**
   * Validate and clamp a submit_forecast payload into a Forecast, or null
   * when the numbers are unusable (the task retries with a fresh agent).
   */
  private intakeForecast(args: Record<string, unknown>, q: ForecastQuestion | null): Forecast | null {
    if (!q) return null;
    const strList = (v: unknown, max: number) =>
      Array.isArray(v) && v.length ? v.map((x) => clip(String(x), 300)).slice(0, max) : undefined;
    const f: Forecast = {
      // Stamp the sub-forecast id so the panel partitions correctly when an
      // open question decomposed (omitted for single-question runs).
      ...(this.questions.length > 1 && q.id ? { questionId: q.id } : {}),
      method: canonicalMethodLabel(oneLine(String(args.method ?? "unspecified"), 60)),
      rationale: String(args.rationale ?? "").trim(),
      baseRates: strList(args.base_rates, 6),
      keyDrivers: strList(args.key_drivers, 8),
      updateTriggers: strList(args.update_triggers, 8),
      submittedAt: Date.now(),
    };
    if (q.kind === "binary") {
      let p = Number(args.probability);
      if (!Number.isFinite(p)) return null;
      // The schema asks for a 1-99 percentage; tolerate a 0-1 fraction. A bare
      // "1" is read as 1% (the schema's scale), not as certainty.
      if (p > 1) p = p / 100;
      else if (p === 1) p = 0.01;
      f.probability = clampProb(p);
      // Lenient: a missing prior never voids the intake — the analytical gate
      // enforces it with feedback the panelist can actually act on.
      const rawPrior = Number(args.prior);
      if (Number.isFinite(rawPrior)) {
        let pr = rawPrior;
        if (pr > 1) pr = pr / 100;
        else if (pr === 1) pr = 0.01;
        f.prior = clampProb(pr);
      }
    } else if (q.kind === "mc") {
      const probs = normalizeOptionProbs(args.option_probs, q.options ?? []);
      if (!probs) return null;
      f.optionProbs = probs;
    } else if (q.kind === "date") {
      // Quantiles arrive as ISO dates; the engine works in epoch-days.
      const partial: Partial<Record<"p5" | "p10" | "p25" | "p50" | "p75" | "p90" | "p95", number>> = {};
      for (const key of ["p5", "p10", "p25", "p50", "p75", "p90", "p95"] as const) {
        if (args[key] === undefined) continue;
        const d = isoToDays(String(args[key]));
        if (d !== null) partial[key] = d;
      }
      const quantiles = monotoneQuantiles(partial);
      if (!quantiles) return null;
      f.quantiles = quantiles;
      let pn = Number(args.p_never);
      if (Number.isFinite(pn)) {
        if (pn > 1) pn = pn / 100;
        f.pNever = clampProb(pn);
      }
    } else {
      const partial: Partial<Record<"p5" | "p10" | "p25" | "p50" | "p75" | "p90" | "p95", number>> = {};
      for (const key of ["p5", "p10", "p25", "p50", "p75", "p90", "p95"] as const) {
        const v = Number(args[key]);
        if (args[key] !== undefined && Number.isFinite(v)) partial[key] = v;
      }
      const quantiles = monotoneQuantiles(partial);
      if (!quantiles) return null;
      f.quantiles = quantiles;
    }
    return f;
  }

  /** Human-readable headline for one panelist's forecast. */
  private forecastHeadline(f: Forecast): string {
    if (this.question?.kind === "mc" && f.optionProbs) {
      const ranked = Object.entries(f.optionProbs).sort((a, b) => b[1] - a[1]);
      return ranked.map(([opt, p]) => `"${oneLine(opt, 40)}" ${Math.round(p * 100)}%`).slice(0, 4).join(" · ");
    }
    if (this.question?.kind === "date" && f.quantiles) {
      const never = typeof f.pNever === "number" ? ` · P(never by horizon) ${Math.round(f.pNever * 100)}%` : "";
      return `p10 ${daysToIso(f.quantiles.p10)} / p50 ${daysToIso(f.quantiles.p50)} / p90 ${daysToIso(f.quantiles.p90)}${never}`;
    }
    if (this.question?.kind === "binary" || f.probability !== undefined) {
      return `P(YES) = ${Math.round((f.probability ?? 0.5) * 100)}%`;
    }
    const u = this.question?.unit ? ` ${this.question.unit}` : "";
    return `p10 ${f.quantiles!.p10}${u} / p50 ${f.quantiles!.p50}${u} / p90 ${f.quantiles!.p90}${u}`;
  }

  /** "prior 55% → final 62%" when the panelist committed a base-rate prior. */
  private priorNote(f: Forecast): string {
    return typeof f.prior === "number" && typeof f.probability === "number"
      ? ` (base-rate prior ${Math.round(f.prior * 100)}% → final ${Math.round(f.probability * 100)}%)`
      : "";
  }

  /**
   * Classic report derived from a structured forecast — shared by panelist
   * intake (runWorker) and the engine's coherence probe so every downstream
   * consumer (conductor digests, red-team, verifier, synthesizer, UI) sees
   * the same shape.
   */
  private forecastReportFields(f: Forecast): { report: string; keyFacts: string[] } {
    const headline = `${this.forecastHeadline(f)}${this.priorNote(f)}`;
    const report = [
      `FORECAST [${f.method}]: ${headline}`,
      "",
      f.rationale,
      f.baseRates?.length ? `\nBase rates:\n${f.baseRates.map((b) => `- ${b}`).join("\n")}` : "",
      f.keyDrivers?.length ? `\nKey drivers:\n${f.keyDrivers.map((d) => `- ${d}`).join("\n")}` : "",
      f.updateTriggers?.length ? `\nUpdate triggers:\n${f.updateTriggers.map((u) => `- ${u}`).join("\n")}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    return { report, keyFacts: [`${f.method} forecast: ${headline}`, ...(f.keyDrivers ?? []).slice(0, 4)] };
  }

  /** Structured sources from a terminal tool's args — only real http(s) URLs survive. */
  private parseSources(v: unknown): SourceRef[] {
    if (!Array.isArray(v)) return [];
    return (v as Record<string, unknown>[])
      .filter((s) => s && typeof s === "object" && /^https?:\/\//.test(String(s.url ?? "")))
      .slice(0, 80)
      .map((s) => ({
        url: clip(String(s.url), 500),
        title: s.title ? clip(String(s.title), 200) : undefined,
        date: s.date ? clip(String(s.date), 40) : undefined,
        note: s.note ? clip(String(s.note), 300) : undefined,
      }));
  }

  /** Resolve which sub-forecast a forecaster task answers; defaults to the primary. */
  private questionFor(task: Task): ForecastQuestion | null {
    if (!this.questions.length) return null;
    const id = task.questionId ?? extractQuestionRef(`${task.objective}\n${task.context ?? ""}`);
    return (id && this.questions.find((q) => q.id === id)) || this.questions[0];
  }

  /**
   * Latest usable forecast per method label for one sub-forecast — revisions
   * and the probe replace/extend originals. With one question (the common
   * case) every forecaster matches; with several, panelists are partitioned by
   * the question id stamped on their forecast.
   */
  private panelFromTasks(questionId?: string): Task[] {
    const q = questionId ? this.questions.find((x) => x.id === questionId) : this.question;
    if (!q) return [];
    const qid = q.id;
    const single = this.questions.length <= 1;
    const byMethod = new Map<string, Task>();
    for (const t of this.taskList()) {
      if (t.status !== "done" || !t.forecast) continue;
      // Partition by question id once decomposed; a forecast with no id belongs to the primary.
      if (!single && (t.forecast.questionId ?? this.questions[0].id) !== qid) continue;
      const prev = byMethod.get(t.forecast.method);
      if (!prev || prev.forecast!.submittedAt <= t.forecast.submittedAt) byMethod.set(t.forecast.method, t);
    }
    return [...byMethod.values()].filter((t) =>
      q.kind === "binary"
        ? typeof t.forecast!.probability === "number"
        : q.kind === "mc"
          ? Boolean(t.forecast!.optionProbs)
          : Boolean(t.forecast!.quantiles)
    );
  }

  /**
   * Engine-injected time-window discipline: a "by DATE" probability is about
   * the remaining window, not the topic in general. Computed at worker-spawn
   * time so multi-day runs don't drift. Scoped to the sub-forecast the task answers.
   */
  private hazardLine(q: ForecastQuestion | null = this.question): string {
    if (!q) return "";
    const today = new Date().toISOString().slice(0, 10);
    const deadline = Date.parse(`${q.resolutionDate}T23:59:59Z`);
    if (!Number.isFinite(deadline)) return "";
    const days = Math.ceil((deadline - Date.now()) / 86_400_000);
    return days >= 0
      ? `TIME WINDOW: today is ${today}; the question resolves ${q.resolutionDate} — ${days} day(s) remain. A "by date" probability is about THIS window: think in per-period hazard rates, and remember that less remaining time means less probability, whatever the headlines say.`
      : `TIME WINDOW: today is ${today}; the stated resolution date (${q.resolutionDate}) has already passed — forecast whether the event had occurred by that date, on the evidence available now.`;
  }

  /**
   * Mechanical panel aggregation + the persistent ledger record. Runs once,
   * at the top of synthesis: median + extremized geometric mean of odds for
   * binary panels, trimmed-mean quantiles for numeric ones. The latest
   * forecast per method label wins, so red-team revision rounds replace their
   * originals instead of double-counting. Binary aggregates are then anchored
   * toward a verified matching market price (best-effort, engine-owned).
   */
  private async aggregateAndLedger(): Promise<void> {
    if (!this.forecastMode() || !this.questions.length) return;
    // Read the resolved ledger once and reuse across every sub-forecast.
    let ledger: ReturnType<typeof loadLedger> = [];
    try {
      ledger = loadLedger();
    } catch {
      /* no ledger yet — defaults apply */
    }
    for (const q of this.questions) {
      if (!q.id || this.aggregates.has(q.id)) continue; // idempotent on resume
      await this.aggregateOne(q, ledger);
    }
    // Scenario simulation runs AFTER every panel aggregate exists (drivers may
    // span sub-forecasts). Base ledger records are already durable; the stage
    // appends an "updated" patch carrying the sim cross-check (best-effort).
    try {
      await this.simulationStage(ledger);
    } catch (e) {
      this.journal.append("log", { level: "warn", msg: `scenario simulation failed: ${errMsg(e)}` });
    }
  }

  /** Aggregate + ledger one sub-forecast. The math is the v0.13.0 pipeline, scoped to question q. */
  private async aggregateOne(q: ForecastQuestion, ledger: ReturnType<typeof loadLedger>): Promise<void> {
    const panel = this.panelFromTasks(q.id);
    if (!panel.length) {
      this.journal.append("log", {
        level: "warn",
        msg: `forecast: no panel forecasts submitted for ${q.id ?? "question"} — no aggregate`,
      });
      return;
    }
    // The domain pack behind this forecast — the per-domain calibration key for
    // every learner below and the ledger stamp. q.sports keeps a resumed sports
    // run keyed correctly even when domainMatch was not re-set.
    const domain = this.forecastDomain(q);
    // mc gets its own learned exponent (kMc); binary and date-pNever use the
    // binary k. aggregateQuantiles ignores k entirely (dilation handles width).
    const k = q.kind === "mc" ? this.fcExtremizeKMc(ledger, domain) : this.fcExtremizeK(ledger, domain);
    // Extremization assumes independent evidence: a panel that cited the same
    // pages holds fewer independent views than it has members, so k shrinks
    // with the panel's source overlap. Probability-shaped kinds only.
    const overlap =
      q.kind === "binary" || q.kind === "mc"
        ? evidenceOverlap(panel.map((t) => (t.sources ?? []).map((s) => s.url)))
        : 0;
    let mw: Record<string, number> = {};
    try {
      const fzmw = this.frozenFitted();
      mw = q.kind === "binary" || q.kind === "mc" ? (fzmw ? fzmw.methodWeights : methodWeights(ledger, domain)) : {};
    } catch {
      /* equal weights */
    }
    const weights = panel.map((t) => mw[t.forecast!.method] ?? 1);
    // Panel-size conditioning: a smaller panel carries more individual information
    // per member (needs more extremization); a larger panel is already closer to
    // the crowd average (needs less). Scale the fitted k proportionally to the
    // reference panel size (5) vs the current panel size.
    const panelK = q.kind === "binary" || q.kind === "mc"
      ? 1 + (k - 1) * (5 / Math.max(2, panel.length))
      : k;
    let agg: AggregateForecast;
    try {
      agg =
        q.kind === "binary"
          ? aggregateBinary(panel.map((t) => t.forecast!.probability!), scaleK(panelK, overlap), weights)
          : q.kind === "mc"
            ? aggregateMc(panel.map((t) => t.forecast!.optionProbs!), q.options ?? [], scaleK(panelK, overlap), weights)
            : aggregateQuantiles(panel.map((t) => t.forecast!.quantiles!), k);
    } catch (e) {
      this.journal.append("log", { level: "error", msg: `forecast aggregation failed (${q.id}): ${errMsg(e)}` });
      return;
    }
    if (q.kind === "mc") agg.evidenceOverlap = overlap;
    // Date questions carry a separate never-mass. P(never-by-horizon) is a
    // binary forecast in disguise, so it gets the same extremized,
    // overlap-scaled GMO treatment as a binary panel — not the raw GMO.
    if (q.kind === "date") {
      const pNevers = panel
        .map((t) => t.forecast!.pNever)
        .filter((p): p is number => typeof p === "number")
        .map(clampProb);
      if (pNevers.length) {
        const dateOverlap = evidenceOverlap(panel.map((t) => (t.sources ?? []).map((s) => s.url)));
        const lo = pNevers.reduce((s, p) => s + Math.log(p / (1 - p)), 0) / pNevers.length;
        const kEff = pNevers.length > 1 ? scaleK(k, dateOverlap) : 1;
        const odds = Math.pow(Math.exp(lo), kEff);
        agg.pNever = clampProb(odds / (1 + odds));
      }
    }
    // Numeric & date intervals: correct systematic LLM over-confidence by
    // dilating the combined quantiles away from p50 (the within-forecaster
    // share the LOP can't fix). The factor is learned from the resolved record
    // and falls back to a conservative default; the pre-dilation quantiles are
    // kept so the next fit refits on un-dilated values — never circular. pNever
    // is a separate binary-style mass and stays untouched.
    if ((q.kind === "numeric" || q.kind === "date") && agg.quantiles) {
      const fz = this.frozenFitted();
      // Asymmetric (per-tail) interval calibration (B3): widen the lower and upper
      // tails by their own learned factors. Frozen models carry dLo/dUp; older
      // ones fall back to the symmetric quantileDilation on both tails.
      const cal = fz
        ? { dLo: fz.quantileDilationLo ?? fz.quantileDilation, dUp: fz.quantileDilationUp ?? fz.quantileDilation, n: fz.quantileDilationN, source: "learned" as const }
        : fitIntervalCalibration(ledger, undefined, domain);
      agg.predilationQuantiles = agg.quantiles;
      agg.dilation = { d: Number(((cal.dLo + cal.dUp) / 2).toFixed(2)), dLo: cal.dLo, dUp: cal.dUp, source: cal.source, n: cal.n };
      if (cal.dLo !== 1 || cal.dUp !== 1) {
        agg.quantiles = applyAsymmetricDilation(agg.quantiles, cal.dLo, cal.dUp, Boolean(agg.logSpace));
        this.journal.append("log", {
          level: "info",
          msg: `interval dilation (${q.id}, lo×${cal.dLo}/up×${cal.dUp}, ${cal.source}, n=${cal.n}): tails widened around the median`,
        });
      }
      // Sports line anchor: pull the DILATED panel toward the sharp total/margin
      // line. The line is already calibrated, so it is NOT dilated; width stays
      // the panel's, location is pulled toward the book. We snapshot the
      // post-dilation/pre-blend quantiles (blendedQ) so a future weight refit
      // never sees the market — exactly the discipline the binary chain uses.
      const sm = q.sports;
      const lineVal = sm?.facet === "total" ? sm.lineAtCreate?.total : sm?.facet === "margin" ? sm.lineAtCreate?.spread : undefined;
      if (sm && (sm.facet === "total" || sm.facet === "margin") && typeof lineVal === "number" && typeof sm.sigma === "number" && sm.sigma > 0) {
        const base = this.fcSportsMarketWeight(ledger, domain);
        const wEff = Math.max(0, base - 1 / panel.length);
        if (wEff > 0) {
          const mq = lineToQuantiles(lineVal, sm.sigma);
          agg.components = agg.components ?? {};
          agg.components.blendedQ = agg.quantiles;
          agg.components.marketLine = { line: lineVal, sigma: sm.sigma, lineKind: sm.facet, weight: Number(wEff.toFixed(4)) };
          agg.quantiles = blendQuantilesWithMarket(agg.quantiles, mq, wEff);
          this.journal.append("log", {
            level: "info",
            msg: `sports line anchor (${q.id}, ${sm.facet} line ${lineVal} σ${sm.sigma}, residual weight ${wEff.toFixed(2)}): p50 ${Math.round(agg.components.blendedQ.p50)} → ${Math.round(agg.quantiles.p50)}`,
          });
        }
      }
    }
    if (q.kind === "mc" && q.sports?.facet === "winner" && agg.optionProbs && typeof q.sports.lineAtCreate?.pHome === "number") {
      // Sports winner: an mc over the two team names (plus "Draw" for 3-way
      // books) — anchor its option probabilities to the de-vigged moneyline,
      // the sharpest win-prob source.
      const sm = q.sports;
      const market = sportsWinnerMarket(sm);
      // Every market option must be a real facet option (guards a name mismatch).
      if (Object.keys(market).every((o) => o in agg.optionProbs!)) {
        const wEff = Math.max(0, this.fcSportsMarketWeight(ledger, domain) - 1 / panel.length);
        if (wEff > 0) {
          const before = agg.optionProbs[sm.home];
          agg.optionProbs = blendOptionProbs(agg.optionProbs, market, wEff);
          const pd = sm.lineAtCreate!.pDraw;
          this.journal.append("log", {
            level: "info",
            msg: `sports moneyline anchor (${q.id}, ${sm.home} ${Math.round(market[sm.home] * 100)}%${typeof pd === "number" ? ` / draw ${Math.round(market.Draw * 100)}%` : ""}, residual weight ${wEff.toFixed(2)}): P(${sm.home}) ${Math.round(before * 100)}% → ${Math.round(agg.optionProbs[sm.home] * 100)}%`,
          });
        }
      }
    }
    if (q.kind === "mc" && agg.optionProbs) {
      // mc recalibration (B2): the multiple-choice analogue of binary
      // recalibration — a learned shared logistic correcting systematic mc
      // over/under-confidence, applied per-option then renormalized. Best-effort.
      try {
        const fzm = this.frozenFitted();
        const mcRecal = fzm ? fzm.mcRecalibration ?? null : fitMcRecalibration(ledger, domain);
        if (mcRecal) {
          // Snapshot the PRE-recalibration option probs so the next mc-recal fit
          // reads un-recalibrated numbers (never circular — mirrors binary's
          // components.blended/extremized and numeric's predilationQuantiles).
          agg.components = agg.components ?? {};
          agg.components.preRecalOptionProbs = { ...agg.optionProbs };
          agg.optionProbs = applyMcRecalibration(agg.optionProbs, mcRecal);
          this.journal.append("log", {
            level: "info",
            msg: `mc recalibration (${q.id}, a=${mcRecal.a}, b=${mcRecal.b}, n=${mcRecal.n}): option probabilities recalibrated`,
          });
        }
      } catch {
        /* mc recalibration is best-effort */
      }
    }
    if (q.kind === "binary") {
      agg.evidenceOverlap = overlap;
      agg.components = { panelGmo: agg.gmo, extremized: agg.probability };
      // Market anchor: blend toward a verified market price in log-odds space
      // AFTER extremization (the market is already an aggregate).
      const anchor = await this.marketAnchor(q, ledger);
      if (anchor) {
        // The panel already carries ~one share of the market via its
        // market-anchored lens (forecasters consult market_odds), so the
        // mechanical blend must add only the RESIDUAL market weight — subtract
        // 1/n. 1/n is a deliberate upper bound on the embedded share (a future
        // learnable constant); store the effective weight so the ledger and
        // logs reflect what was actually applied.
        const wEff = Math.max(0, anchor.weight - 1 / panel.length);
        anchor.weight = Number(wEff.toFixed(4));
        const blended = blendWithMarket(agg.probability!, anchor.probability, wEff);
        agg.components.market = anchor;
        agg.components.blended = blended;
        agg.probability = blended;
        this.journal.append("log", {
          level: "info",
          msg: `market anchor (${q.id}): [${anchor.platform}] ${Math.round(anchor.probability * 100)}% (residual weight ${wEff.toFixed(2)} after −1/${panel.length} panel share) — panel ${Math.round(agg.components.extremized! * 100)}% → blended ${Math.round(blended * 100)}%`,
        });
      }
      // Recalibration: fitted on the ledger's own resolved record (pre-recalibration values).
      try {
        const fzr = this.frozenFitted();
        const recal = fzr ? fzr.recalibration : fitRecalibration(ledger, domain);
        if (recal) {
          const r = applyRecalibration(agg.probability!, recal);
          agg.components.recalibrated = r;
          if (Math.abs(r - agg.probability!) >= 0.005) {
            this.journal.append("log", {
              level: "info",
              msg: `recalibration (${q.id}, a=${recal.a}, b=${recal.b}, n=${recal.n}): ${Math.round(agg.probability! * 100)}% → ${Math.round(r * 100)}%`,
            });
          }
          agg.probability = r;
        }
      } catch {
        /* recalibration is best-effort */
      }
    }
    // H2: sequential Bayesian-style update on a re-forecast. When this run
    // SUPERSEDES a prior forecast of the same question, the prior's published
    // posterior is real information — blend toward it (log-odds for binary,
    // per-tau for numeric/date, per-option for mc) instead of discarding it and
    // re-litigating the base rate from scratch, which is higher-variance. The
    // prior-trust weight is a fixed default for now (learnable from
    // supersede→resolved chains later); the new panel still dominates at 0.7.
    const supersedesId = this.meta.options.supersedes;
    if (supersedesId) {
      const prior = ledger.find((e) => e.id === supersedesId);
      const PRIOR_W = 0.3;
      // Only blend when the prior is genuinely a re-forecast of THIS question:
      // same kind and same question text. Guards a multi-question run from
      // applying one supersedes id to every sub-question, or a kind mismatch.
      if (prior && prior.question?.kind === q.kind && prior.question?.text === q.text) {
        if (q.kind === "binary" && typeof agg.probability === "number" && typeof prior.aggregate.probability === "number") {
          const updated = blendWithMarket(agg.probability, prior.aggregate.probability, PRIOR_W);
          this.journal.append("log", {
            level: "info",
            msg: `sequential update (${q.id}, supersedes ${supersedesId}, prior weight ${PRIOR_W}): ${Math.round(agg.probability * 100)}% → ${Math.round(updated * 100)}%`,
          });
          agg.probability = updated;
          // Record the post-supersede value in the component chain so the later
          // simulation blend builds on TOP of the sequential update (it reads the
          // chain, not agg.probability) instead of silently discarding it — and so
          // the sim-weight refit scores the true published headline of a re-forecast.
          agg.components = agg.components ?? {};
          agg.components.superseded = updated;
        } else if ((q.kind === "numeric" || q.kind === "date") && agg.quantiles && prior.aggregate.quantiles) {
          agg.quantiles = blendQuantiles(agg.quantiles, prior.aggregate.quantiles, PRIOR_W);
          // pNever is a published, scored mass too — update it toward the prior in
          // log-odds so a date re-forecast doesn't keep a stale never-by-horizon.
          if (typeof agg.pNever === "number" && typeof prior.aggregate.pNever === "number") {
            agg.pNever = blendWithMarket(agg.pNever, prior.aggregate.pNever, PRIOR_W);
          }
        } else if (q.kind === "mc" && agg.optionProbs && prior.aggregate.optionProbs && Object.keys(prior.aggregate.optionProbs).every((o) => o in agg.optionProbs!)) {
          agg.optionProbs = blendOptionProbs(agg.optionProbs, prior.aggregate.optionProbs, PRIOR_W);
        }
      }
    }
    if (q.id) {
      this.aggregates.set(q.id, agg);
      this.panelTasksByQ.set(q.id, panel);
    }
    const panelRecs = panel.map((t, i) => ({
      taskId: t.id,
      method: t.forecast!.method,
      probability: t.forecast!.probability,
      prior: t.forecast!.prior,
      quantiles: t.forecast!.quantiles,
      ...(t.forecast!.optionProbs ? { optionProbs: t.forecast!.optionProbs } : {}),
      ...(typeof t.forecast!.pNever === "number" ? { pNever: t.forecast!.pNever } : {}),
      ...(weights[i] !== 1 ? { weight: Number(weights[i].toFixed(3)) } : {}),
    }));
    const ledgerId = rid("f");
    this.journal.append("forecast.aggregated", { questionId: q.id, question: q, aggregate: agg, panel: panelRecs, ledgerId });
    // Cancelled runs keep the aggregate for the report but stay out of the
    // ledger — a half-run panel is not a forecast the system should be scored on.
    if (this.finishReason.includes("cancel")) return;
    const triggers = [...new Set(panel.flatMap((t) => t.forecast!.updateTriggers ?? []))].slice(0, 12);
    const origin = this.meta.options.forecastOrigin;
    const supersedes = this.meta.options.supersedes;
    const multi = this.questions.length > 1;
    const modelId = this.meta.options.forecastModelId;
    const rec: LedgerCreated = {
      v: 1,
      rec: "created",
      id: ledgerId,
      runId: this.meta.id,
      t: Date.now(),
      question: q,
      aggregate: agg,
      panel: panelRecs,
      ...(triggers.length ? { triggers } : {}),
      ...(q.kind === "binary" || q.kind === "mc" ? { evidenceOverlap: overlap } : {}),
      ...(domain ? { domain } : {}),
      ...(modelId ? { modelId } : {}),
      ...(origin ? { origin } : {}),
      ...(supersedes ? { supersedes } : {}),
      // Sub-forecasts of one open question group by the run id + share the brief.
      ...(multi ? { setId: this.meta.id, brief: this.forecastBrief } : {}),
    };
    // Write the base record durably NOW (JSON.stringify snapshots the pre-sim
    // aggregate). The simulation stage appends an "updated" patch afterward, so
    // a crash in between can never lose the forecast — at worst it loses the
    // sim cross-check, leaving a clean base record.
    try {
      appendLedger(rec);
    } catch (e) {
      this.journal.append("log", { level: "warn", msg: `forecast ledger write failed: ${errMsg(e)}` });
    }
    if (q.id) this.forecastLedgerByQ.set(q.id, rec);
  }

  /**
   * Find a liquid market that is verifiably the same question and compute its
   * blend weight. Best-effort by design: any failure (no match, thin volume,
   * model hiccup, network) returns null and the panel number stands. A WRONG
   * anchor is worse than none, so the match must clear a term-overlap bar AND
   * a cheap-model same-question check.
   */
  private async marketAnchor(q: ForecastQuestion, ledger: ReturnType<typeof loadLedger>): Promise<MarketAnchor | null> {
    // The pinned/cfg base gates the anchor: a configured 0 means "no market
    // anchoring", decided BEFORE any learned fit (so a learner can't resurrect
    // it). fcMarketWeight then applies the ledger-learned weight (unless pinned).
    const pinned = this.meta.options.forecastMarketWeight ?? this.cfg.forecastMarketWeight;
    if (!(pinned > 0)) return null;
    // Tournament leakage rule: a question imported FROM a market must not be
    // anchored back to market prices — the ledger's "did the panel beat the
    // market" signal (and every weight fitted on it) would become circular.
    if (this.meta.options.forecastOrigin) return null;
    const base = this.fcMarketWeight(ledger, this.forecastDomain(q));
    const deadline = withTimeout(this.ac.signal, 45_000);
    try {
      const hits = await marketOdds(this.cfg, q.text, 8, deadline.signal);
      const terms = q.text.toLowerCase().split(/\s+/).filter((t) => t.length > 2);
      if (!terms.length) return null;
      const relevance = (h: MarketHit) => {
        const hay = h.title.toLowerCase();
        return terms.reduce((s, t) => s + (hay.includes(t) ? 1 : 0), 0) / terms.length;
      };
      // Manifold's play-money volumes are discounted to real-money-equivalent
      // terms BEFORE the floor and the liquidity weight — 25K mana clears the
      // same bar as $500. The discounted value is also what gets stored, so
      // chooseMarketWeight and the backtest refit on the weight actually used.
      const liquidity = (h: MarketHit) => {
        const raw = h.volume ?? (h.forecasters ? h.forecasters * 100 : 0);
        return h.platform === "manifold" ? raw / MANIFOLD_VOLUME_DISCOUNT : raw;
      };
      // Coarse close-date gate: a market that already closed (a stale price, no
      // longer a live crowd signal) or whose close date is far from the
      // question's resolution window is a DIFFERENT horizon ("Will X by June?"
      // vs by 2027). Reject it before the precise-but-fallible LLM same-question
      // check; unknown close dates pass through to that check. "A WRONG anchor
      // is worse than none."
      const DAY = 86_400_000;
      const qResMs = Date.parse(q.resolutionDate);
      const closeCompatible = (h: MarketHit): boolean => {
        if (!h.closes) return true;
        const c = Date.parse(h.closes);
        if (!Number.isFinite(c)) return true;
        if (c < Date.now() - 2 * DAY) return false; // already closed
        return !Number.isFinite(qResMs) || Math.abs(c - qResMs) <= 200 * DAY;
      };
      const candidates = hits
        .filter(
          (h) => typeof h.probability === "number" && relevance(h) >= 0.5 && liquidity(h) >= 500 && closeCompatible(h)
        )
        .sort((a, b) => liquidity(b) - liquidity(a));
      const best = candidates[0];
      if (!best) return null;
      const weight = base * liquidityFactor(liquidity(best));
      if (weight < 0.02) return null;
      // Same-question check: term overlap can't tell direction or deadline
      // apart ("Will X happen by June?" vs "Will X be banned by June?").
      const model = this.cfg.cheapModel || this.meta.options.model;
      // Monetary-amount / unit check: extract numbers from both the question
      // and the market title, and reject if the magnitudes differ by >10x
      // (e.g. "$5 billion" vs "$5 million" — term overlap passes but the
      // magnitudes are in different universes).
      const qNums = (q.text.match(/\$?([\d,.]+)\s*(billion|million|trillion|thousand|B|M|T|K)?/gi) || [])
        .map((m) => {
          const n = parseFloat(m.replace(/[^\d.]/g, ""));
          const unit = /billion|B/i.test(m) ? 1e9 : /million|M/i.test(m) ? 1e6 : /trillion|T/i.test(m) ? 1e12 : /thousand|K/i.test(m) ? 1e3 : 1;
          return n * unit;
        })
        .filter((n) => n > 0);
      const mNums = (best.title.match(/\$?([\d,.]+)\s*(billion|million|trillion|thousand|B|M|T|K)?/gi) || [])
        .map((m) => {
          const n = parseFloat(m.replace(/[^\d.]/g, ""));
          const unit = /billion|B/i.test(m) ? 1e9 : /million|M/i.test(m) ? 1e6 : /trillion|T/i.test(m) ? 1e12 : /thousand|K/i.test(m) ? 1e3 : 1;
          return n * unit;
        })
        .filter((n) => n > 0);
      if (qNums.length && mNums.length) {
        const qMax = Math.max(...qNums);
        const mMax = Math.max(...mNums);
        if (qMax > 0 && mMax > 0 && (qMax / mMax > 10 || mMax / qMax > 10)) {
          this.journal.append("log", { level: "info", msg: `market anchor rejected: monetary magnitude mismatch (question ~${qMax.toExponential(2)}, market ~${mMax.toExponential(2)})` });
          return null;
        }
      }
      const res = await this.chatClient(this.cfg, {
        model,
        priority: "high",
        messages: [
          {
            role: "user",
            content: `A forecasting engine wants to anchor its estimate to a prediction-market price, but only if the market is genuinely the SAME question.

QUESTION: ${q.text}
Resolution criteria: ${q.resolutionCriteria}
Resolution date: ${q.resolutionDate}

MARKET: [${best.platform}] ${best.title}${best.closes ? ` (closes ${best.closes})` : ""}

Compare side-by-side:
1. Same event? (the market's YES must mean this question's YES)
2. Same direction? (not the inverse)
3. Compatible deadline?

Reply with exactly one word: SAME, DIFFERENT, or UNCERTAIN.`,
          },
        ],
        thinking: false,
        maxTokens: 12,
        signal: deadline.signal,
      });
      this.onUsage(model, res.usage);
      // Reject UNCERTAIN — a wrong anchor is worse than none.
      if (!/^\s*SAME\b/i.test(res.content || "")) {
        if (/^\s*UNCERTAIN\b/i.test(res.content || "")) {
          this.journal.append("log", { level: "info", msg: "market anchor rejected: same-question check returned UNCERTAIN" });
        }
        return null;
      }
      return {
        platform: best.platform,
        url: best.url,
        title: best.title,
        probability: clampMarketProb(best.probability!),
        // Discounted (real-money-equivalent) volume — the number liquidityFactor saw.
        volume: liquidity(best),
        weight,
      };
    } catch (e) {
      this.journal.append("log", { level: "info", msg: `market anchor skipped: ${errMsg(e)}` });
      return null;
    } finally {
      deadline.dispose();
    }
  }

  /**
   * Whether to run the grounded scenario simulation. Forced by the --simulate
   * flag (or the forecastSimulate config); otherwise auto-triggered when the
   * mission decomposed into 2+ sub-forecasts — the case where genuine grounded
   * sub-conditions exist to compose. Never blocks the run.
   */
  private shouldRunSimulation(): boolean {
    if (this.fcSimulate()) return true;
    return this.questions.length >= 2;
  }

  /**
   * Build the grounded driver catalog for question q — the ONLY legal driver
   * universe, assembled entirely from deterministic-math outputs. The LLM may
   * reference these by handle but can neither extend the catalog nor supply a
   * marginal of its own. Primary drivers are genuine sub-conditions (sibling
   * sub-forecasts + q's verified market). Reference-class base rates are added
   * ONLY as a fallback when fewer than two primary drivers exist — using a base
   * rate of q as a "driver" of q is partly circular, so it is a last resort for
   * single-question runs, not material on a decomposed question.
   */
  private buildDriverCatalog(q: ForecastQuestion): SimDriver[] {
    const drivers: SimDriver[] = [];
    // Other sub-forecasts are the cleanest grounded sub-conditions.
    for (const sf of this.questions) {
      if (!sf.id || sf.id === q.id) continue;
      const agg = this.aggregates.get(sf.id);
      if (!agg) continue;
      const label = oneLine(sf.text, 80);
      if (sf.kind === "binary" && typeof agg.probability === "number") {
        drivers.push({ id: `sf_${sf.id}`, label, marginal: { kind: "binary", probability: clampProb(agg.probability) }, provenance: { kind: "sub-forecast", ref: sf.id, label } });
      } else if ((sf.kind === "numeric" || sf.kind === "date") && agg.quantiles) {
        drivers.push({
          id: `sf_${sf.id}`,
          label,
          marginal: { kind: "quantiles", quantiles: agg.quantiles, logSpace: Boolean(agg.logSpace) },
          threshold: agg.quantiles.p50,
          provenance: { kind: "sub-forecast", ref: sf.id, label },
        });
      }
      // mc sub-forecasts are not used as copula drivers in this version.
    }
    // The verified market anchor is deliberately NOT added as a sim driver: it
    // is already blended into the top-down headline this simulation is
    // cross-checked against, so including it would (1) bias the bottom-up vs
    // top-down divergence toward agreement by construction and (2) double-count
    // the market once the sim earns blend weight. The cross-check stays a
    // genuinely independent, fundamentals-only composition.
    // Fallback only: reference-class base rates committed by the panel (numeric
    // percentages). Added solely to give an otherwise-driverless single question
    // something to compose — kept out of the decomposed case where the sibling
    // sub-forecasts are the clean, non-circular drivers.
    if (drivers.length < 2) {
      const panel = (q.id ? this.panelTasksByQ.get(q.id) : null) ?? this.panelFromTasks(q.id);
      const seen = new Set<number>();
      let bi = 0;
      for (const t of panel) {
        if (bi >= 4) break;
        for (const br of t.forecast?.baseRates ?? []) {
          if (bi >= 4) break;
          const m = /(\d+(?:\.\d+)?)\s*%/.exec(br); // requires an explicit % — avoids the 0.15-vs-15% ambiguity
          if (!m) continue;
          const p = Number(m[1]) / 100;
          if (!(p > 0.01 && p < 0.99)) continue;
          const bucket = Math.round(p * 100);
          if (seen.has(bucket)) continue;
          seen.add(bucket);
          const label = `base rate: ${oneLine(br, 70)}`;
          drivers.push({ id: `br_${bi}`, label, marginal: { kind: "binary", probability: clampProb(p) }, provenance: { kind: "base-rate", ref: br.slice(0, 120), label } });
          bi++;
        }
      }
    }
    return drivers;
  }

  /**
   * Engine-owned scenario simulation: a grounded forward Monte Carlo over the
   * first sub-forecast that has ≥2 grounded drivers. Best-effort and
   * conductor-independent (mirrors coherenceProbe). The LLM proposes only the
   * structure; the engine builds the catalog, runs the deterministic draws, and
   * blends the result into the headline ONLY at a weight the ledger has earned
   * (zero until then — a pure cross-check). Never blocks the run.
   */
  private async simulationStage(ledger: ReturnType<typeof loadLedger>): Promise<void> {
    if (!this.forecastMode() || !this.shouldRunSimulation()) return;
    if (this.ac.signal.aborted || this.finishReason.includes("cancel")) return;
    // Stage-level idempotence: exactly one simulation runs per run (the headline
    // outcome). If any question already carries a result — e.g. restored from the
    // journal on resume — the stage has already run; don't start a second one on
    // a different question.
    if (this.questions.some((q) => q.id && this.aggregates.get(q.id)?.simulationResult)) return;
    const forced = this.fcSimulate();
    const pack = this.domainMatch ? packById(this.domainMatch.pack) : undefined;
    for (const q of this.questions) {
      if (!q.id) continue;
      const agg = this.aggregates.get(q.id);
      if (!agg || agg.simulationResult) continue; // idempotent across resume
      // The generic catalog (sibling sub-forecasts + base rates) is the baseline.
      // A matched domain pack extends it with data-grounded drivers (options-
      // implied, OLS trends, counted reference classes) — the "deep modeling".
      let catalog = this.buildDriverCatalog(q);
      if (pack?.buildDrivers) {
        try {
          catalog = await pack.buildDrivers(this.domainCtx(), q, this.domainMatch!, catalog);
        } catch (e) {
          this.journal.append("log", { level: "info", msg: `domain drivers skipped (${q.id}): ${errMsg(e)}` });
        }
      }
      if (catalog.length < 2) continue;
      if (this.budgetExceeded()) {
        this.journal.append("log", { level: "info", msg: "scenario simulation skipped — budget is in the synthesis reserve" });
        return;
      }
      await this.simulationStageOne(q, agg, catalog, ledger);
      return; // one simulation per run (the headline outcome) — bounds cost
    }
    // The operator explicitly asked for a simulation but nothing was eligible —
    // say so rather than silently producing no scenario analysis.
    if (forced) {
      this.journal.append("log", {
        level: "warn",
        msg: "scenario simulation requested (--simulate) but skipped — fewer than 2 grounded drivers (a single question with no matching market and no parseable base-rate percentages). Decompose the question or widen the panel.",
      });
    }
  }

  /** Elicit structure, run the Monte Carlo, and fold the result into one aggregate. */
  private async simulationStageOne(q: ForecastQuestion, agg: AggregateForecast, catalog: SimDriver[], ledger: ReturnType<typeof loadLedger>): Promise<void> {
    const research = this.taskList().filter((t) => t.status === "done" && !t.forecast);
    const evidence = research.length ? truncateMiddle(research.map(reportBlock).join("\n\n"), 12_000, "chars") : "";
    const model = this.cfg.cheapModel || this.meta.options.model;
    let proposal: ReturnType<typeof parseSimStructure> = null;
    try {
      const res = await this.chatClient(this.cfg, {
        model,
        priority: "high",
        messages: [{ role: "user", content: simStructurePrompt(q, catalog, evidence) }],
        thinking: false,
        maxTokens: 1500,
        signal: this.ac.signal,
      });
      this.onUsage(model, res.usage);
      proposal = parseSimStructure(res.content || "");
    } catch (e) {
      const why = this.ac.signal.aborted ? "cancelled" : `structure call failed: ${errMsg(e)}`;
      this.journal.append("log", { level: "info", msg: `scenario simulation (${q.id}): ${why}` });
      return;
    }
    if (!proposal) {
      this.journal.append("log", { level: "info", msg: `scenario simulation (${q.id}): structure parse failed — skipped` });
      return;
    }
    const v = validateSimStructure(proposal, catalog, q.kind, q.options);
    if (!v.ok || !v.spec) {
      this.journal.append("log", { level: "info", msg: `scenario simulation (${q.id}) rejected: ${v.reason}${v.dropped.length ? ` (dropped ungrounded: ${v.dropped.join(", ")})` : ""}` });
      return;
    }
    // A matched pack may request a Student-t copula (ν) for joint tail dependence
    // among its grounded drivers; otherwise the Gaussian copula (ν=∞).
    // A matched pack may request a Student-t copula (ν) for joint tail dependence
    // among its grounded drivers; otherwise the Gaussian copula (ν=∞). For
    // generic (no pack) finance/economic questions, default to a t-copula with
    // ν=6 — the same as the finance domain — because fat-tail co-movement is
    // the central risk in financial scenarios (the 2008 CDO failure was exactly
    // a Gaussian copula underestimating tail dependence).
    const packDf = this.domainMatch ? packById(this.domainMatch.pack)?.copulaDf : undefined;
    const copulaDf = packDf ?? (this.isFinanceQuestion(q) ? 6 : undefined);
    const result = runSimulation(v.drivers, v.spec, v.deps, 10_000, 1738, agg, copulaDf);
    let w = 0;
    try {
      w = chooseSimulationWeight(ledger, q.kind, undefined, this.forecastDomain(q));
    } catch {
      /* weight stays 0 — pure cross-check */
    }
    const c = (agg.components = agg.components ?? {});
    const sa = result.simulatedAggregate;
    const pct = (p: number) => Math.round(p * 100);
    if (q.kind === "binary" && typeof sa.probability === "number") {
      c.simulated = sa.probability;
      // The SAME chain the sim-weight fit scores (preSimBinaryHeadline): superseded
      // (H2) first, so the blend builds ON TOP of a re-forecast's sequential update
      // rather than silently rebuilding from the pre-supersede base.
      const pre = preSimBinaryHeadline(c, agg.probability ?? 0.5);
      const lod = (p: number) => Math.log(clampProb(p) / (1 - clampProb(p)));
      c.simDivergence = Number(Math.abs(lod(sa.probability) - lod(pre)).toFixed(3));
      c.simBlendWeight = w;
      if (w > 0) {
        agg.probability = blendWithMarket(pre, sa.probability, w);
        this.journal.append("log", { level: "info", msg: `simulation blend (${q.id}): panel ${pct(pre)}% + sim ${pct(sa.probability)}% (w=${w}) → ${pct(agg.probability)}%` });
      }
    } else if ((q.kind === "numeric" || q.kind === "date") && sa.quantiles) {
      c.simulatedQ = sa.quantiles;
      c.simDivergence = Number(result.coherence.divergence.toFixed(3));
      c.simBlendWeight = w;
      // Snapshot the pre-sim headline (unconditionally, even at w=0) so a future
      // sim-weight refit reads the non-circular pre-blend value, mirroring the
      // binary components chain and preRecalOptionProbs.
      if (agg.quantiles) c.preSimQuantiles = { ...agg.quantiles };
      if (w > 0 && agg.quantiles) {
        agg.quantiles = blendQuantiles(agg.quantiles, sa.quantiles, w);
        this.journal.append("log", { level: "info", msg: `simulation blend (${q.id}): interval blended toward the bottom-up sim at w=${w}` });
      }
    } else if (q.kind === "mc" && sa.optionProbs) {
      c.simulatedOptionProbs = sa.optionProbs;
      c.simDivergence = Number(result.coherence.divergence.toFixed(3));
      c.simBlendWeight = w;
      if (agg.optionProbs) c.preSimOptionProbs = { ...agg.optionProbs };
      if (w > 0 && agg.optionProbs) {
        agg.optionProbs = blendOptionProbs(agg.optionProbs, sa.optionProbs, w);
        this.journal.append("log", { level: "info", msg: `simulation blend (${q.id}): option probabilities blended toward the sim at w=${w}` });
      }
    }
    agg.simulationResult = result;
    // Patch the durable base ledger record with the sim-augmented aggregate.
    // Best-effort: the base record already stands on its own if this fails.
    // The base id comes from this run's map, or — on a resumed run where the map
    // is empty — from the already-written ledger record for this question.
    const baseId =
      (q.id ? this.forecastLedgerByQ.get(q.id)?.id : undefined) ??
      ledger.find((e) => e.runId === this.meta.id && e.question.id === q.id)?.id;
    if (baseId && !this.finishReason.includes("cancel")) {
      try {
        appendLedger({ v: 1, rec: "updated", id: baseId, t: Date.now(), aggregate: agg, simulationRan: true });
      } catch (e) {
        this.journal.append("log", { level: "warn", msg: `forecast ledger sim-update failed: ${errMsg(e)}` });
      }
    }
    // Carry the post-sim aggregate so a resumed run restores the simulation
    // (and any blended headline) and the idempotence gate fires — see state.ts.
    this.journal.append("forecast.simulated", {
      questionId: q.id,
      aggregate: agg,
      simulated: sa,
      scenarios: result.scenarios,
      sensitivity: result.sensitivity,
      coherence: result.coherence,
      drivers: result.drivers,
      weight: w,
      dropped: v.dropped,
    });
    const tag = w > 0 ? `blended at w=${w}` : "cross-check only";
    const div = result.coherence.verdict === "high" ? " — ⚠ diverges from the panel; see scenario analysis" : "";
    this.journal.append("log", {
      level: "info",
      msg: `scenario simulation (${q.id}): ${v.drivers.length} grounded drivers, ${result.scenarios.length} scenarios, modal "${oneLine(result.modalScenario?.description ?? "", 80)}" (${tag})${div}`,
    });
  }

  /** The simulation cross-check block for the synthesizer (the first simulated sub-forecast). */
  private forecastSimBlock(): string {
    for (const q of this.questions) {
      const agg = q.id ? this.aggregates.get(q.id) : null;
      if (agg?.simulationResult) return simulationBlock(q, agg.simulationResult, agg.components?.simBlendWeight ?? 0);
    }
    return "";
  }

  /**
   * The exact-numbers block(s) the synthesizer must echo. For a decomposed
   * question this is the brief plus one block per sub-forecast (in plan order);
   * for a single question it is one block, byte-identical to before.
   */
  private forecastBlocks(): string {
    const blocks: string[] = [];
    for (const q of this.questions) {
      const agg = q.id ? this.aggregates.get(q.id) : null;
      if (!agg) continue;
      const panelLines = (q.id ? (this.panelTasksByQ.get(q.id) ?? []) : []).map(
        (t) =>
          `- ${t.id} [${t.forecast!.method}] → ${this.forecastHeadline(t.forecast!)}${this.priorNote(t.forecast!)} — ${oneLine(t.forecast!.rationale, 160)}`
      );
      blocks.push(aggregateBlock(q, agg, panelLines));
    }
    if (!blocks.length) return "";
    if (blocks.length === 1) return blocks[0];
    const header = this.forecastBrief
      ? `OVERALL QUESTION: ${this.meta.mission}\nBRIEF: ${this.forecastBrief}\n${blocks.length} sub-forecasts:`
      : `${blocks.length} sub-forecasts:`;
    return `${header}\n\n${blocks.map((b, i) => `── SUB-FORECAST ${i + 1} ──\n${b}`).join("\n\n")}`;
  }

  /**
   * Engine-owned de-biasing probe: LLMs systematically inflate "Will X
   * happen?" because affirmative text dominates retrieval (P(X)+P(¬X) ≠ 1
   * when asked separately). The engine re-asks the question INVERTED with one
   * cheap agent, flips the answer, and folds it into the panel as method
   * "inverted-framing" — conductor-independent and deterministic.
   *
   * Atomic journaling: nothing is journaled until the probe completes, so it
   * never exists in a resumable "running" state — a crash mid-probe simply
   * loses it and the idempotence gate re-probes on resume.
   */
  private async coherenceProbe(): Promise<void> {
    if (!this.fcCoherenceProbe() || !this.forecastMode()) return;
    if (this.ac.signal.aborted || this.finishReason.includes("cancel")) return;
    // Probe each binary sub-forecast (cap to bound cost on a wide decomposition).
    const binaryQs = this.questions.filter((q) => q.kind === "binary").slice(0, 4);
    const primaryId = this.questions[0]?.id;
    for (const q of binaryQs) {
      if (this.budgetExceeded()) {
        this.journal.append("log", { level: "info", msg: "coherence probe skipped — budget is in the synthesis reserve" });
        return;
      }
      if (!this.panelFromTasks(q.id).length) continue;
      // Idempotent across resume, scoped per sub-forecast: the (method, question) pair is the marker.
      if (
        this.taskList().some(
          (t) => t.forecast?.method === "inverted-framing" && (t.forecast.questionId ?? primaryId) === q.id
        )
      )
        continue;
      await this.coherenceProbeOne(q);
    }
  }

  /** One inverted-framing probe for a single binary sub-forecast q. */
  private async coherenceProbeOne(q: ForecastQuestion): Promise<void> {
    const multi = this.questions.length > 1;
    const research = this.taskList().filter((t) => t.status === "done" && !t.forecast);
    const digest = research.length ? truncateMiddle(research.map(reportBlock).join("\n\n"), 30_000, "chars") : "";
    const agentId = rid("p");
    const model = this.cfg.cheapModel || this.meta.options.model;
    const system = `You are an independent forecaster answering the INVERTED form of a question — a deliberate check against affirmative-framing bias. Argue the NO case first.

${questionBlock(q)}

YOUR TASK: estimate the probability this question resolves NO — that the event does NOT occur per the criteria by the date.
${digest ? `\nRESEARCH GATHERED BY THE SWARM\n${digest}\n` : ""}
PROTOCOL
- Argue the strongest case for NO first (the status quo usually wins — count how often "nothing happens" won in comparable situations), then the strongest case for YES, then weigh them.
- Use web_search / fetch_url / market_odds only for load-bearing facts the research above doesn't cover; you have at most 8 tool steps.
- In submit_forecast, "probability" and "prior" mean P(NO) here. The engine flips them mechanically — just answer the question as asked, never 0 or 100.
- End with submit_forecast(...).`;

    // No stop hook (the run is finishing by design) and a tight wall clock —
    // operator control is no longer polled during synthesis, so a wedged
    // probe must kill itself.
    const all = workerToolset(this.cfg);
    const deadline = withTimeout(new AbortController().signal, 240_000);
    try {
      const outcome = await runAgent({
        cfg: this.cfg,
        agentId,
        model,
        thinking: this.meta.options.thinking,
        reasoningEffort: this.meta.options.reasoningEffort,
        system,
        kickoff: "Work the inverted question now, then call submit_forecast(...).",
        tools: { web_search: all.web_search, fetch_url: all.fetch_url, market_odds: all.market_odds },
        terminal: [submitForecastTool("binary")],
        maxSteps: 8,
        signal: deadline.signal,
        ctx: { ...this.makeToolCtx(agentId, null, deadline.signal), readBlackboard: () => "", searchNotes: undefined },
        // Quiet hooks: only usage counts; events are journaled atomically below.
        hooks: { onUsage: this.onUsage },
      });
      if (outcome.terminal?.name !== "submit_forecast") {
        this.journal.append("log", { level: "warn", msg: "coherence probe produced no forecast — panel unchanged" });
        return;
      }
      const args = outcome.terminal.args as Record<string, unknown>;
      const f = this.intakeForecast(args, q);
      if (!f || typeof f.probability !== "number") {
        this.journal.append("log", { level: "warn", msg: "coherence probe forecast was unusable — panel unchanged" });
        return;
      }
      // Evidence quality gate: a probe with no sources or a thin rationale
      // (<100 words) is just contrarian for its own sake — don't let it move
      // the panel. The probe must earn its influence with real evidence.
      const rationaleWords = (f.rationale ?? "").split(/\s+/).filter(Boolean).length;
      const sourceCount = (this.parseSources(args.sources)).length;
      if (sourceCount === 0 || rationaleWords < 100) {
        this.journal.append("log", {
          level: "info",
          msg: `coherence probe for ${q.id ?? "question"} skipped: insufficient evidence (${sourceCount} sources, ${rationaleWords} words — needs >=1 source and >=100 words)`,
        });
        return;
      }
      // Flip into P(YES) space. The prior was committed in P(NO) space too —
      // drop it rather than risk a half-flipped pair (exempt from the gate).
      f.probability = clampProb(1 - f.probability);
      f.prior = undefined;
      f.method = "inverted-framing"; // engine-owned: dedup, ledger, and idempotence key on this label
      if (multi && q.id) f.questionId = q.id;
      f.rationale = `(Inverted-framing probe: the agent estimated P(NO); the engine flipped it to P(YES).) ${f.rationale}`;
      const derived = this.forecastReportFields(f);
      const sources = this.parseSources(args.sources);
      const now = Date.now();
      const task: Task = {
        id: this.allocId(), // deliberately exempt from maxTasks: exactly one engine task per run
        title: "Coherence probe — inverted framing",
        objective:
          "Engine-run de-biasing probe: forecast the inverted question (probability of NO), flipped back to P(YES) before aggregation.",
        role: "forecaster",
        deps: [],
        verify: false,
        status: "done",
        attempt: 1,
        wave: this.currentWave(),
        artifacts: [],
        createdAt: now,
        startedAt: now,
        endedAt: Date.now(),
        agentIds: [agentId],
        forecast: f,
        ...(multi && q.id ? { questionId: q.id } : {}),
        report: derived.report,
        reportStatus: "done",
        keyFacts: derived.keyFacts,
        sources: sources.length ? sources : undefined,
      };
      this.tasks.set(task.id, task);
      this.taskOrder.push(task.id);
      this.journal.append("task.created", { task });
      this.journal.append("agent.spawned", { agentId, taskId: task.id, role: "forecaster", model, purpose: task.title });
      this.journal.append("agent.done", { agentId, taskId: task.id, steps: outcome.steps });
      this.journal.append("forecast.submitted", { taskId: task.id, agentId, forecast: f });
      this.journal.append("task.report", {
        taskId: task.id,
        status: "done",
        report: task.report,
        artifacts: [],
        keyFacts: task.keyFacts,
        sources: task.sources,
      });
      this.journal.append("task.status", { taskId: task.id, status: "done", attempt: 1 });
      this.journal.append("log", {
        level: "info",
        msg: `coherence probe: P(NO) estimate flipped to P(YES)=${Math.round(f.probability * 100)}% and joined the panel as "inverted-framing"`,
      });
    } finally {
      deadline.dispose();
    }
  }

  /** Run a team:true task as a sub-swarm sharing this run's everything. */
  private async runTeam(task: Task): Promise<void> {
    const remaining = Math.max(0, this.meta.options.maxTokens - this.spentTokens);
    // A conductor-requested team size is honored but never above the run's own
    // parallelism cap; the default is half the parent, ceilinged at 32.
    const defaultWorkers = Math.max(2, Math.min(32, Math.floor(this.meta.options.maxWorkers / 2)));
    const workers = Math.min(task.teamMaxWorkers || defaultWorkers, this.meta.options.maxWorkers);
    const childMeta: RunMeta = {
      ...this.meta,
      mission: `${task.objective}${task.context ? `\n\nContext from the parent conductor:\n${task.context}` : ""}`,
      options: {
        ...this.meta.options,
        maxWorkers: workers,
        maxTokens: Math.min(remaining, task.teamBudgetTokens || Math.max(50_000, Math.floor(remaining / 4))),
        maxTasks: Math.min(this.meta.options.maxTasks, 24),
      },
    };
    // Clamps are visible, not silent: the operator should know when a team got
    // less than the conductor asked for, and why.
    if (task.teamMaxWorkers && workers < task.teamMaxWorkers) {
      this.journal.append("log", {
        level: "warn",
        msg: `${task.id}: team workers clamped ${task.teamMaxWorkers} → ${workers} (run maxWorkers)`,
      });
    }
    if (task.teamBudgetTokens && childMeta.options.maxTokens < task.teamBudgetTokens) {
      this.journal.append("log", {
        level: "warn",
        msg: `${task.id}: team budget clamped ${task.teamBudgetTokens} → ${childMeta.options.maxTokens} (remaining run budget)`,
      });
    }
    this.journal.append("team.created", {
      taskId: task.id,
      maxWorkers: childMeta.options.maxWorkers,
      budgetTokens: childMeta.options.maxTokens,
      requestedWorkers: task.teamMaxWorkers,
      requestedBudget: task.teamBudgetTokens,
    });
    const child = new Executor(this.cfg, childMeta, new TeamJournal(this.journal, task.id), {
      mode: "team",
      teamId: task.id,
      sandbox: this.sandbox,
      runDirPath: this.runDirPath,
      onUsageForward: (model, usage) => {
        // Absorb tokens/cost only — the child already journaled the usage event.
        this.spentTokens += usage.promptTokens + usage.completionTokens;
        this.cost += usageCost(usage, this.cfg.pricing[model]);
      },
      parentSignal: this.ac.signal,
      sharedNotes: this.notes,
    });
    await child.run();
    // Release all claims held by the ended team.
    this.blackboard.releaseTeamClaims(task.id);
    if (this.ac.signal.aborted) {
      this.finalizeTask(task, "failed", "run cancelled");
      return;
    }
    const report = child.teamReport || "(team produced no consolidated report)";
    for (const a of child.teamArtifacts()) if (!task.artifacts.includes(a)) task.artifacts.push(a);
    const ok = child.anyTaskDone();
    const reportStatus: "done" | "blocked" = ok ? "done" : "blocked";
    task.report = report;
    task.reportStatus = reportStatus;
    this.journal.append("team.report", { taskId: task.id, report, artifacts: task.artifacts });
    this.journal.append("task.report", { taskId: task.id, status: reportStatus, report, artifacts: task.artifacts });
    this.finalizeTask(task, ok ? "done" : "failed", report);
  }

  private async mainLoop(): Promise<void> {
      while (!this.finishing) {
        this.drainControl();
        if (this.finishing) break;
        if (this.paused) {
          // Paused: let inflight tasks drain, but don't start new ones.
          // When resumed, the loop continues normally.
          if (this.inflight.size > 0) {
            await Promise.race([...this.inflight.values()]);
            this.drainControl();
            this.drainSettled();
            continue;
          }
          // Nothing running — sleep briefly and re-check for resume.
          await sleep(500);
          continue;
        }
        if (this.budgetExceeded()) {
          this.finishing = true;
          this.finishReason = "token budget reached";
          const reserve = this.synthReserveTokens();
          if (reserve > 0) {
            this.journal.append("log", {
              level: "info",
              msg: `token budget reached — winding down with ~${Math.round(reserve / 1000)}K tokens reserved for synthesis`,
            });
          }
          break;
        }
        if (this.journal.degraded) {
          // The journal is the source of truth; if it can't be written, the
          // run must stop loudly rather than burn tokens on unrecorded work.
          this.finishing = true;
          this.finishReason = "journal writes are failing — run state is no longer durable";
          this.ac.abort();
          break;
        }

        this.startReadyTasks();

        if (this.inflight.size === 0) {
          const runnable = this.runnableTasks();
          if (runnable.length > 0) continue; // loop starts them
          // Nothing running, nothing runnable. Include any reports that
          // settled while the conductor was mid-turn — they must not be lost.
          this.blockStuckTasks();
          const reports = this.drainSettled();
          if (!this.hasOpenWork()) {
            // Everything is terminal. Ask the conductor for a final decision.
            this.appendConductorUpdate("All tasks have settled and no tasks are runnable.", reports);
            await this.conductorTurn();
            // An errored turn is not a decision — keep looping so the breaker
            // can retry (and eventually trip) instead of misreading the error
            // as "the conductor chose to stop".
            if (this.lastConductorAction !== "spawn" && this.lastConductorAction !== "error") {
              this.finishing = true;
              this.finishReason = this.finishReason || "all tasks settled";
            }
          } else {
            // Stuck: pending tasks exist but can't run (failed/blocked deps).
            this.appendConductorUpdate(
              "Some tasks cannot run because their dependencies failed or were blocked. Re-plan around them or finish.",
              reports
            );
            await this.conductorTurn();
            if (this.lastConductorAction === "wait") {
              this.finishing = true;
              this.finishReason = "stalled: dependencies unmet and conductor chose to wait";
            }
          }
          continue;
        }

        // Tasks are running — wait for at least one to settle, then debounce:
        // at 100 agents, settles arrive constantly, and waking the conductor
        // for every one of them serializes the whole swarm on its turns.
        await Promise.race([...this.inflight.values()]);
        // Adaptive debounce: a fast conductor (short turns) can afford to batch
        // more settles (longer quiet period); a slow conductor should be woken
        // sooner so the swarm doesn't pile up while it processes. ~40% of the
        // last turn's duration, clamped to [500ms, 5s]. Env override preserved.
        const envDebounce = Number(process.env.SWARM_SETTLE_DEBOUNCE_MS ?? "0");
        const debounceMs = envDebounce > 0
          ? envDebounce
          : Math.min(5000, Math.max(500, Math.round(this.lastConductorTurnMs * 0.4)));
        const settleCap = Math.max(3, Math.ceil(this.activeWorkerCount() / 8));
        while (debounceMs > 0 && this.inflight.size > 0 && this.scheduler.settledSinceUpdate.length < settleCap) {
          const before = this.scheduler.settledSinceUpdate.length;
          await Promise.race([...this.inflight.values(), sleep(debounceMs)]);
          if (this.scheduler.settledSinceUpdate.length === before) break; // quiet period — flush to the conductor
          this.drainControl();
          if (this.finishing) break;
          this.startReadyTasks(); // settles free dep chains; don't idle workers during the debounce
          // Wave-boundary flush: if every task in the current wave has settled,
          // break the debounce immediately — the conductor needs to react to
          // wave completion (spawn the next wave) without waiting for the quiet period.
          const maxWave = Math.max(0, ...this.taskList().map((t) => t.wave));
          const waveTasks = this.taskList().filter((t) => t.wave === maxWave);
          if (waveTasks.length > 0 && waveTasks.every((t) => ["done", "failed", "blocked"].includes(t.status))) break;
        }
        this.drainControl();
        const reports = this.drainSettled();
        if (reports.length && !this.finishing) {
          this.appendConductorUpdate(undefined, reports);
          await this.conductorTurn();
        }
      }
  }

  /**
   * Strict-mode gap review before synthesis. Returns true when the conductor
   * accepted gap-filling work (the main loop must run again).
   */
  private gapPassDone = false;

  private async completenessPass(): Promise<boolean> {
    if (this.mode === "team") return false; // the root run owns gap review
    if (this.cfg.verification !== "strict" || this.gapPassDone) return false;
    if (this.fatal || this.ac.signal.aborted || this.budgetExceeded()) return false;
    if (this.finishReason.includes("cancel") || this.finishReason.includes("conductor unavailable")) return false;
    if (this.conductorBreaker.shouldDegrade) return false;
    if (!this.taskList().some((t) => t.status === "done")) return false;
    this.gapPassDone = true;
    let verdict = "";
    try {
      const res = await this.chatClient(this.cfg, {
        model: this.meta.options.conductorModel,
        messages: [
          {
            role: "user",
            content: completenessPrompt(
              this.meta.mission,
              this.cachedTaskTable(),
              truncateMiddle(this.taskList().map(reportBlock).join("\n\n"), 80_000, "chars")
            ),
          },
        ],
        thinking: false,
        maxTokens: 2048,
        signal: this.ac.signal,
      });
      this.onUsage(this.meta.options.conductorModel, res.usage);
      verdict = (res.content || "").trim();
    } catch (e) {
      this.journal.append("log", { level: "warn", msg: `completeness review failed: ${errMsg(e)}` });
      return false;
    }
    if (!verdict || /^COMPLETE\b/i.test(verdict)) {
      this.journal.append("log", { level: "info", msg: "completeness review: no gaps found" });
      return false;
    }
    this.journal.append("log", { level: "info", msg: `completeness review found gaps:\n${clip(verdict, 1500)}` });
    this.finishing = false;
    this.appendConductorUpdate(
      `COMPLETENESS REVIEW found gaps before final synthesis:\n${clip(verdict, 2000)}\n` +
        "Spawn focused tasks to close the REAL gaps (or finish if you judge them immaterial). This is the final round."
    );
    await this.conductorTurn();
    if (this.lastConductorAction === "spawn") return true;
    this.finishing = true;
    this.finishReason = this.finishReason || "all tasks settled";
    return false;
  }

  /**
   * The unified diff of all swarm changes vs the run's baseline SHA — the ground
   * truth for the diff-review + completeness/parity critics. `git add -AN`
   * (intent-to-add: .gitignore-aware, non-destructive) makes NEW untracked files
   * show up in the diff, which is essential when auto-commit is off and a
   * greenfield tree was never committed. Returns null on failure / no baseline.
   */
  private async codeBaselineDiff(): Promise<string | null> {
    if (!this.codeBaselineSha) return null;
    try {
      await this.sandbox.exec("git add -AN 2>/dev/null", { cwd: this.sandbox.workdir, timeoutSec: 30, signal: this.ac.signal });
    } catch {
      /* intent-to-add is best-effort — a committed tree diffs fine without it */
    }
    try {
      const r = await this.sandbox.exec(`git diff ${this.codeBaselineSha} 2>/dev/null`, { cwd: this.sandbox.workdir, timeoutSec: 60, signal: this.ac.signal });
      return r.out ?? "";
    } catch {
      return null;
    }
  }

  /**
   * Code mode: adversarial diff-review / spec-conformance critic. Runs after the
   * tree is green (the gate already proved it compiles + tests pass) and judges
   * the actual diff against the acceptance criteria + correctness/security/
   * convention rubrics — what "green" hides. Real findings reopen the conductor
   * loop, bounded by codeReviewMaxRounds. Returns true when it reopened the loop.
   */
  private async codeReviewPass(): Promise<boolean> {
    if (!this.codeMode() || !this.codeReviewEnabled()) return false;
    if (this.cfg.verification === "off") return false;
    if (this.fatal || this.ac.signal.aborted || this.budgetExceeded()) return false;
    if (this.finishReason.includes("cancel") || this.finishReason.includes("conductor unavailable")) return false;
    if (!this.lastGateGreen) return false; // only review a green tree
    // Exhaustive builds get multiple review passes to drive findings to closure
    // rather than shipping after a single look.
    const base = this.cfg.codeReviewMaxRounds ?? 1;
    const maxRounds = this.codeAmbition() === "exhaustive" ? Math.max(2, base) : base;
    if (maxRounds < 1 || this.reviewRounds >= maxRounds) return false;
    if (!this.codeBaselineSha) return false; // no baseline to diff against
    if (this.inflight.size) await Promise.allSettled([...this.inflight.values()]);

    const diff = await this.codeBaselineDiff();
    if (diff === null) return false; // can't diff → skip review rather than block the ship
    if (!diff.trim()) {
      this.journal.append("code.review", { clean: true, issues: [], round: this.reviewRounds, note: "no diff against baseline" });
      return false;
    }
    this.reviewRounds++;
    let verdict = "";
    try {
      const res = await this.chatClient(this.cfg, {
        model: this.resolveModel("strong"),
        messages: [{ role: "user", content: codeReviewPrompt(this.meta.mission, this.acceptanceItems, truncateMiddle(diff, 100_000, "chars")) }],
        thinking: false,
        maxTokens: 2048,
        signal: this.ac.signal,
      });
      this.onUsage(this.resolveModel("strong"), res.usage);
      verdict = (res.content || "").trim();
    } catch (e) {
      this.journal.append("log", { level: "warn", msg: `code review failed: ${errMsg(e)}` });
      return false;
    }
    const clean = !verdict || /^REVIEW-CLEAN\b/i.test(verdict);
    const issues = clean
      ? []
      : verdict
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => /^\d+[.)]/.test(l))
          .map((l) => clip(l, 300))
          .slice(0, 6);
    this.journal.append("code.review", { clean, issues: issues.length ? issues : clean ? [] : [clip(verdict, 300)], round: this.reviewRounds });
    if (clean) {
      this.journal.append("log", { level: "info", msg: "code review: no material issues" });
      return false;
    }
    this.journal.append("log", { level: "info", msg: `code review found issues:\n${clip(verdict, 1500)}` });
    this.finishing = false;
    this.lastGateGreen = false; // fixes will dirty the tree → re-gate before re-review/ship
    this.gatePassDone = false; // allow the gate to run again after fixes
    this.gateRounds = 0; // review-driven fixes get a fresh fix-round budget (don't inherit the pre-review gate's exhausted budget)
    this.appendConductorUpdate(
      `ADVERSARIAL CODE REVIEW found issues before synthesis (round ${this.reviewRounds}/${maxRounds}). The tree builds, but the diff has real defects:\n${clip(verdict, 2000)}\n` +
        "Spawn focused fix tasks (verify:true) on the named files to close the REAL issues, then keep the gate green. Skip any you judge immaterial and say why."
    );
    await this.conductorTurn();
    return this.lastConductorAction === "spawn";
  }

  private completenessRounds = 0;
  private visualRounds = 0;
  /**
   * Effective parity-critic round budget. An explicit per-run/cfg value wins;
   * otherwise it scales with ambition — exhaustive builds get multiple passes to
   * drive missing scope to closure, prototypes get none.
   */
  private codeCompletenessRounds(): number {
    const opt = this.meta.options.codeCompletenessRounds;
    if (typeof opt === "number") return Math.max(0, opt);
    const a = this.codeAmbition();
    if (a === "exhaustive") return Math.max(2, this.cfg.codeCompletenessMaxRounds ?? 2);
    if (a === "prototype") return 0;
    return this.cfg.codeCompletenessMaxRounds ?? 1;
  }

  /**
   * Code mode: completeness / PARITY critic. Where codeReviewPass judges the diff
   * for defects, this judges whether the green tree TRULY delivers the full
   * mission surface area — the net for "it compiles and passes its own tests but
   * isn't actually what was asked for" (named capabilities stubbed/missing, a
   * thin skeleton of a '1:1 clone', faked data flow). Real gaps reopen the build
   * with concrete missing-feature tasks. Bounded by codeCompletenessRounds().
   * Returns true when it reopened the loop.
   */
  private async codeCompletenessPass(): Promise<boolean> {
    if (!this.codeMode()) return false;
    if (this.cfg.verification === "off") return false;
    if (this.fatal || this.ac.signal.aborted || this.budgetExceeded()) return false;
    if (this.finishReason.includes("cancel") || this.finishReason.includes("conductor unavailable")) return false;
    if (!this.lastGateGreen) return false; // only judge a green tree
    const maxRounds = this.codeCompletenessRounds();
    if (maxRounds < 1 || this.completenessRounds >= maxRounds) return false;
    if (this.inflight.size) await Promise.allSettled([...this.inflight.values()]);
    this.completenessRounds++;
    const diff = (await this.codeBaselineDiff()) ?? "";
    // Deterministic stub/dead-button signals the build tool already found in the
    // diff (empty/console-only/alert-only handlers, href="#", TODO, "not
    // implemented", placeholders). The green-gate can't see these — a dead button
    // that just logs to the console compiles cleanly. Hand them to the critic
    // to verify and drive a real fix instead of relying on it to notice them.
    const stubs = scanStubs(diff);
    const stubBlock = formatStubFindings(stubs);
    let verdict = "";
    try {
      const res = await this.chatClient(this.cfg, {
        model: this.resolveModel("strong"),
        messages: [
          {
            role: "user",
            content: codeParityPrompt(
              this.meta.mission,
              this.acceptanceItems,
              this.cachedTaskTable(),
              truncateMiddle(this.taskList().map(reportBlock).join("\n\n"), 40_000, "chars"),
              truncateMiddle(diff, 60_000, "chars"),
              stubBlock
            ),
          },
        ],
        thinking: this.codeAmbition() === "exhaustive",
        maxTokens: 2048,
        signal: this.ac.signal,
      });
      this.onUsage(this.resolveModel("strong"), res.usage);
      verdict = (res.content || "").trim();
    } catch (e) {
      this.journal.append("log", { level: "warn", msg: `parity critic failed: ${errMsg(e)}` });
      return false;
    }
    const complete = !verdict || /^(COMPLETE|PARITY-OK)\b/i.test(verdict);
    const gaps = complete
      ? []
      : verdict
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => /^\d+[.)]/.test(l))
          .map((l) => clip(l, 300))
          .slice(0, 8);
    this.journal.append("code.completeness", {
      complete,
      gaps: gaps.length ? gaps : complete ? [] : [clip(verdict, 300)],
      round: this.completenessRounds,
      stubs: stubs.slice(0, 12).map((s) => `${s.kind} ${s.file}:${s.line}`),
    });
    if (complete) {
      this.journal.append("log", { level: "info", msg: "parity critic: mission surface covered" });
      return false;
    }
    this.journal.append("log", { level: "info", msg: `parity critic found missing scope:\n${clip(verdict, 1500)}` });
    this.finishing = false;
    this.lastGateGreen = false; // new features will dirty the tree → re-gate before ship
    this.gatePassDone = false;
    this.gateRounds = 0;
    this.reviewRounds = 0; // freshly-added features deserve their own review budget
    this.appendConductorUpdate(
      `COMPLETENESS / PARITY REVIEW (round ${this.completenessRounds}/${maxRounds}) — the tree builds and passes its tests, but it does NOT yet fully deliver the mission. Missing or under-built:\n${clip(verdict, 2000)}\n` +
        "Spawn focused tasks (verify:true, on disjoint files) to BUILD the missing capabilities for real — do not stub or fake them — then keep the gate green. Skip any you judge genuinely out of scope and say why."
    );
    await this.conductorTurn();
    return this.lastConductorAction === "spawn";
  }

  // ---------------------------------------------------------------- visual / functional parity

  /** Pick a free localhost TCP port for the dev server. */
  private freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        srv.close(() => (port ? resolve(port) : reject(new Error("no free port"))));
      });
    });
  }

  /** Any HTTP response (even 404/500) means the dev server is listening. */
  private async httpReachable(url: string): Promise<boolean> {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2500), redirect: "manual" });
      return res.status > 0;
    } catch {
      return false;
    }
  }

  /**
   * Start the built web app's dev server detached on a free port and wait until
   * it answers. Host-only; bounded; returns null (skip visual) if no serve script
   * is detected or it never comes up. The process is daemonized (nohup + </dev/null)
   * so the blocking sandbox.exec returns immediately while the server keeps running.
   */
  private async startDevServer(): Promise<{ url: string; port: number } | null> {
    const wd = this.sandbox.workdir;
    const exec = this.sandbox.exec.bind(this.sandbox);
    let pkgRaw = "";
    try {
      pkgRaw = (await exec("cat package.json 2>/dev/null", { cwd: wd, timeoutSec: 15, signal: this.ac.signal })).out ?? "";
    } catch {
      return null;
    }
    if (!pkgRaw.trim()) return null;
    let port: number;
    try {
      port = await this.freePort();
    } catch {
      return null;
    }
    const serve = detectServeCommand({ packageJson: pkgRaw, lockfiles: [] }, port);
    if (!serve) return null;
    if (serve.needsBuild && this.repoProfile?.commands.build) {
      await exec(this.repoProfile.commands.build, { cwd: wd, timeoutSec: 300, signal: this.ac.signal }).catch(() => {});
    }
    const logFile = path.join(this.runDirPath, "serve.log");
    const pidFile = path.join(this.runDirPath, "serve.pid");
    this.devServerPort = port;
    await exec(serveDaemonCommand(serve.cmd, logFile, pidFile), { cwd: wd, timeoutSec: 25, signal: this.ac.signal }).catch(() => {});
    try {
      this.devServerPid = Number((fs.readFileSync(pidFile, "utf8") || "").trim()) || undefined;
    } catch {
      /* pid optional — stop falls back to the port */
    }
    const url = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + Math.min(75_000, this.cfg.codeVisualTimeoutMs ?? 120_000);
    while (Date.now() < deadline && !this.ac.signal.aborted) {
      if (await this.httpReachable(url)) {
        this.journal.append("log", { level: "info", msg: `visual: dev server up on ${url}` });
        return { url, port };
      }
      await sleep(800);
    }
    this.journal.append("log", { level: "warn", msg: "visual: dev server did not become reachable in time" });
    await this.stopDevServer();
    return null;
  }

  /** Kill the dev server by recorded pid + whatever holds the port. Best-effort. */
  private async stopDevServer(): Promise<void> {
    const pid = this.devServerPid;
    const port = this.devServerPort;
    if (!pid && !port) return;
    const parts: string[] = [];
    if (pid) parts.push(`kill ${pid} 2>/dev/null`, `pkill -P ${pid} 2>/dev/null`);
    if (port) parts.push(`lsof -ti tcp:${port} 2>/dev/null | xargs kill -9 2>/dev/null`);
    try {
      await this.sandbox.exec(`(${parts.join("; ")}) ; true`, { cwd: this.sandbox.workdir, timeoutSec: 10 });
    } catch {
      /* best-effort */
    }
    this.devServerPid = undefined;
    this.devServerPort = undefined;
  }

  /**
   * Establish the DESIGN TARGET for a UI build (after the plan): the researched
   * ProductSpec when present, else a model-knowledge design spec. Resolves an
   * operator --design-ref (image path or URL). Written to STYLE.md and injected
   * into the conductor doctrine so workers build to a concrete target. No-op for
   * non-UI builds / when visual is off.
   */
  private async planDesignSpec(): Promise<void> {
    if (!this.codeMode() || !this.codeVisualEnabled()) return;
    if (this.codeAmbition() === "prototype" || this.designText) return;
    const ref = (this.meta.options.designRef ?? "").trim();
    if (ref) {
      if (/^https?:\/\//i.test(ref)) this.designRefUrl = ref;
      else
        try {
          if (fs.existsSync(ref) && fs.statSync(ref).isFile()) this.designRefImage = path.resolve(ref);
        } catch {
          /* ignore a bad path */
        }
    }
    const uiByStack = Boolean(this.productSpec?.recommendedStack?.frontend);
    const uiByProfile = this.repoProfile ? isWebApp(this.repoProfile) : false;
    if (!uiByStack && !uiByProfile && !this.designRefImage && !this.designRefUrl) return;
    let source: "spec" | "knowledge" | "image" = "spec";
    if (this.productSpec) {
      this.designText = designSpecBlock(this.productSpec);
    } else {
      try {
        const res = await this.chatClient(this.cfg, {
          model: this.resolveModel("strong"),
          messages: [{ role: "user", content: designKnowledgePrompt(this.meta.mission) }],
          thinking: false,
          maxTokens: 1500,
          signal: this.ac.signal,
        });
        this.onUsage(this.resolveModel("strong"), res.usage);
        const md = (res.content || "").trim();
        if (md) {
          this.designText = `\nDESIGN TARGET (build the UI to match this):\n${md}`;
          source = "knowledge";
        }
      } catch {
        /* no design target — the visual pass still runs structural + smoke checks */
      }
      if (!this.designText) return;
    }
    if (this.designRefImage) source = "image";
    try {
      fs.writeFileSync(path.join(this.runDirPath, "artifacts", "STYLE.md"), this.designText.trim() + "\n", "utf8");
    } catch {
      /* best-effort */
    }
    this.journal.append("code.design.spec", {
      source,
      screens: this.productSpec?.screens.length ?? 0,
      hasReference: Boolean(this.designRefImage || this.designRefUrl),
      tokensPath: "artifacts/STYLE.md",
    });
  }

  /** Drive the primary on-screen controls; return the dead (no-effect) and broken (threw) ones. */
  private async smokeControls(browser: HeadlessBrowser, baseUrl: string): Promise<DeadControl[]> {
    const enumJs = `(() => {
      const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width>4 && r.height>4 && r.top<innerHeight && r.left<innerWidth && r.bottom>0 && r.right>0 && s.visibility!=='hidden' && s.display!=='none' && s.pointerEvents!=='none'; };
      const out = []; const seen = new Set();
      const els = document.querySelectorAll('button,a[href],[role=button],[role=tab],input[type=submit],input[type=button],summary,[onclick]');
      for (const el of els) {
        if (!vis(el)) continue;
        const r = el.getBoundingClientRect();
        let label = String(el.getAttribute('aria-label') || el.textContent || el.value || el.getAttribute('title') || el.tagName).replace(/[\\s]+/g,' ').trim().slice(0,40) || el.tagName;
        const key = label + '@' + Math.round(r.left) + ',' + Math.round(r.top);
        if (seen.has(key)) continue; seen.add(key);
        const tag = el.tagName.toLowerCase();
        const href = tag === 'a' ? String(el.getAttribute('href')||'') : '';
        const dead = tag === 'a' && (href==='' || href==='#' || href.indexOf('javascript:')===0);
        // Controls whose effect a single-page CDP session can't observe (a new tab,
        // window.open, or an external-origin link) are EXCLUDED from the smoke test
        // so they're never false-flagged as dead.
        const target = String(el.getAttribute('target')||'');
        const oc = String(el.getAttribute('onclick')||'');
        let external = false;
        try { external = tag==='a' && /^https?:\\/\\//.test(href) && new URL(href).origin !== location.origin; } catch(e) {}
        const skip = target==='_blank' || oc.indexOf('window.open')>=0 || external;
        out.push({ label, x: r.left + r.width/2, y: r.top + r.height/2, href, dead, skip });
        if (out.length >= 12) break;
      }
      return out;
    })()`;
    // A control "had an effect" if it produced a VISIBLE content delta — a nav, a
    // change in visible text, a change in element count, or an overlay/dialog
    // opening. This is far more specific than "any DOM mutation": an idle SPA
    // (hydration, animations, timers, polling) churns the DOM constantly, so a
    // blanket MutationObserver would score every dead button as "working" (false
    // negative). The snapshot delta ignores that background noise.
    const snapJs =
      "(()=>({href:location.href,textLen:(document.body.innerText||'').length,elems:document.querySelectorAll('*').length,dialogs:document.querySelectorAll('[role=dialog],[aria-modal=true],dialog[open],.modal,.drawer,.popover,.menu').length}))()";
    type Snap = { href: string; textLen: number; elems: number; dialogs: number };
    const dead: DeadControl[] = [];
    try {
      const controls = (await browser.evaluate(enumJs)) as { label: string; x: number; y: number; href: string; dead: boolean; skip: boolean }[];
      const list = Array.isArray(controls) ? controls.filter((c) => !c.skip).slice(0, 8) : [];
      for (const c of list) {
        if (this.ac.signal.aborted) break;
        if (c.dead) {
          dead.push({ label: c.label, reason: "no-effect", detail: "dead link (href is # / empty)" });
          continue;
        }
        // Only a real uncaught EXCEPTION counts as "broke on click" — console.error
        // noise from a dev server (framework warnings, failed polling) is ignored.
        const errsBefore = browser.uncaughtExceptions().length;
        const before = (await browser.evaluate(snapJs).catch(() => null)) as Snap | null;
        await browser.click(c.x, c.y);
        await sleep(650); // settle async fetch/render before judging "no effect"
        const after = (await browser.evaluate(snapJs).catch(() => null)) as Snap | null;
        const newErrs = browser.uncaughtExceptions().slice(errsBefore);
        const effect =
          !before ||
          !after ||
          before.href !== after.href ||
          Math.abs(after.textLen - before.textLen) > 8 || // ignore a stray timestamp tick
          after.elems !== before.elems ||
          after.dialogs !== before.dialogs;
        if (newErrs.length) dead.push({ label: c.label, reason: "threw", detail: clip(newErrs[0], 120) });
        else if (!effect) dead.push({ label: c.label, reason: "no-effect" });
        if (before && after && before.href !== after.href) {
          // Navigated away → return to base so the next control is on the same page.
          try {
            await browser.navigate(baseUrl, 15_000);
          } catch {
            break;
          }
        }
      }
    } catch (e) {
      this.journal.append("log", { level: "warn", msg: `visual: smoke-controls failed: ${errMsg(e)}` });
    }
    return dead;
  }

  /** A compact structural snapshot of the rendered page (no-vision compare baseline). */
  private async structuralSnapshot(browser: HeadlessBrowser): Promise<string> {
    const js = `(() => {
      const cs = getComputedStyle(document.body);
      const pal = new Set(); const fonts = new Set(); let n=0;
      for (const el of document.querySelectorAll('*')) { if(n++>1500)break; const s=getComputedStyle(el); pal.add(s.color); pal.add(s.backgroundColor); fonts.add(s.fontFamily); }
      const count = (sel) => document.querySelectorAll(sel).length;
      const headings = [...document.querySelectorAll('h1,h2,h3')].slice(0,12).map(h=>String(h.textContent).replace(/[\\s]+/g,' ').trim().slice(0,60)).filter(Boolean);
      const landmarks = ['header','nav','main','aside','footer','form','table','ul','dialog'].map(t=>t+':'+count(t)).filter(s=>s.slice(-2)!==':0');
      const text = String(document.body.innerText||'').replace(/[\\s]+/g,' ').trim().slice(0,800);
      return JSON.stringify({ title: document.title, bg: cs.backgroundColor, color: cs.color, fontFamilies: [...fonts].slice(0,5), palette: [...pal].slice(0,12), buttons: count('button'), inputs: count('input,textarea,select'), links: count('a[href]'), media: count('img,svg'), landmarks, headings, textSample: text });
    })()`;
    const snap = await browser.evaluate(js);
    return typeof snap === "string" ? snap : JSON.stringify(snap);
  }

  /**
   * Visual + functional parity pass (web/UI builds): render the green tree in a
   * headless browser, compare it to the design target (a vision model when one is
   * configured, else a structural DOM/style snapshot), and DRIVE the primary
   * controls to catch dead/broken ones the static stub scan misses. Findings
   * reopen the build loop with concrete fix tasks — same shape as the parity
   * critic. Every guard failure skips honestly (never blocks the ship). Returns
   * true when it reopened the loop.
   */
  private async codeVisualPass(): Promise<boolean> {
    if (!this.codeMode() || !this.codeVisualEnabled()) return false;
    if (this.cfg.verification === "off") return false;
    if (this.fatal || this.ac.signal.aborted || this.budgetExceeded()) return false;
    if (this.finishReason.includes("cancel") || this.finishReason.includes("conductor unavailable")) return false;
    if (!this.lastGateGreen) return false; // only ever render a green tree
    const maxRounds = this.codeVisualRounds();
    if (maxRounds < 1 || this.visualRounds >= maxRounds) return false;
    if (this.sandbox.kind !== "host" || !this.sandbox.localFs) {
      this.journal.append("code.visual", { skipped: "remote-sandbox" });
      return false;
    }
    if (!browserAvailable()) {
      this.journal.append("code.visual", { skipped: "no-browser" });
      return false;
    }
    if (this.inflight.size) await Promise.allSettled([...this.inflight.values()]);
    this.visualRounds++;
    let browser: HeadlessBrowser | null = null;
    try {
      const server = await this.startDevServer();
      if (!server) {
        this.journal.append("code.visual", { skipped: "non-ui-or-no-server", round: this.visualRounds });
        return false;
      }
      browser = new HeadlessBrowser();
      await browser.start({ timeoutMs: 25_000 });
      await browser.navigate(server.url, 45_000);
      // Multi-viewport screenshots: a responsive app may look correct at 1280px
      // but be broken at 375px. Capture at mobile (375), tablet (768), and
      // desktop (1280) so the vision model can assess all three in one call.
      const viewports = [
        { w: 375, h: 812, label: "mobile" },
        { w: 768, h: 1024, label: "tablet" },
        { w: 1280, h: 800, label: "desktop" },
      ];
      const shotDir = path.join(this.runDirPath, "artifacts", `visual-round-${this.visualRounds}`);
      ensureDir(shotDir);
      const builtShots: string[] = [];
      const screenshots: string[] = [];
      for (const vp of viewports) {
        try {
          await browser.setViewport(vp.w, vp.h);
          await sleep(300); // let layout settle after resize
          const shot = await browser.screenshotDataUrl();
          builtShots.push(shot);
          const fname = `built-${vp.label}.png`;
          try {
            fs.writeFileSync(path.join(shotDir, fname), Buffer.from(shot.split(",")[1] ?? "", "base64"));
            screenshots.push(`artifacts/visual-round-${this.visualRounds}/${fname}`);
          } catch {
            /* artifact best-effort */
          }
        } catch {
          /* viewport set may fail on some browsers — skip this size */
        }
      }
      await browser.resetViewport();
      // Fallback: if all viewport screenshots failed, try a single default shot.
      if (!builtShots.length) {
        const shot = await browser.screenshotDataUrl();
        builtShots.push(shot);
        try {
          fs.writeFileSync(path.join(shotDir, "built-default.png"), Buffer.from(shot.split(",")[1] ?? "", "base64"));
          screenshots.push(`artifacts/visual-round-${this.visualRounds}/built-default.png`);
        } catch { /* best-effort */ }
      }

      // Functional smoke: which primary controls do nothing / throw?
      const deadControls = await this.smokeControls(browser, server.url);

      // Reference image: an explicit local image, or a screenshot of the ref URL.
      const refImages: string[] = [];
      if (this.designRefImage) {
        try {
          refImages.push(`data:image/png;base64,${fs.readFileSync(this.designRefImage).toString("base64")}`);
        } catch {
          /* ignore unreadable ref */
        }
      } else if (this.designRefUrl) {
        try {
          await browser.navigate(this.designRefUrl, 20_000);
          refImages.push(await browser.screenshotDataUrl());
          await browser.navigate(server.url, 20_000);
        } catch {
          /* reference unreachable → spec-only compare */
        }
      }

      const designText = this.designText ?? `Mission: ${this.meta.mission}. Build a faithful, polished UI with populated sample data and every control wired to do real work.`;
      // Smoke-click findings are ADVISORY — both "threw" and "no-effect" are
      // heuristics (dev-server console noise, async effects, clipboard/download),
      // so they are fed to the critic as a runtime SIGNAL and never reopen the
      // build on their own, mirroring how scanStubs findings are critic-verified.
      const suspectLabels = deadControls.map((d) => `${d.reason === "threw" ? "threw on click" : "did nothing on click"}: ${d.label}${d.detail ? ` (${d.detail})` : ""}`);
      const deadLabels = deadControls.map((d) => `${d.reason === "threw" ? "broken" : "possibly-dead"} control: ${d.label}${d.detail ? ` (${d.detail})` : ""}`);
      const vision = resolveVisionModel(this.cfg);
      let verdict = "";

      if (vision) {
        try {
          const res = await chat(vision.cfg, {
            model: vision.model,
            messages: [
              {
                role: "user",
                content: visualParityPrompt({ mission: this.meta.mission, designText, deadControls: suspectLabels, hasReference: refImages.length > 0 }),
                imageParts: [...refImages, ...builtShots],
              },
            ],
            thinking: false,
            maxTokens: 1500,
            signal: this.ac.signal,
          });
          this.onUsage(vision.model, res.usage);
          verdict = (res.content || "").trim();
        } catch (e) {
          this.journal.append("log", { level: "warn", msg: `visual critic (vision) failed: ${errMsg(e)}` });
        }
      }
      if (!verdict) {
        const snap = await this.structuralSnapshot(browser).catch(() => "");
        try {
          const res = await this.chatClient(this.cfg, {
            model: this.resolveModel("strong"),
            messages: [{ role: "user", content: visualParityPrompt({ mission: this.meta.mission, designText, deadControls: suspectLabels, hasReference: false, structural: snap || "(snapshot unavailable)" }) }],
            thinking: false,
            maxTokens: 1200,
            signal: this.ac.signal,
          });
          this.onUsage(this.resolveModel("strong"), res.usage);
          verdict = (res.content || "").trim();
        } catch (e) {
          this.journal.append("log", { level: "warn", msg: `visual critic (structural) failed: ${errMsg(e)}` });
        }
      }

      const visualOk = !verdict || /^VISUAL-OK\b/i.test(verdict);
      let findings = visualOk
        ? []
        : verdict
            .split("\n")
            .map((l) => l.trim())
            .filter((l) => /^\d+[.)]/.test(l))
            .map((l) => clip(l, 300))
            .slice(0, 6);
      if (!visualOk && !findings.length && verdict) findings = [clip(verdict, 300)];
      // The critic's verdict is authoritative; smoke findings only matter if the
      // critic (which is shown them above) folds them in. This avoids reopening a
      // build — and churning correct code — on a heuristic false positive.
      const clean = visualOk;
      this.journal.append("code.visual", { clean, findings, deadControls: deadLabels, round: this.visualRounds, screenshots });
      if (clean) {
        this.journal.append("log", { level: "info", msg: `visual parity: built UI matches the design target${deadControls.length ? ` (${deadControls.length} control(s) flagged for the critic, not confirmed)` : "; controls are wired"}` });
        return false;
      }
      const allFindings = findings;
      this.journal.append("log", { level: "info", msg: `visual parity found issues:\n${allFindings.join("\n")}` });
      this.finishing = false;
      this.lastGateGreen = false;
      this.gatePassDone = false;
      this.gateRounds = 0;
      this.reviewRounds = 0;
      this.appendConductorUpdate(
        `VISUAL / FUNCTIONAL PARITY (round ${this.visualRounds}/${maxRounds}) — the app builds and passes its tests, but the RENDERED UI diverges from the design target and/or has dead controls:\n${allFindings.map((f, i) => `${i + 1}. ${f}`).join("\n")}\n` +
          "Spawn focused tasks (verify:true, on disjoint files) to FIX these for real — match layout/spacing/typography to the target, populate realistic default data (no empty shells), and WIRE every dead control to do real work. Keep the gate green."
      );
      await this.conductorTurn();
      return this.lastConductorAction === "spawn";
    } catch (e) {
      this.journal.append("code.visual", { skipped: `error: ${errMsg(e)}`, round: this.visualRounds });
      return false;
    } finally {
      if (browser) await browser.destroy();
      await this.stopDevServer();
    }
  }

  // ---------------------------------------------------------------- chat narration

  /**
   * Emit one conversational narration bubble for the code-chat UI. Strictly
   * derived from data already in hand (scope, plan, phase, gate) — NO extra model
   * call. Root code runs only.
   */
  private narrate(kind: "plan" | "progress" | "result", text: string, phase?: string): void {
    if (!this.codeMode() || this.mode !== "root") return;
    const t = text.trim();
    if (!t) return;
    this.journal.append("code.narrate", { kind, text: clip(t, 600), phase });
  }

  /** The "here's my plan & scope" opening bubble, assembled from the grounded scope + plan. */
  private narratePlan(): void {
    const p = this.repoProfile;
    const stack = this.productSpec ? stackLine(this.productSpec.recommendedStack) : p?.framework ?? p?.primaryLanguage ?? "";
    const crit = this.acceptanceItems.length;
    const mods = this.buildPlan?.modules.length ?? 0;
    const waves = this.buildPlan?.waves?.length ?? 0;
    const bits: string[] = [];
    if (this.productSpec) bits.push(`Researched ${this.productSpec.productName} — ${this.productSpec.features.length} features, ${this.productSpec.screens.length} screens${this.productSpec.grounded ? "" : " (inferred)"}.`);
    if (crit) bits.push(`Scope: ${crit} acceptance ${crit === 1 ? "criterion" : "criteria"}.`);
    if (mods) bits.push(`Plan: ${mods} module${mods === 1 ? "" : "s"}${waves ? ` across ${waves} conflict-free wave${waves === 1 ? "" : "s"}` : ""}.`);
    if (stack) bits.push(`Stack: ${stack}.`);
    if (p?.greenfield) bits.push("Greenfield — scaffolding first.");
    if (bits.length) this.narrate("plan", "Here's the plan. " + bits.join(" "));
  }

  /** Record this turn's final commit lineage (base..head) so the UI can diff/revert it. */
  private async emitCodeCommit(): Promise<void> {
    if (!this.codeMode() || this.mode !== "root" || !this.codeCommit) return;
    try {
      const r = await this.sandbox.exec("git rev-parse HEAD 2>/dev/null", { cwd: this.sandbox.workdir, timeoutSec: 15, signal: this.ac.signal });
      const sha = (r.out ?? "").trim().split("\n")[0];
      if (sha) this.journal.append("code.commit", { sha, base: this.codeBaselineSha ?? null });
    } catch {
      /* best-effort — diff/revert just won't be offered for this turn */
    }
  }

  /** The closing "here's what I built" bubble, from the synthesizer summary + gate evidence. */
  private narrateResult(summary: string): void {
    const gateLine = this.lastGateSummary
      ? clip(this.lastGateSummary.split("\n").find((l) => /pass|green|fail|red|test/i.test(l)) ?? this.lastGateSummary, 120)
      : "";
    this.narrate("result", clip(summary, 450) + (gateLine ? ` — ${gateLine}` : ""));
  }

  /** Code mode: the last green-gate's summary, fed to the synthesizer as test evidence. */
  private lastGateSummary = "";

  /**
   * Code-mode green-gate: at run quiescence (the only true barrier — currentWave
   * is a spawn counter, not a barrier), run the detected build → typecheck → test
   * once. On RED, return the failures to the conductor for a bounded number of fix
   * rounds. Returns true when it reopened the loop (the caller runs mainLoop again).
   */
  private async greenGate(): Promise<boolean> {
    if (!this.codeMode() || !this.codeGateEnabled() || this.gatePassDone) return false;
    if (this.fatal || this.ac.signal.aborted || this.budgetExceeded()) return false;
    if (this.finishReason.includes("cancel") || this.finishReason.includes("conductor unavailable")) return false;
    if (this.conductorBreaker.shouldDegrade) return false;
    if (!this.taskList().some((t) => t.status === "done")) return false;

    // The gate runs the real build/test against the LIVE tree — quiesce first so
    // it never reads (or commits) a tree a concurrent worker is mid-write on.
    if (this.inflight.size) await Promise.allSettled([...this.inflight.values()]);

    // Refresh commands if none are known yet (a greenfield run that has since
    // scaffolded a project) so the gate has something real to run.
    if (this.repoProfile && !Object.values(this.repoProfile.commands).some(Boolean)) {
      try {
        const fresh = await reconRepo(this.sandbox.exec.bind(this.sandbox), this.sandbox.workdir, this.ac.signal);
        if (Object.values(fresh.commands).some(Boolean)) this.repoProfile = fresh;
      } catch {
        /* keep the existing profile */
      }
      // A scaffolded greenfield tree now has source to map.
      if (this.codeRepoMapEnabled() && !this.repoMap) await this.refreshRepoMap();
    }

    const gateStart = Date.now();
    const result = await this.runGateChecks();
    const gateMs = Date.now() - gateStart;
    this.journal.append("code.gate", { green: result.green, skipped: result.skipped ?? false, summary: clip(result.summary, 2000), durationMs: gateMs, checks: result.ran });

    // No build/test command detected: the tree was NOT verified. Never claim
    // green or make a "green-gate passed" commit — tell the synth honestly.
    if (result.skipped) {
      this.gatePassDone = true;
      this.lastGateSummary = "UNVERIFIED — no build/typecheck/test command was detected; the tree was not gate-checked.";
      return false;
    }
    this.lastGateSummary = result.summary;
    if (result.green) {
      this.gatePassDone = true;
      this.lastGateGreen = true;
      await this.commitGreen("green-gate passed");
      return false;
    }
    const gateBase = this.cfg.codeGateMaxRounds ?? 2;
    const maxRounds = this.codeAmbition() === "exhaustive" ? Math.max(3, gateBase) : gateBase;
    if (this.gateRounds >= maxRounds) {
      this.gatePassDone = true; // out of rounds — ship with an honest red note in the report
      this.journal.append("log", { level: "warn", msg: "green-gate still red after max fix rounds — shipping with known failures" });
      return false;
    }
    this.gateRounds++;
    this.finishing = false;
    // Engine-driven repair: instead of round-tripping a cheap conductor to
    // translate a failure log into a task, the engine spawns a targeted fix task
    // itself — scoped (by bisection) to the files changed since the last green
    // commit, and escalated to the strong tier once a round has already failed.
    if (await this.spawnGateFix(result, maxRounds)) return true;
    // Fallback (task cap hit) — ask the conductor the old way.
    this.appendConductorUpdate(
      `GREEN-GATE RED before synthesis (fix round ${this.gateRounds}/${maxRounds}). The integrated tree does not build/test clean:\n${clip(result.summary, 2000)}\n` +
        "Spawn a focused fix task (verify:true) on the failing files. Do not re-run a failed approach verbatim. This is the final gate before the deliverable ships."
    );
    await this.conductorTurn();
    return this.lastConductorAction === "spawn";
  }

  /**
   * Engine-spawn a targeted green-gate fix task. Bisects the suspect files via
   * the last green commit (commit-on-green SHA trail) and escalates to the strong
   * model tier once a fix round has already failed — spend the expensive model
   * exactly where the cheap one couldn't. Returns false if the task cap is hit
   * (caller falls back to the conductor).
   */
  private async spawnGateFix(result: CodeGateResult, maxRounds: number): Promise<boolean> {
    const strong = this.gateRounds >= 2;
    let suspects: string[] = [];
    if (this.resumeResetSha) {
      suspects = await gitDiffSince(this.sandbox.exec.bind(this.sandbox), this.sandbox.workdir, this.resumeResetSha, this.ac.signal);
    }
    const failingChecks = result.ran.filter((r) => !r.pass).map((r) => r.check).join(", ") || "build/test";
    const objective =
      `The integrated tree FAILS the green-gate (fix round ${this.gateRounds}/${maxRounds}). Make the SMALLEST change that gets every check green — run \`run_check\` until it passes. Do NOT rewrite working code, weaken tests, or re-run an approach that already failed.\n\n` +
      `FAILING (${failingChecks}):\n${clip(result.summary, 1500)}` +
      (suspects.length ? `\n\nMOST LIKELY FILES (changed since the last green commit — start here):\n${suspects.slice(0, 30).map((f) => `- ${f}`).join("\n")}` : "");
    const spec: TaskSpec = {
      title: `Fix green-gate failures (${failingChecks})`,
      objective,
      role: "coder",
      verify: true,
      // round 1 = default tier; round ≥2 = strong (escalate where cheap failed).
      ...(strong ? { model: "strong" as const } : {}),
    };
    const res = this.handleSpawn({ tasks: [spec] });
    this.journal.append("log", {
      level: "info",
      msg: `green-gate fix round ${this.gateRounds}: engine spawned a${strong ? " STRONG-tier" : ""} fix task — ${res}`,
    });
    return /^Created/.test(res);
  }

  /** Run the detected build → typecheck → test, fail-fast, into a structured result (against `cwd`, defaulting to the live tree). */
  private async runGateChecks(cwd: string = this.sandbox.workdir, opts: { clean?: boolean } = {}): Promise<CodeGateResult> {
    const cmds: CodeCommands = this.repoProfile?.commands ?? {};
    // Authoritative cold build: wipe regenerable framework/incremental caches first
    // so an error a warm cache masked surfaces, and the delivered tree isn't left
    // carrying a poisoned cache. Best-effort — a clean failure must never block the gate.
    if (opts.clean && this.repoProfile) {
      const cleanCmd = codeCacheCleanCommand(this.repoProfile);
      if (cleanCmd) {
        try {
          await this.sandbox.exec(cleanCmd, { cwd, timeoutSec: 120, signal: this.ac.signal });
        } catch {
          /* best-effort cache clear */
        }
      }
    }
    const ran: CodeGateResult["ran"] = [];
    const parts: string[] = [];
    let green = true;
    let testParsed: ReturnType<typeof parseCheckOutput> | undefined;
    // Build runs first (typecheck and test depend on its output). Fail-fast
    // on a broken build — no point running the others.
    if (cmds.build) {
      try {
        const r = await this.sandbox.exec(cmds.build, { cwd, timeoutSec: 600, signal: this.ac.signal });
        if (r.timedOut) { parts.push("build: TIMED OUT"); ran.push({check:"build",pass:false,failed:1,total:1}); return {green:false,ran,summary:parts.join("\n"),skipped:false}; }
        const p = parseCheckOutput("build", r.out, r.code);
        ran.push({check:"build",pass:p.pass,failed:p.failed,total:p.total});
        parts.push(formatCheckResult("build",cmds.build,p,"—"));
        if (!p.pass) return {green:false,ran,summary:parts.join("\n"),skipped:false};
      } catch (e) {
        parts.push("build: ERROR — " + errMsg(e));
        ran.push({check:"build",pass:false,failed:1,total:1});
        return {green:false,ran,summary:parts.join("\n"),skipped:false};
      }
    }
    // Typecheck and test are independent given a built tree — run them in
    // parallel to cut gate wall-clock time (30s typecheck + 120s test -> 120s
    // parallel instead of 150s serial).
    const checks: (keyof CodeCommands)[] = ["typecheck", "test"];
    const parallel = checks.filter((ch) => cmds[ch]).map(async (ch) => {
      try {
        const r = await this.sandbox.exec(cmds[ch]!, { cwd, timeoutSec: 600, signal: this.ac.signal });
        return { ch, out: r.out, code: r.code, timedOut: r.timedOut };
      } catch (e) {
        return { ch, out: "", code: -1, timedOut: false, error: errMsg(e) };
      }
    });
    const results = await Promise.all(parallel);
    for (const res of results.sort((a, b) => checks.indexOf(a.ch) - checks.indexOf(b.ch))) {
      const cmd = cmds[res.ch]!;
      if ("error" in res && res.error) { parts.push(res.ch + ": ERROR — " + res.error); ran.push({check:res.ch,pass:false,failed:1,total:1}); green = false; continue; }
      if (res.timedOut) { parts.push(res.ch + ": TIMED OUT"); ran.push({check:res.ch,pass:false,failed:1,total:1}); green = false; continue; }
      const p = parseCheckOutput(res.ch, res.out, res.code);
      if (res.ch === "test") testParsed = p;
      ran.push({check:res.ch,pass:p.pass,failed:p.failed,total:p.total});
      parts.push(formatCheckResult(res.ch,cmd,p,"—"));
      if (!p.pass) green = false;
    }
    // TDD guard: under TDD with acceptance criteria, "it compiles" is NOT green.
    // A build that passes while no tests genuinely ran leaves every criterion
    // unverified — turn that into a RED so the swarm authors real spec tests.
    // Keyed off the explicit no-tests signal (not raw total===0), so a passing
    // test command that simply doesn't print a count (Go, custom runners) is NOT
    // falsely red. Bounded by gate rounds; if it still can't, greenGate ships honestly.
    if (this.codeTddEnabled() && this.acceptanceItems.length && green) {
      const testRan = ran.find((r) => r.check === "test");
      const noTestsRan = !testRan || (testParsed !== undefined && testParsed.total === 0 && testParsed.firstFailures.some((f) => /no tests ran/.test(f)));
      if (noTestsRan) {
        parts.push(
          `TDD GUARD: build/typecheck are green but NO tests executed${cmds.test ? " (the test command collected 0 tests)" : " (no test command established)"} — the ${this.acceptanceItems.length} acceptance criteria are UNVERIFIED. Author FAILING spec tests that exercise each criterion (TDD), then make them pass. This is not green.`
        );
        return { green: false, summary: parts.join("\n"), ran };
      }
    }
    if (!ran.length) return { green: false, skipped: true, summary: "no build/typecheck/test command detected — green-gate skipped (tree NOT verified)", ran };
    return { green, summary: parts.join("\n"), ran };
  }

  /**
   * The authoritative COLD build that seals the run. The per-round green-gate
   * builds incrementally for speed — fast, but a warm cache can both hide a real
   * error AND get left on disk in a poisoned state, so the OPERATOR's very first
   * `npm run build` fails on code that is actually correct (the exact "the gate
   * said green but it doesn't build" complaint). Once the incremental loops have
   * converged, this clears the regenerable caches and re-runs build→typecheck→test
   * from cold: a masked error is caught (and gets a small bounded fix budget), and
   * the delivered tree carries a clean, reproducible cache. The green it produces
   * is what the synthesizer quotes as test evidence; on RED past the budget the
   * run still ships, honestly, with the cold failure recorded.
   */
  private async finalCleanGate(): Promise<void> {
    if (!this.codeMode() || !this.codeGateEnabled() || !this.codeCleanGateEnabled()) return;
    if (this.fatal || this.ac.signal.aborted || this.budgetExceeded()) return;
    if (this.finishReason.includes("cancel") || this.finishReason.includes("conductor unavailable")) return;
    if (!this.taskList().some((t) => t.status === "done")) return;
    const cmds: CodeCommands = this.repoProfile?.commands ?? {};
    if (!cmds.build && !cmds.typecheck && !cmds.test) return; // nothing to verify cold — leave the incremental verdict

    const base = this.cfg.codeGateMaxRounds ?? 2;
    const maxRounds = this.codeAmbition() === "exhaustive" ? Math.max(2, base) : Math.max(1, base);
    for (let round = 0; ; round++) {
      if (this.fatal || this.ac.signal.aborted || this.budgetExceeded()) return;
      // The clean build runs against the LIVE tree — quiesce any in-flight worker first.
      if (this.inflight.size) await Promise.allSettled([...this.inflight.values()]);
      const result = await this.runGateChecks(this.sandbox.workdir, { clean: true });
      this.journal.append("code.gate", { green: result.green, clean: true, skipped: result.skipped ?? false, summary: clip(result.summary, 2000) });
      if (result.skipped) return; // commands vanished mid-run — nothing ran
      this.lastGateSummary = result.summary;
      if (result.green) {
        this.lastGateGreen = true;
        await this.commitGreen("clean-build verified");
        this.narrate("progress", "Build sealed — clean (cold-cache) build is green.");
        return;
      }
      // Cold build is RED: an error the warm incremental cache hid, or a regression
      // a late fix introduced. Spend a small bounded budget driving it green.
      this.lastGateGreen = false;
      if (round >= maxRounds) {
        this.journal.append("log", { level: "warn", msg: "clean build still red after fix rounds — shipping with known failures" });
        return;
      }
      this.gateRounds = round + 1; // drives spawnGateFix's messaging + strong-tier escalation
      this.finishing = false;
      if (!(await this.spawnGateFix(result, maxRounds))) {
        // Task cap hit — fall back to one targeted conductor ask.
        this.appendConductorUpdate(
          `CLEAN-BUILD RED before shipping (fix round ${round + 1}/${maxRounds}). A from-scratch build with caches cleared does NOT pass:\n${clip(result.summary, 2000)}\n` +
            "Spawn ONE focused fix task (verify:true) on the failing files. This is the final cold gate before the deliverable ships."
        );
        await this.conductorTurn();
        if (this.lastConductorAction !== "spawn") return; // conductor declined — ship honest red
      }
      await this.mainLoop();
    }
  }

  // ---------------------------------------------------------------- conductor

  private nextId(): number {
    return this.taskCounter + 1;
  }

  private async conductorTurn(): Promise<void> {
    if (this.finishing) return;
    const turnStart = Date.now();
    // Re-bound the history every turn — the nudge loop and tool-result pushes
    // below grow it outside appendConductorUpdate's trim.
    const tools = [SPAWN_TASKS_TOOL, SET_PHASE_TOOL, UPDATE_PLAN_TOOL, CONDUCTOR_READ_REPORT_TOOL, WAIT_TOOL, FINISH_TOOL];
    this.trimConductorHistory(tools);
    for (let attempt = 0; attempt < 3; attempt++) {
      let res: ChatResult;
      try {
        res = await this.chatClient(this.cfg, {
          model: this.meta.options.conductorModel,
          messages: this.conductorMessages,
          tools,
          // "auto" rather than "required" for cross-provider safety; the prompt
          // mandates a tool call and the no-tool nudge loop below enforces it.
          toolChoice: "auto",
          // The conductor is the swarm's brain: it must never queue behind a
          // hundred worker streams.
          priority: "high",
          thinking: this.meta.options.thinking,
          reasoningEffort: this.meta.options.reasoningEffort,
          // Generous: with thinking enabled, reasoning + a large spawn_tasks
          // batch can overflow a small cap and truncate the tool-call JSON.
          maxTokens: 16384,
          signal: this.ac.signal,
          onDelta: () => {},
        });
      } catch (e) {
        if (this.ac.signal.aborted) return;
        const msg = errMsg(e);
        this.journal.append("log", { level: "error", msg: `conductor call failed: ${msg}` });
        if (isFatalAuthError(e)) {
          // No point continuing — every call will fail the same way.
          this.fatal = `Provider authentication failed — ${msg}. Set a valid key in Settings.`;
          this.finishing = true;
          this.finishReason = this.fatal;
          return;
        }
        // Circuit breaker: a transient failure degrades to "wait" so the loop
        // keeps draining tasks, but repeated consecutive failures must end the
        // run with a clear reason rather than spin forever.
        this.conductorBreaker.recordFailure();
        if (this.conductorBreaker.shouldTrip) {
          this.finishing = true;
          const cf = this.conductorBreaker.consecutiveFailures;
          const rate = Math.round(this.conductorBreaker.failureRate * 100);
          this.finishReason = `conductor unavailable: ${cf} consecutive failures (${rate}% failure rate over ${this.conductorBreaker.attempts} attempts, last: ${msg})`;
          return;
        }
        if (this.conductorBreaker.shouldDegrade) {
          this.journal.append("log", {
            level: "warn",
            msg: `conductor degraded: ${this.conductorBreaker.consecutiveFailures} recent failures`,
          });
        }
        const scale = Number(process.env.SWARM_BACKOFF_SCALE || "1") || 1;
        const cf = this.conductorBreaker.consecutiveFailures;
        const backoff = [2_000, 5_000, 15_000, 30_000][Math.min(cf - 1, 3)] * scale;
        await new Promise((r) => setTimeout(r, backoff));
        this.lastConductorAction = "error";
        return;
      }
      this.conductorBreaker.recordSuccess();
      this.onUsage(this.meta.options.conductorModel, res.usage);

      if (res.content.trim()) this.journal.append("conductor.say", { text: clip(res.content, 4000) });
      // Journal the full reasoning_content so the conductor's strategic thinking
      // is auditable even after trimConductorHistory zeros it out. Optional:
      // behind a config flag to limit journal size on very long runs.
      if (res.reasoning?.trim()) this.journal.append("conductor.reasoning", { text: clip(res.reasoning, 8000) });

      if (res.toolCalls.length === 0) {
        this.conductorMessages.push({ role: "assistant", content: res.content, reasoning_content: res.reasoning });
        this.conductorMessages.push({
          role: "user",
          content: "Respond only by calling spawn_tasks, wait, or finish.",
        });
        continue;
      }

      this.conductorMessages.push({
        role: "assistant",
        content: res.content || null,
        reasoning_content: res.reasoning,
        tool_calls: res.toolCalls,
      });

      let acted: typeof this.lastConductorAction = "none";
      for (const call of res.toolCalls) {
        const args = safeArgs(call.function.arguments);
        let toolResult = "ok";
        if (args === undefined) {
          this.journal.append("log", {
            level: "warn",
            msg: `conductor: malformed tool-call arguments for ${call.function.name}: ${clip(call.function.arguments, 300)}`,
          });
          this.conductorMessages.push({
            role: "tool",
            tool_call_id: call.id,
            content: `ERROR: arguments were not valid JSON. Call ${call.function.name} again with valid JSON arguments.`,
          });
          continue;
        }
        if (call.function.name === "spawn_tasks") {
          toolResult = this.handleSpawn(args);
          acted = "spawn";
        } else if (call.function.name === "finish") {
          this.finishing = true;
          this.finishNotes = String(args.notes ?? "");
          this.finishReason = this.finishReason || "conductor declared mission complete";
          toolResult = "Acknowledged. Synthesizing the final deliverable.";
          acted = "finish";
        } else if (call.function.name === "update_plan") {
          const md = String(args.markdown ?? "");
          if (md.trim()) {
            this.planDoc = md;
            try {
              fs.writeFileSync(path.join(this.runDirPath, "artifacts", this.planFileName()), md, "utf8");
            } catch (e) {
              this.journal.append("log", { level: "warn", msg: `plan write failed: ${errMsg(e)}` });
            }
            this.journal.append("plan.updated", { teamScoped: this.mode === "team" || undefined, excerpt: clip(md, 1200) });
            toolResult = `Plan saved to artifacts/${this.planFileName()}.`;
          } else {
            toolResult = "Plan was empty — not saved.";
          }
          // Bookkeeping, not a scheduling decision — falls through to the nudge.
        } else if (call.function.name === "read_report") {
          toolResult = truncateMiddle(this.readReportText(String(args.task_id ?? "")), 8000, "chars");
          // Information lookup, not a scheduling decision — falls through to
          // the nudge loop if the conductor stopped here.
        } else if (call.function.name === "set_phase") {
          const name = clip(String(args.name ?? ""), 80);
          this.phase = {
            name,
            goal: args.goal ? String(args.goal) : undefined,
            exitCriteria: args.exit_criteria ? String(args.exit_criteria) : undefined,
          };
          this.journal.append("phase.set", { name, goal: this.phase.goal, exit_criteria: this.phase.exitCriteria });
          this.narrate("progress", `${name}${this.phase.goal ? ` — ${this.phase.goal}` : ""}`, name);
          toolResult = `Phase set: ${name}. Now also call spawn_tasks, wait, or finish.`;
          // Not a scheduling decision by itself — fall through to the nudge
          // loop if the conductor stopped here.
        } else if (call.function.name === "wait") {
          toolResult = "Waiting for running tasks to report.";
          if (acted === "none") acted = "wait";
        } else {
          toolResult = `unknown tool ${call.function.name}`;
        }
        this.conductorMessages.push({ role: "tool", tool_call_id: call.id, content: toolResult });
      }
      if (acted === "none") {
        // set_phase (or an unknown tool) alone is not a scheduling decision —
        // ask again rather than letting the run misread it as "wait"/"finish".
        this.conductorMessages.push({ role: "user", content: "Now call spawn_tasks, wait, or finish." });
        continue;
      }
      this.lastConductorAction = acted;
      this.journal.append("conductor.action", { kind: acted });
      return;
    }
    // Conductor refused to use tools 3x — default to waiting.
    this.lastConductorAction = "wait";
    this.lastConductorTurnMs = Date.now() - turnStart;
  }

  /**
   * Forecast mode: every panelist must work a DISTINCT method, or the
   * latest-per-method dedup silently shrinks the panel ("five outside-views"
   * aggregate as one). Enforced at spawn time so no work is wasted; the whole
   * batch is rejected BEFORE id allocation, so the conductor's task-id
   * arithmetic stays intact and it simply re-spawns with corrected labels.
   * Revision tasks (depending on the red-team) legitimately reuse a label.
   * Unparseable labels degrade to advisory — never block.
   */
  private validatePanelDiversity(specs: TaskSpec[]): string | null {
    // Uniqueness is per sub-forecast: the same method label may appear once on
    // EACH sub-question's panel, but not twice on one. Key = questionId|label.
    const primaryId = this.questions[0]?.id ?? "sf1";
    const qOf = (text: string): string => extractQuestionRef(text) ?? primaryId;
    const seen = new Map<string, string>();
    for (const t of this.taskList()) {
      if (t.role !== "forecaster" || t.status === "failed" || t.status === "blocked") continue;
      const label = t.forecast?.method ?? extractMethodLabel(`${t.objective}\n${t.context ?? ""}`);
      if (label) seen.set(`${t.questionId ?? qOf(`${t.objective}\n${t.context ?? ""}`)}|${label}`, t.id);
    }
    for (const spec of specs) {
      if (String(spec.role ?? "").toLowerCase() !== "forecaster") continue;
      const text = `${spec.objective ?? ""}\n${spec.context ?? ""}`;
      const label = extractMethodLabel(text);
      if (!label) continue;
      const isRevision = (spec.deps ?? []).some((d) => this.tasks.get(String(d))?.role === "red-team");
      if (isRevision) continue;
      const key = `${qOf(text)}|${label}`;
      const dup = seen.get(key);
      if (dup) {
        const scope = this.questions.length > 1 ? ` for ${qOf(text)}` : "";
        return `Rejected — no tasks were created: forecaster method label "${label}" duplicates ${dup}${scope}. Every panelist on a sub-forecast needs a DISTINCT method (write "METHOD: <label>"${this.questions.length > 1 ? ' and "QUESTION: <id>"' : ""} in each forecaster objective; only red-team revision tasks may reuse a label). Re-spawn the batch with corrected labels.`;
      }
      seen.set(key, "this batch");
    }
    return null;
  }

  private handleSpawn(args: Record<string, unknown>): string {
    const specs = Array.isArray(args.tasks) ? (args.tasks as TaskSpec[]) : [];
    if (!specs.length) return "No tasks provided.";
    if (this.forecastMode()) {
      const diversity = this.validatePanelDiversity(specs);
      if (diversity) return diversity;
    }
    const remaining = this.meta.options.maxTasks - this.tasks.size;
    if (remaining <= 0) {
      return `Task cap reached (${this.meta.options.maxTasks}). Consolidate or finish — no more tasks can be created.`;
    }
    const accepted = specs.slice(0, remaining);
    // Pre-assign ids so deps within this batch resolve.
    const batchIds: string[] = accepted.map(() => this.allocId());
    const created: string[] = [];
    const warnings: string[] = [];
    // One wave per spawn batch — computed before inserting, otherwise each
    // task would see its predecessor and claim a new wave of its own.
    const wave = this.currentWave();

    accepted.forEach((spec, i) => {
      const id = batchIds[i];
      // A dep may reference any existing task or an *earlier* task in this
      // batch. Self/later-batch references can never become runnable (cycle)
      // and would silently deadlock the run, so they are dropped loudly.
      const allowed = new Set([...this.tasks.keys(), ...batchIds.slice(0, i)]);
      const deps = [...new Set((spec.deps ?? []).map(String))].filter((d) => {
        if (allowed.has(d)) return true;
        const idx = batchIds.indexOf(d);
        warnings.push(
          `${id}: dropped dep "${d}" (${idx >= i ? "same-batch later task — would deadlock" : "unknown task"})`
        );
        return false;
      });
      const rawSpec = spec as TaskSpec & { team_max_workers?: number; team_budget_tokens?: number };
      const role = (spec.role ? String(spec.role) : inferRole(spec)).toLowerCase();
      // Stamp the sub-forecast a forecaster answers (only when decomposed; one
      // question needs no tag and stays byte-identical to single-question runs).
      const questionId =
        role === "forecaster" && this.questions.length > 1
          ? (extractQuestionRef(`${spec.objective ?? ""}\n${spec.context ?? ""}`) ?? this.questions[0]?.id)
          : undefined;
      const task: Task = {
        id,
        title: clip(String(spec.title ?? "task"), 120),
        objective: String(spec.objective ?? spec.title ?? ""),
        role,
        ...(questionId ? { questionId } : {}),
        deps,
        verify: Boolean(spec.verify) && this.cfg.verification !== "off",
        context: spec.context ? String(spec.context) : undefined,
        modelTier: ["cheap", "strong"].includes(String(spec.model)) ? (spec.model as Task["modelTier"]) : undefined,
        team: Boolean(spec.team) && this.mode === "root",
        teamMaxWorkers: Number(rawSpec.team_max_workers ?? rawSpec.teamMaxWorkers) || undefined,
        teamBudgetTokens: Number(rawSpec.team_budget_tokens ?? rawSpec.teamBudgetTokens) || undefined,
        // Code mode: declared file ownership (shown to the worker; the engine
        // also enforces disjointness at write time) and best-of-N ensemble size.
        ownedFiles: this.codeMode() ? codeOwnedFiles(rawSpec) : undefined,
        ensemble: this.codeMode() && this.codeEnsembleEnabled() ? codeEnsembleN(rawSpec, this.cfg.codeEnsembleN ?? 3) : undefined,
        maxAttempts: typeof rawSpec.maxAttempts === "number" && Number.isFinite(rawSpec.maxAttempts) ? Math.min(5, Math.max(1, Math.round(rawSpec.maxAttempts))) : undefined,
        costEstimate: this.avgCostForRole(role),
        status: "pending",
        attempt: 1,
        wave,
        artifacts: [],
        createdAt: Date.now(),
        agentIds: [],
      };
      this.tasks.set(id, task);
      this.taskOrder.push(id);
      for (const dep of deps) {
        const list = this.scheduler.dependents.get(dep) ?? [];
        list.push(id);
        this.scheduler.dependents.set(dep, list);
      }
      this.pushReady(id);
      created.push(id);
      this.journal.append("task.created", { task });
    });

    if (specs.length > accepted.length) {
      warnings.push(`only ${accepted.length}/${specs.length} accepted (task cap)`);
    }
    // Dep-graph validation: warn when a code task's owned files overlap with
    // another task's owned files in the same batch (a write conflict the guard
    // would catch at write time, but a spawn-time warning lets the conductor
    // fix the plan before wasting a worker).
    if (this.codeMode()) {
      const ownedMap = new Map<string, string>();
      for (const t of this.taskList()) {
        if (t.ownedFiles) for (const f of t.ownedFiles) ownedMap.set(f, t.id);
      }
      for (const spec of accepted) {
        const files = codeOwnedFiles(spec as TaskSpec & { owned_files?: unknown; ownedFiles?: unknown });
        if (!files) continue;
        for (const f of files) {
          const owner = ownedMap.get(f);
          if (owner && !spec.deps?.includes(owner)) {
            warnings.push(`${spec.title ?? "task"}: owns ${f} already owned by ${owner} — add deps:[${owner}] or use different files`);
          }
          ownedMap.set(f, `(new: ${spec.title ?? "?"})`);
        }
      }
    }
    return `Created ${created.join(", ")}.${warnings.length ? " Notes: " + warnings.join("; ") + "." : ""}`;
  }

  private allocId(): string {
    this.taskCounter++;
    return `T${this.taskCounter}`;
  }

  private currentWave(): number { return this.scheduler.currentWave(); }

  /** The conductor's living plan document (mission-plan.md). */
  private planDoc = "";

  private planFileName(): string {
    return this.mode === "team" ? `mission-plan-${this.teamId}.md` : "mission-plan.md";
  }

  private planPin(): string | undefined {
    if (!this.planDoc) return undefined;
    return `MISSION PLAN (artifacts/${this.planFileName()}, maintained via update_plan):\n${clip(this.planDoc, 1500)}`;
  }

  private phaseLine(): string | undefined {
    if (!this.phase) return undefined;
    return `CURRENT PHASE: ${this.phase.name}${this.phase.goal ? ` — ${this.phase.goal}` : ""}${this.phase.exitCriteria ? ` (exit: ${this.phase.exitCriteria})` : ""}`;
  }

  /** Full text for the reports that matter, one-liners past the cap. */
  private cachedTaskTable(): string {
    // Cache the formatted task table; rebuild only when the task count changes
    // (a proxy for "something changed"). Without this, taskTable() reformats
    // the full task list on every conductor update — O(n) per turn.
    const version = this.tasks.size;
    if (this.taskTableVersion !== version) {
      this.taskTableCache = this.cachedTaskTable();
      this.taskTableVersion = version;
    }
    return this.taskTableCache;
  }

  private digestReports(reports: Task[]): string[] {
    const CAP = 12;
    if (reports.length <= CAP) return reports.map(reportBlock);
    const important = reports.filter((t) => t.status !== "done");
    const done = reports.filter((t) => t.status === "done");
    const room = Math.max(0, CAP - important.length);
    const fullDone = room > 0 ? done.slice(-room) : []; // slice(-0) would return everything
    const briefDone = done.slice(0, done.length - fullDone.length);
    return [
      ...important.map(reportBlock),
      ...fullDone.map(reportBlock),
      ...briefDone.map(
        (t) => `── ${t.id} (${t.role}) "${clip(t.title, 60)}" → DONE — ${oneLine(t.report ?? "", 140)} (full text: read_report)`
      ),
    ];
  }

  private appendConductorUpdate(extra?: string, reports?: Task[]): void {
    const ops = this.consumeOperatorNotes();
    this.conductorMessages.push({
      role: "user",
      content: conductorUpdate({
        reports: reports ? this.digestReports(reports) : undefined,
        operatorNotes: ops,
        blackboard: this.blackboardDigest(),
        phase: this.phaseLine(),
        plan: this.planPin(),
        nextId: this.nextId(),
        taskTable: this.cachedTaskTable(),
        budgetLine: budgetLine({ total: this.spentTokens, cost: this.cost }, this.meta.options.maxTokens),
        extra,
      }),
    });
    // Keep the conductor's own history from growing without bound.
    this.trimConductorHistory();
  }

  /**
   * One-screen summary of everything durable about the run so far. Replaces
   * trimmed history so the conductor never loses the plot on long missions —
   * rebuilt fresh each trim from current state, so it also survives resume.
   */
  private missionLedger(intro = "Earlier orchestration history was trimmed."): string {
    const lines: string[] = [`[${intro} MISSION LEDGER — durable state so far:]`];
    if (this.phase) lines.push(this.phaseLine()!);
    const settled = this.taskList().filter((t) => ["done", "failed", "blocked"].includes(t.status));
    if (settled.length) {
      lines.push("Settled tasks:");
      const failures = settled.filter((t) => t.status !== "done");
      const done = settled.filter((t) => t.status === "done");
      // Failures stay itemized forever; done tasks collapse by wave once the
      // run gets big (a 500-task ledger must still fit on one screen).
      if (done.length > 30) {
        const waves = [...new Set(done.map((t) => t.wave))].sort((a, b) => a - b);
        for (const w of waves) {
          const ws = done.filter((t) => t.wave === w);
          lines.push(`- wave ${w}: ${ws.length} done (${ws.map((t) => t.id).join(",")})`);
        }
      } else {
        for (const t of done) lines.push(`- ${t.id} [done] ${clip(t.title, 60)}${t.report ? ` — ${oneLine(t.report, 120)}` : ""}`);
      }
      for (const t of failures) {
        lines.push(`- ${t.id} [${t.status}] ${clip(t.title, 60)}${t.error ? ` — ${oneLine(t.error, 80)}` : ""}`);
      }
    }
    const decisions = this.notes.filter((n) => n.kind === "decision");
    if (decisions.length) {
      lines.push("Decisions:");
      for (const d of decisions.slice(-20)) lines.push(`- ${oneLine(d.text, 140)}`);
    }
    return clip(lines.join("\n"), 8000);
  }

  private trimConductorHistory(tools?: ToolSchema[]): void {
    const MAX = 60;
    const LEDGER_MARK = "MISSION LEDGER";
    const setLedger = () => {
      const msg = { role: "user" as const, content: this.missionLedger() };
      if (this.conductorMessages[1]?.content?.includes(LEDGER_MARK)) this.conductorMessages[1] = msg;
      else this.conductorMessages.splice(1, 0, msg);
    };
    for (let i = 1; i < this.conductorMessages.length - 6; i++) {
      const m = this.conductorMessages[i];
      if (m.role !== "assistant") continue;
      if (m.reasoning_content) m.reasoning_content = "";
      if (m.content && m.content.length > 400) m.content = clip(m.content, 400);
    }
    if (this.conductorMessages.length > MAX) {
      const system = this.conductorMessages[0];
      const tail = this.conductorMessages.slice(-(MAX - 2));
      this.conductorMessages = [system, ...tail];
      setLedger();
    }
    const budget = Math.floor(contextLimitFor(this.cfg, this.meta.options.conductorModel) * 0.75);
    if (estimateMessages(this.conductorMessages, tools) <= budget) {
      this.conductorMessages = pruneOrphanedToolMessages(this.conductorMessages);
      return;
    }
    setLedger();
    while (estimateMessages(this.conductorMessages, tools) > budget && this.conductorMessages.length > 10) {
      this.conductorMessages.splice(2, 1);
    }
    this.conductorMessages = pruneOrphanedToolMessages(this.conductorMessages);
  }

  // ---------------------------------------------------------------- scheduling

  private taskList(): Task[] { return this.scheduler.taskList(); }

  private runnableTasks(): Task[] { return this.scheduler.runnableTasks(); }
  private taskPriority(id: string): number { return this.scheduler.taskPriority(id); }
  private pushReady(id: string): void { this.scheduler.pushReady(id); }
  private rebuildReadyQueue(): void { this.scheduler.rebuildReadyQueue(); }

  private hasOpenWork(): boolean { return this.scheduler.hasOpenWork(); }

  private rootFailure(id: string): Task | undefined { return this.scheduler.rootFailure(id); }

  private blockStuckTasks(): void { this.scheduler.blockStuckTasks(); }

  private get degradedWorkers(): number | null {
    return this.conductorBreaker.shouldDegrade
      ? Math.max(1, Math.floor(this.meta.options.maxWorkers / 2))
      : null;
  }

  private activeWorkerCount(): number { return this.scheduler.activeWorkerCount(); }

  private startReadyTasks(): void { this.scheduler.startReadyTasks(); }

  private drainSettled(): Task[] { return this.scheduler.drainSettled(); }

  // ---------------------------------------------------------------- task pipeline

  private depReportsFor(task: Task, withholdForecasts = false): string {
    if (!task.deps.length) return "";
    // Excerpts, not full reports: a fan-in task with many deps must not blow
    // its context window on day one. Workers fetch full text with read_report.
    return task.deps
      .map((d) => {
        const dep = this.tasks.get(d);
        if (!dep) return `(${d}: missing)`;
        // Panel independence: even when the conductor mis-wires a forecaster
        // onto another forecaster, the number never reaches it.
        if (withholdForecasts && dep.forecast) {
          return `── dep ${dep.id} (${dep.role}) — WITHHELD: another panelist's forecast. Panel members stay independent; forecast from the research evidence alone.`;
        }
        return depReportBlock(dep);
      })
      .join("\n\n");
  }

  /**
   * Code-mode exclusive write lock: the first task to write a file owns it until
   * it settles; a second LIVE task writing the same file is blocked (hard error)
   * instead of silently corrupting it — caught at write time, not as a late
   * integration build failure. Locks are ephemeral runtime state (not journaled,
   * not resumed) and release on settle alongside claims.
   */
  /**
   * Canonical workdir-relative key for a write target — normalized the SAME way
   * the file tools resolve (`path.resolve(workdir, rel)`), so absolute paths and
   * `..` segments can't dodge a lock by spelling the same file differently.
   * Returns null for a path that escapes the workdir (not lockable).
   */
  private normWriteKey(rel: string): string | null {
    return normalizeWorkdirRel(this.sandbox.workdir, rel);
  }

  private guardCodeWrite(task: Task, rel: string): string | null {
    const norm = this.normWriteKey(rel);
    if (!norm) return null;
    const held = this.notes.find((n) => {
      if (n.kind !== "lock" || n.key !== norm || !n.taskId || n.taskId === task.id) return false;
      if (n.teamId !== this.teamId) return true; // another team's lock — present means live
      return ["running", "verifying"].includes(this.tasks.get(n.taskId)?.status ?? "");
    });
    if (held) {
      return `BLOCKED — ${held.taskId} owns ${norm} (exclusive write lock). Disjoint-file ownership is enforced: another task is responsible for this file. Write only your own files; coordinate via the blackboard if you truly need a shared change.`;
    }
    if (!this.notes.some((n) => n.kind === "lock" && n.key === norm && n.taskId === task.id && n.teamId === this.teamId)) {
      this.notes.push({ taskId: task.id, teamId: this.teamId, key: norm, kind: "lock", text: `write lock on ${norm}` });
    }
    return null;
  }

  private makeToolCtx(agentId: string, task: Task | null, signal: AbortSignal = this.ac.signal, workdirOverride?: string): ToolCtx {
    return {
      cfg: this.cfg,
      meta: this.meta,
      runDirPath: this.runDirPath,
      // A best-of-N attempt / isolated worker runs in its own git worktree;
      // every file tool and shell exec resolves against ctx.workdir, so the
      // override is the single point that redirects an agent into its tree.
      workdir: workdirOverride ?? this.sandbox.workdir,
      sandbox: this.sandbox,
      agentId,
      taskId: task?.id,
      signal,
      // Code mode: the detected build/test commands so run_check needs no re-detect.
      codeCommands: this.repoProfile?.commands,
      addCheckpoint: task ? (summary) => this.recordCheckpoint(task, agentId, summary) : undefined,
      addNote: (text, key, kind, url) => {
        // Delegate storage + eviction + journaling to the Blackboard.
        this.blackboard.addNote({ taskId: task?.id, key, kind, text, url }, agentId);
        // URL tracking stays in the executor (it's task-specific, not a
        // blackboard concern): a note citing a URL is evidence that should
        // reach the bibliography even if the agent forgets to report it.
        if (task && url && /^https?:\/\//.test(url)) {
          const canon = canonicalizeUrl(url);
          task.sources = task.sources ?? [];
          if (task.sources.length < 80 && !task.sources.some((s) => canonicalizeUrl(s.url) === canon)) {
            task.sources.push({ url: clip(url, 500), note: clip(text, 200) });
          }
        }
      },
      searchNotes: (q) => this.searchNotes(q),
      readReport: (taskId) => this.readReportText(taskId),
      checkClaim: (rel) => {
        const norm = this.normWriteKey(rel) ?? rel.replace(/^\.\//, "");
        const claim = this.notes.find((n) => {
          if (n.kind !== "claim" || n.key !== norm || !n.taskId) return false;
          // Another executor's claim: its tasks aren't in this.tasks, but
          // claims are spliced out when their task settles (and when a team
          // ends), so presence alone means the holder is still live.
          if (n.teamId !== this.teamId) return true;
          return n.taskId !== task?.id && ["running", "verifying"].includes(this.tasks.get(n.taskId)?.status ?? "");
        });
        return claim
          ? `⚠ ${claim.taskId} holds a claim on ${norm} ("${oneLine(claim.text, 80)}") — coordinate via the blackboard before further edits.`
          : null;
      },
      // Code mode HARD write guard — only on the shared tree (a best-of-N attempt
      // runs in its own worktree, where collisions can't happen, so it gets none).
      guardWrite: this.codeMode() && !workdirOverride && task ? (rel) => this.guardCodeWrite(task, rel) : undefined,
      addArtifact: (rel) => {
        if (task && !task.artifacts.includes(rel)) task.artifacts.push(rel);
      },
      readBlackboard: () => this.blackboardDigest(),
      log: (level, msg) => {
        this.journal.append("log", { level, msg, agentId, taskId: task?.id });
      },
      webCache: this.webCache,
    };
  }

  private readReportText(taskId: string): string {
    const t = this.tasks.get(taskId.trim().toUpperCase());
    if (!t) return `no such task: ${taskId}`;
    if (!t.report) return `${t.id} has not reported yet (status: ${t.status})`;
    return `${t.id} "${t.title}" → ${t.status}\n${t.report}${t.artifacts.length ? `\nartifacts: ${t.artifacts.join(", ")}` : ""}`;
  }

  private recordCheckpoint(task: Task, agentId: string, summary: string): void {
    task.lastCheckpoint = clip(summary, 4000);
    this.journal.append("task.checkpoint", {
      taskId: task.id,
      agentId,
      attempt: task.attempt,
      summary: task.lastCheckpoint,
    });
  }

  private async runTaskPipeline(task: Task): Promise<void> {
    if (task.team) {
      try {
        await this.runTeam(task);
      } catch (e) {
        this.finalizeTask(task, "failed", `team error: ${errMsg(e)}`);
      }
      return;
    }
    for (;;) {
      try {
        const outcome = await this.runWorker(task);
        if (this.ac.signal.aborted) {
          this.finalizeTask(task, "failed", "run cancelled");
          return;
        }
        if (outcome === "retry") {
          if (this.finishing || this.budgetExceeded()) {
            this.finalizeTask(task, "failed", task.feedback || task.error || "not retried: run is winding down");
            return;
          }
          if (task.attempt < this.maxAttemptsFor(task)) {
            task.attempt++;
            task.status = "running";
            this.journal.append("task.status", {
              taskId: task.id,
              status: "running",
              attempt: task.attempt,
              reason: task.feedback || task.error,
            });
            continue;
          }
          this.finalizeTask(task, "failed", task.feedback || task.error || "verification failed after retries");
          return;
        }
        return; // worker already finalized the task
      } catch (e) {
        if (this.ac.signal.aborted) {
          this.finalizeTask(task, "failed", "run cancelled");
          return;
        }
        if (task.attempt < this.maxAttemptsFor(task) && !this.finishing && !this.budgetExceeded()) {
          task.attempt++;
          task.error = `${errMsg(e)}${task.lastToolError ? ` (last tool failure: ${task.lastToolError})` : ""}`;
          task.status = "running";
          this.journal.append("task.status", { taskId: task.id, status: "running", attempt: task.attempt, reason: task.error });
          continue;
        }
        this.finalizeTask(task, "failed", `worker error: ${errMsg(e)}${task.lastToolError ? ` (last tool failure: ${task.lastToolError})` : ""}`);
        return;
      }
    }
  }

  /** Effective max retry attempts for a task: per-task override or config default. */
  private maxAttemptsFor(task: Task): number {
    return task.maxAttempts ?? this.cfg.verifyMaxAttempts;
  }

  /**
   * Estimated token cost for a task based on the average usage of settled tasks
   * of the same role in this run. Returns undefined when no historical data
   * exists (early in the run). Used for the task table so the conductor can
   * prioritize when budget is tight.
   */
  private avgCostForRole(role: string): number | undefined {
    const settled = this.taskList().filter(
      (t) => t.status === "done" && t.usage && t.role === role
    );
    if (settled.length < 2) return undefined; // need at least 2 samples
    const total = settled.reduce((s, t) => s + (t.usage!.promptTokens + t.usage!.completionTokens), 0);
    return Math.round(total / settled.length);
  }

  /**
   * Estimate the dollar cost of all pending/running tasks based on per-role
   * historical averages (or a conservative default when no history exists).
   * Used by the cost-approval gate to decide whether to pause for the operator.
   */
  private estimateWaveCost(): number {
    const DEFAULT_TOKENS = 20_000; // conservative estimate when no history
    const pending = this.taskList().filter((t) => t.status === "pending" || t.status === "running");
    let totalTokens = 0;
    for (const t of pending) {
      const avg = this.avgCostForRole(t.role);
      totalTokens += t.costEstimate ?? avg ?? DEFAULT_TOKENS;
    }
    // Rough cost: average $2/1M tokens across providers
    return (totalTokens / 1_000_000) * 2;
  }

  private resolveModel(tier?: Task["modelTier"], role?: string): string {
    // Per-role override wins over everything (the operator chose a specific
    // model for this role — e.g. coder -> Claude, researcher -> DeepSeek).
    if (role && this.cfg.modelForRole?.[role]) return this.cfg.modelForRole[role];
    if (tier === "cheap") return this.cfg.cheapModel || this.meta.options.model;
    if (tier === "strong") return this.cfg.strongModel || this.meta.options.conductorModel || this.meta.options.model;
    if (this.codeMode() && this.codeAmbition() === "exhaustive") {
      return this.cfg.strongModel || this.meta.options.conductorModel || this.meta.options.model;
    }
    return this.meta.options.model;
  }

  /** Distinct strategy directives that make best-of-N attempts genuinely diverse (varied by index — Math.random is unavailable). */
  private static ENSEMBLE_STRATEGIES = [
    "STRATEGY: favor the SIMPLEST correct implementation — minimal code, standard library first, no premature abstraction.",
    "STRATEGY: favor ROBUSTNESS — handle edge cases, invalid input, and failure modes explicitly; defensive but readable.",
    "STRATEGY: favor CLEAN STRUCTURE & performance — well-factored modules, efficient data structures, clear names.",
    "STRATEGY: be strictly TEST-DRIVEN — make the failing spec tests pass one at a time with the most direct code that satisfies them.",
  ];

  /** Map a gate result to a comparable score: green wins; otherwise reward checks that ran and passed, penalize failures. */
  private scoreGate(gate: CodeGateResult): number {
    if (gate.green) return 1000;
    if (gate.skipped) return 0; // nothing ran — no evidence it works
    let s = 0;
    for (const r of gate.ran) s += r.pass ? 100 : -10 * Math.max(1, r.failed);
    return s;
  }

  /**
   * Best-of-N: run N isolated attempts of one hard task, each in its own git
   * worktree with a distinct strategy, judge them objectively by the gate, merge
   * the winner into the live tree, and discard the rest. Returns false (→ run a
   * single normal worker) if no worktree could be created or the winner won't
   * merge cleanly. The code analog of the forecast ensemble: independent
   * attempts + an objective selector beat one cheap-model shot.
   */
  private async runEnsemble(task: Task): Promise<boolean> {
    const n = Math.min(task.ensemble ?? 2, Math.max(2, this.cfg.codeEnsembleN ?? 3));
    const exec = this.sandbox.exec.bind(this.sandbox);
    this.journal.append("log", { level: "info", msg: `best-of-${n}: ${task.id} — ${n} isolated worktree attempts, judged by the gate` });
    // The attempts branch from HEAD, so HEAD must include the work of earlier
    // waves this module depends on. With wide engine-seeded waves, commit-on-green
    // is deferred (it only fires when ≤1 task is in flight), so the dependency
    // work can be sitting uncommitted in the live tree. Snapshot it onto the
    // branch first (mutex-guarded) so each attempt builds against the FULL tree
    // rather than an empty/stale base. Best-effort; a no-op when already clean.
    await this.withGit(() => gitCommitGreen(exec, this.sandbox.workdir, `ensemble ${task.id} base snapshot`, this.ac.signal)).catch(() => null);
    // All attempts branch from the live HEAD; diff each attempt against THAT exact
    // base (not HEAD~1, which is wrong for a no-commit attempt and undefined at root).
    const baseSha = ((await exec("git rev-parse HEAD 2>/dev/null", { cwd: this.sandbox.workdir, timeoutSec: 15, signal: this.ac.signal })).out ?? "").trim().split("\n")[0] || "HEAD";
    type Att = { i: number; wtPath: string; branch: string; report?: string; ok: boolean; score: number; summary: string; changed: number; committed: boolean };
    // Batch-create all N worktrees in one locked section, then run agents parallel.
    const worktrees = await this.withGit(async () => {
      const wts: { i: number; wtPath: string; branch: string }[] = [];
      for (let i = 0; i < n; i++) {
        const branch = `swarm-ens/${task.id.toLowerCase()}-${i}-${rid("e")}`;
        const wtPath = `${this.sandbox.workdir.replace(/\/+$/, "")}-ens-${task.id}-${i}`;
        const created = await gitAddWorktree(exec, this.sandbox.workdir, { path: wtPath, branch, signal: this.ac.signal });
        if (created) wts.push({ i, wtPath, branch });
      }
      return wts;
    });
    const settled = await Promise.all(
      worktrees.map(async (wt): Promise<Att | null> => {
        let report: string | undefined;
        try {
          report = await this.runCodeAttempt(task, wt.i, n, wt.wtPath);
        } catch {
          /* attempt crashed */
        }
        const sha = await this.withGit(() => gitCommitGreen(exec, wt.wtPath, `ensemble ${task.id} attempt ${wt.i}`, this.ac.signal));
        const committed = Boolean(sha);
        const gate = await this.runGateChecks(wt.wtPath);
        const changed = committed ? (await gitDiffSince(exec, wt.wtPath, baseSha, this.ac.signal)).length : 0;
        return { i: wt.i, wtPath: wt.wtPath, branch: wt.branch, report, ok: gate.green, score: this.scoreGate(gate), summary: clip(gate.summary, 300), changed, committed };
      })
    );
    const attempts = settled.filter((a): a is Att => a !== null);
    if (!attempts.length) {
      this.journal.append("log", { level: "warn", msg: `best-of-N: no worktree could be created for ${task.id} — running a single worker` });
      return false;
    }
    // Only real candidates can win: they produced changes AND scored above zero
    // (a no-op attempt or an all-red attempt must never merge-and-be-called-done).
    const candidates = attempts.filter((a) => a.committed && a.score > 0);
    // Winner: best gate score; tie → the most surgical diff (fewest files changed).
    const ranked = candidates.length ? candidates : [];
    ranked.sort((a, b) => b.score - a.score || a.changed - b.changed);
    const winner = ranked[0];
    if (!winner) {
      for (const a of attempts) await this.withGit(() => gitRemoveWorktree(exec, this.sandbox.workdir, a.wtPath, a.branch, this.ac.signal));
      this.journal.append("code.ensemble", { taskId: task.id, n, winner: -1, merged: false, scores: attempts.map((a) => ({ i: a.i, score: a.score, green: a.ok, changed: a.changed })) });
      this.journal.append("log", { level: "warn", msg: `best-of-N: no attempt produced a passing change for ${task.id} — falling back to a single worker on the live tree` });
      return false;
    }
    const merged = await this.withGit(() => gitMergeWorktreeBranch(exec, this.sandbox.workdir, winner.branch, this.ac.signal));
    // Batch-remove all worktrees in one locked section.
    await this.withGit(async () => {
      for (const a of attempts) await gitRemoveWorktree(exec, this.sandbox.workdir, a.wtPath, a.branch, this.ac.signal);
    });
    this.journal.append("code.ensemble", {
      taskId: task.id,
      n,
      winner: winner.i,
      merged,
      scores: attempts.map((a) => ({ i: a.i, score: a.score, green: a.ok, changed: a.changed })),
    });
    if (!merged) {
      this.journal.append("log", { level: "warn", msg: `best-of-N: winner of ${task.id} did not merge cleanly — running a single worker on the live tree` });
      return false;
    }
    const report =
      (winner.report ? winner.report + "\n\n" : "") +
      `[best-of-${n}] selected attempt ${winner.i} of ${attempts.length} (gate ${winner.ok ? "GREEN" : "best-effort"}, ${winner.changed} files). Gate: ${winner.summary}`;
    task.report = report;
    task.reportStatus = "done";
    this.journal.append("task.report", { taskId: task.id, status: "done", report, artifacts: task.artifacts });
    // A green winner left the merged tree compiling — commit it like a verified task.
    if (winner.ok) await this.commitGreen(`${task.id} best-of-${n}: ${oneLine(task.title, 80)}`, task.id);
    this.finalizeTask(task, "done", report);
    return true;
  }

  /** Run one isolated best-of-N attempt in a worktree; returns the worker's report text (or undefined). */
  private async runCodeAttempt(task: Task, idx: number, total: number, wtPath: string): Promise<string | undefined> {
    const agentId = rid("w");
    task.agentIds.push(agentId);
    const strategy = Executor.ENSEMBLE_STRATEGIES[idx % Executor.ENSEMBLE_STRATEGIES.length];
    const system = workerSystem({
      agentId,
      role: task.role,
      meta: this.meta,
      task,
      maxSteps: this.meta.options.maxStepsPerTask,
      depReports: this.depReportsFor(task, false),
      blackboard: "", // isolated attempt — no shared blackboard, like a forecast panelist
      operatorNotes: this.peekOperatorNotes(),
      dirListing: this.topListing(),
      extraCraft: `${strategy}\nYou are isolated attempt ${idx + 1} of ${total} in your OWN private copy of the repo — implement the task fully and independently; another attempt may solve it differently and the best one wins.` + (this.specTaskId ? this.specTestDigest() : ""),
      terminalName: "report",
      repoProfile: this.repoProfile,
      repoMap: this.repoMap,
      ownedFiles: task.ownedFiles,
      recentChanges: this.recentChangesDigest(),
    });
    const timeoutMs = this.meta.options.taskTimeoutMs ?? 1_200_000;
    const deadline = withTimeout(this.ac.signal, timeoutMs);
    this.journal.append("agent.spawned", { agentId, taskId: task.id, role: task.role, model: this.resolveModel(task.modelTier), purpose: `${task.title} (best-of-${total} #${idx})` });
    try {
      const outcome = await runAgent({
        cfg: this.cfg,
        agentId,
        model: this.resolveModel(task.modelTier, task.role),
        thinking: this.meta.options.thinking,
        reasoningEffort: this.meta.options.reasoningEffort,
        system,
        kickoff: WORKER_KICKOFF,
        tools: codeWorkerToolset(this.cfg),
        terminal: [REPORT_TOOL],
        maxSteps: this.meta.options.maxStepsPerTask,
        signal: deadline.signal,
        // Isolated attempt (like a forecaster panelist): own worktree (no write
        // guard — collisions can't happen), and NO shared blackboard/notes so
        // parallel attempts stay independent and the diversity is real.
        ctx: {
          ...this.makeToolCtx(agentId, task, deadline.signal, wtPath),
          readBlackboard: () => "",
          searchNotes: undefined,
          addNote: () => {}, // an attempt's notes must not leak to siblings or the live run
        },
        hooks: this.agentHooks(agentId, task.id, task),
        stop: this.agentStop,
      });
      this.flushDeltas(agentId);
      this.journal.append("agent.done", { agentId, taskId: task.id, steps: outcome.steps });
      const args = outcome.terminal?.args as Record<string, unknown> | undefined;
      return args?.report_markdown ? String(args.report_markdown) : outcome.finalText || undefined;
    } finally {
      deadline.dispose();
    }
  }

  /** Returns "retry" to request another attempt, or "done" when finalized. */
  private async runWorker(task: Task): Promise<"retry" | "done"> {
    // Best-of-N: a hard code task runs as N isolated worktree attempts, judged
    // by the gate; the winner is merged into the live tree. Only when the engine
    // controls git (sandbox / clean branch) — otherwise fall through to one worker.
    if (task.ensemble && this.codeMode() && this.codeEnsembleEnabled() && this.codeCommit && !this.ac.signal.aborted) {
      const ran = await this.runEnsemble(task);
      if (ran) return "done";
      // worktrees unavailable → fall through to a single normal worker
    }
    const agentId = rid("w");
    const model = this.resolveModel(task.modelTier, task.role);
    task.agentIds.push(agentId);
    task.lastToolError = undefined; // diagnostics are per-attempt
    const dirListing = this.topListing();
    // Forecaster panelists run isolated (verifier-style): dep research reports
    // only, no blackboard, no note search — another panelist's number reaching
    // them would anchor the panel and undo the ensemble.
    const isForecaster = this.forecastMode() && this.questions.length > 0 && task.role === "forecaster";
    // The sub-forecast this panelist answers (the primary for single-question runs).
    const taskQ = isForecaster ? this.questionFor(task) : null;
    const system = workerSystem({
      agentId,
      role: task.role,
      meta: this.meta,
      task,
      maxSteps: this.meta.options.maxStepsPerTask,
      depReports: this.depReportsFor(task, isForecaster),
      blackboard: isForecaster ? "" : this.blackboardDigest(),
      operatorNotes: this.peekOperatorNotes(),
      dirListing,
      extraCraft: isForecaster
        ? [taskQ && this.questions.length > 1 ? questionBlock(taskQ) : "", this.hazardLine(taskQ), this.safeCalibrationBlock()]
            .filter(Boolean)
            .join("\n\n") || undefined
        : undefined,
      terminalName: isForecaster ? "submit_forecast" : "report",
      repoProfile: this.codeMode() ? this.repoProfile : undefined,
      repoMap: this.codeMode() ? this.repoMap : undefined,
      ownedFiles: this.codeMode() ? task.ownedFiles : undefined,
      recentChanges: this.codeMode() && !isForecaster ? this.recentChangesDigest() : undefined,
    });
    const workerCtx = (signal: AbortSignal): ToolCtx =>
      isForecaster
        ? {
            ...this.makeToolCtx(agentId, task, signal),
            readBlackboard: () => "",
            searchNotes: undefined,
            // Another panelist's report is off-limits even via the tool.
            readReport: (taskId) => {
              const t = this.tasks.get(taskId.trim().toUpperCase());
              if (t?.forecast) return `${t.id} is another panelist — forecasts stay independent; you may not read it.`;
              return this.readReportText(taskId);
            },
          }
        : this.makeToolCtx(agentId, task, signal);
    this.journal.append("agent.spawned", {
      agentId,
      taskId: task.id,
      role: task.role,
      model,
      purpose: task.title,
    });

    // Per-attempt wall clock: a hung shell or stalled fetch aborts only this
    // attempt — run cancellation still flows through this.ac and is checked
    // separately below, so a timeout is never mistaken for a cancelled run.
    const timeoutMs = this.meta.options.taskTimeoutMs ?? 1_200_000;
    const deadline = withTimeout(this.ac.signal, timeoutMs);
    let outcome: Awaited<ReturnType<typeof runAgent>>;
    try {
      outcome = await runAgent({
        cfg: this.cfg,
        agentId,
        model,
        thinking: this.meta.options.thinking,
        reasoningEffort: this.meta.options.reasoningEffort,
        system,
        kickoff: isForecaster ? FORECASTER_KICKOFF : WORKER_KICKOFF,
        tools: this.codeMode() ? codeWorkerToolset(this.cfg) : workerToolset(this.cfg),
        terminal: isForecaster && taskQ ? [submitForecastTool(taskQ.kind, taskQ.options)] : [REPORT_TOOL],
        maxSteps: this.meta.options.maxStepsPerTask,
        signal: deadline.signal,
        ctx: workerCtx(deadline.signal),
        hooks: {
          ...this.agentHooks(agentId, task.id, task),
          onCheckpoint: (summary: string) => this.recordCheckpoint(task, agentId, summary),
        },
        stop: this.agentStop,
      });
    } catch (e) {
      if (deadline.timedOut() && !this.ac.signal.aborted) {
        this.flushDeltas(agentId);
        this.journal.append("agent.done", { agentId, taskId: task.id, steps: 0, timedOut: true });
        this.journal.append("log", {
          level: "warn",
          msg: `${task.id}: attempt ${task.attempt} timed out after ${Math.round(timeoutMs / 60_000)} min of wall-clock time`,
          agentId,
          taskId: task.id,
        });
        task.error = `task timed out after ${Math.round(timeoutMs / 60_000)} min of wall-clock time`;
        return "retry";
      }
      throw e;
    } finally {
      deadline.dispose();
    }
    this.flushDeltas(agentId);
    this.journal.append("agent.done", { agentId, taskId: task.id, steps: outcome.steps });

    if (this.ac.signal.aborted) return "done";

    if (!outcome.terminal) {
      const lastWords = oneLine(outcome.finalText ?? "", 200);
      task.error =
        "worker ended without reporting" +
        (task.lastToolError ? ` — last tool failure: ${task.lastToolError}` : "") +
        (lastWords ? `; last words: ${lastWords}` : "");
      return "retry";
    }
    if (outcome.terminal.name === "submit_forecast") {
      const args = outcome.terminal.args as Record<string, unknown>;
      const f = this.intakeForecast(args, taskQ);
      if (!f || !f.rationale) {
        task.error = "submit_forecast was missing a usable probability/quantiles or rationale";
        return "retry";
      }
      // Mechanical analytical gate: a forecast must be grounded (explicit
      // base-rate prior, named reference classes, real numbers) — prompts ask,
      // this enforces. Retry only while the run can afford it: at wind-down
      // or the attempt cap, a usable-but-ungrounded number still beats
      // shrinking the panel.
      const gate = taskQ ? validateForecastAnalytics(f, taskQ.kind) : null;
      if (gate) {
        if (task.attempt < this.maxAttemptsFor(task) && !this.finishing && !this.budgetExceeded()) {
          task.feedback = gate;
          this.journal.append("verify.result", { taskId: task.id, pass: false, feedback: gate, mechanical: true });
          return "retry";
        }
        this.journal.append("log", {
          level: "warn",
          msg: `${task.id}: forecast accepted without full analytical grounding (${task.attempt >= this.maxAttemptsFor(task) ? "attempt limit reached" : "run is winding down"})`,
        });
      }
      task.forecast = f;
      this.journal.append("forecast.submitted", { taskId: task.id, agentId, forecast: f });
      // Derive a classic report from the structured forecast so every
      // downstream consumer — conductor digests, dep handoffs, the red-team,
      // the verifier, the synthesizer, the UI — works unchanged. The
      // structured payload rides in task.forecast + the journal event.
      const derived = this.forecastReportFields(f);
      args.status = "done";
      args.report = derived.report;
      args.key_facts = derived.keyFacts;
    }
    const a = outcome.terminal.args as {
      status?: string;
      report?: string;
      artifacts?: string[];
      key_facts?: string[];
      open_questions?: string[];
      files_touched?: string[];
      sources?: unknown;
    };
    const report = String(a.report ?? "(empty report)");
    const reportStatus: "done" | "blocked" = a.status === "blocked" ? "blocked" : "done";
    // Normalize before merging: "artifacts/x.md", "workspace/x.md", "./x.md"
    // and absolute paths are all the same file save_artifact registered as
    // "x.md" — verbatim merging used to create phantom entries the mechanical
    // verifier then failed as "missing". When the canonical form resolves to
    // nothing but the verbatim name does (a real artifacts/ subdir in a
    // user-supplied cwd), the verbatim name wins; an unresolvable name is kept
    // verbatim so preVerify can fail it honestly instead of it vanishing.
    const artDir = path.join(this.runDirPath, "artifacts");
    const fileAt = (rel: string) =>
      this.artifactStat(path.join(artDir, rel)) || this.artifactStat(path.resolve(this.meta.cwd, rel));
    const reportedArtifacts = Array.isArray(a.artifacts)
      ? a.artifacts
          .map((x) => {
            const raw = String(x).trim();
            const canon = canonicalArtifactRel(raw, artDir, this.meta.cwd);
            if (!canon) return raw;
            if (canon !== raw && this.sandbox.localFs && !fileAt(canon) && fileAt(raw)) return raw;
            return canon;
          })
          .filter(Boolean)
      : [];
    for (const art of reportedArtifacts) if (!task.artifacts.includes(art)) task.artifacts.push(art);
    task.report = report;
    task.reportStatus = reportStatus;
    const strList = (v: unknown, max: number) =>
      Array.isArray(v) ? v.map((x) => clip(String(x), 300)).slice(0, max) : undefined;
    task.keyFacts = strList(a.key_facts, 8);
    task.openQuestions = strList(a.open_questions, 6);
    task.filesTouched = strList(a.files_touched, 40);
    // Structured sources: the citation pipeline's entry point. Only real
    // http(s) URLs survive; they flow into dep handoffs and the bibliography.
    // Reported sources merge with URLs the task posted via note(url=...)
    // during the run — reported entries win the dedup (they carry titles).
    const reported = this.parseSources(a.sources);
    const merged: SourceRef[] = [];
    const seen = new Set<string>();
    for (const s of [...reported, ...(task.sources ?? [])]) {
      const key = canonicalizeUrl(s.url);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(s);
      if (merged.length >= 80) break;
    }
    task.sources = merged.length ? merged : undefined;
    if (task.role === "researcher" && !task.sources?.length) {
      this.journal.append("log", {
        level: "warn",
        msg: `${task.id} (researcher) reported with no sources — its findings cannot be cited in the final report`,
      });
    }
    this.journal.append("task.report", {
      taskId: task.id,
      status: reportStatus,
      report,
      artifacts: task.artifacts,
      keyFacts: task.keyFacts,
      openQuestions: task.openQuestions,
      filesTouched: task.filesTouched,
      sources: task.sources,
    });

    if (reportStatus === "blocked") {
      this.finalizeTask(task, "blocked", report);
      return "done";
    }

    if (task.verify && this.cfg.verification !== "off") {
      task.status = "verifying";
      this.journal.append("task.status", { taskId: task.id, status: "verifying", attempt: task.attempt });
      // Mechanical checks first: free, instant, and they catch the most common
      // fabrications (claimed artifacts that don't exist) without an LLM call.
      const mech = this.preVerify(task);
      if (mech) {
        task.feedback = mech;
        this.journal.append("verify.result", { taskId: task.id, pass: false, feedback: mech, mechanical: true });
        return "retry";
      }
      const pass = await this.runVerifier(task);
      if (!pass) return "retry";
      // Commit-on-green: a verified code task left the tree in a known-good state.
      // The engine (never the worker) commits it, so an interrupt resumes compiling.
      await this.commitGreen(`${task.id} verified: ${oneLine(task.title, 80)}`, task.id);
    }

    this.finalizeTask(task, "done", report);
    return "done";
  }

  /**
   * Resume safety for code mode: planCode (and gitPrepare's guardrail) does NOT
   * re-run on resume, so re-establish the invariants before any commit fires.
   *  - sandbox: hard-reset the tree to the last known-green commit (safe — ours).
   *  - real --cwd: NEVER reset; keep committing only if HEAD is still the run's
   *    work branch. If the operator switched branches, disable commit-on-green so
   *    we never commit onto their branch.
   */
  private async reassertCodeGitOnResume(): Promise<void> {
    if (!this.codeMode()) return;
    const exec = this.sandbox.exec.bind(this.sandbox);
    if (this.meta.sandbox) {
      if (this.resumeResetSha) {
        const ok = await this.withGit(() => gitResetTo(exec, this.sandbox.workdir, this.resumeResetSha!, this.ac.signal));
        this.journal.append("log", {
          level: ok ? "info" : "warn",
          msg: ok ? `code mode: resumed at last green commit ${this.resumeResetSha}` : `could not reset to green commit ${this.resumeResetSha}`,
        });
      }
      return;
    }
    // Real operator directory: never reset their tree. Only continue committing
    // if HEAD is still the branch we created — otherwise we'd commit to theirs.
    if (!this.codeCommit) return;
    try {
      const r = await exec("git rev-parse --abbrev-ref HEAD 2>/dev/null", { cwd: this.sandbox.workdir, timeoutSec: 15, signal: this.ac.signal });
      const head = (r.out ?? "").trim();
      if (this.codeBranch && head !== this.codeBranch) {
        this.codeCommit = false;
        this.journal.append("log", {
          level: "warn",
          msg: `commit-on-green disabled on resume: HEAD is "${head}", not the run's branch "${this.codeBranch}"`,
        });
      }
    } catch {
      this.codeCommit = false; // can't verify the branch → fail closed, never commit
    }
  }

  /** Serializes engine-owned git ops so concurrent commit-on-green calls never collide on .git/index.lock. */
  private gitMutex: Promise<void> = Promise.resolve();
  private withGit<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.gitMutex.then(fn, fn);
    this.gitMutex = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  /** Code mode: commit the tree after a passing verify / green-gate. Best-effort; never throws. */
  private async commitGreen(message: string, taskId?: string): Promise<void> {
    if (!this.codeMode() || !this.codeCommit) return;
    // `git add -A` stages the WHOLE tree, so committing while other tasks are
    // mid-edit would capture their unverified, possibly non-compiling work — and
    // a sandbox resume would hard-reset to exactly that tree. Only commit when
    // this is the sole in-flight task (per-task verify = 1 [itself], drained
    // green-gate = 0); otherwise a later sole-task commit or the gate captures it.
    if (this.inflight.size > 1) return;
    try {
      // Stage only the task's owned files when available (precise per-task
      // commits); gate/ensemble commits pass no files (git add -A).
      const task = taskId ? this.tasks.get(taskId) : undefined;
      const files = task?.ownedFiles;
      const sha = await this.withGit(() =>
        gitCommitGreen(this.sandbox.exec.bind(this.sandbox), this.sandbox.workdir, message, this.ac.signal, files)
      );
      if (sha) {
        this.resumeResetSha = sha;
        this.journal.append("code.checkpoint", { sha, taskId, message: oneLine(message, 120) });
      }
    } catch (e) {
      this.journal.append("log", { level: "warn", msg: `commit-on-green failed: ${errMsg(e)}` });
    }
  }

  /** True iff `p` is a non-empty regular file — directories never count as artifacts. */
  private artifactStat(p: string): boolean {
    try {
      const st = fs.statSync(p);
      return st.isFile() && st.size > 0;
    } catch {
      return false;
    }
  }

  /** Zero-token sanity checks before the LLM verifier. Returns failure feedback or null. */
  private preVerify(task: Task): string | null {
    const report = task.report ?? "";
    if (report.trim().length < 40) {
      return "Report is too thin to verify. Re-do the task and report concretely: what was done, what was verified, exact paths.";
    }
    const missing: string[] = [];
    const malformed: string[] = [];
    // Remote sandboxes own their filesystem — only check host-visible paths.
    if (this.sandbox.localFs) {
      const okAt = (p: string) => this.artifactStat(p);
      const artDir = path.join(this.runDirPath, "artifacts");
      for (const rel of task.artifacts) {
        // Check the canonical form too — names are normalized at report
        // intake, but resumed runs may carry pre-normalization entries.
        const canon = canonicalArtifactRel(rel, artDir, this.meta.cwd);
        const candidates = [...new Set([rel, canon].filter(Boolean))].flatMap((r) => [
          path.join(artDir, r),
          path.resolve(this.meta.cwd, r),
        ]);
        const found = candidates.find(okAt);
        if (!found) {
          missing.push(rel);
          continue;
        }
        // A deliverable that exists only in the workspace is invisible to the
        // operator (the hub serves runDir/artifacts) — copy it in so the
        // Artifacts tab link works. Best-effort: verification already passed.
        const inArtifacts = path.join(artDir, canon || rel);
        if (!found.startsWith(artDir + path.sep) && !okAt(inArtifacts)) {
          try {
            fs.mkdirSync(path.dirname(inArtifacts), { recursive: true });
            fs.copyFileSync(found, inArtifacts);
          } catch {
            /* leave it where it is */
          }
        }
        // Structural format check (json parses, csv is rectangular, html is
        // not a stub) — free, and catches what the LLM verifier wastes a whole
        // agent run discovering.
        const problem = validateArtifactFormat(found);
        if (problem) malformed.push(`${rel}: ${problem}`);
      }
    }
    if (missing.length) {
      return `Claimed artifact(s) do not exist or are empty: ${missing.join(", ")}. Actually create them (use save_artifact), then report again.`;
    }
    if (malformed.length) {
      return `Claimed artifact(s) are malformed — fix them and report again: ${malformed.join("; ")}`;
    }
    return null;
  }

  /** One verifier agent pass; returns the outcome plus how many evidence-gathering tool calls it made. */
  private async verifierAgent(task: Task, kickoff: string): Promise<{ outcome: AgentOutcome; evidenceCalls: number }> {
    const agentId = rid("v");
    // Verification gets the strong tier when configured — a weak verifier
    // rubber-stamps exactly the tasks that most need scrutiny.
    const model = this.cfg.strongModel || this.meta.options.model;
    task.agentIds.push(agentId);
    this.journal.append("agent.spawned", {
      agentId,
      taskId: task.id,
      role: "verifier",
      model,
      purpose: `verify ${task.id}`,
    });
    let evidenceCalls = 0;
    const baseHooks = this.agentHooks(agentId, task.id);
    const outcome = await runAgent({
      cfg: this.cfg,
      agentId,
      model,
      thinking: this.meta.options.thinking,
      reasoningEffort: this.meta.options.reasoningEffort,
      system: verifierSystem(this.meta, task, this.depReportsFor(task)),
      kickoff,
      tools: this.codeMode() ? codeVerifierToolset() : verifierToolset(),
      terminal: [VERDICT_TOOL],
      maxSteps: Math.min(14, this.meta.options.maxStepsPerTask),
      signal: this.ac.signal,
      // Blind verification: the verifier judges deliverables against the
      // objective with its own tools — it must not inherit the swarm's shared
      // beliefs (blackboard) or the worker's narrative beyond the claims.
      // (Dep reports are settled upstream outputs, not the worker's story.)
      ctx: { ...this.makeToolCtx(agentId, task), readBlackboard: () => "", searchNotes: undefined },
      hooks: {
        ...baseHooks,
        onToolCall: (callId: string, name: string, args: unknown) => {
          if (name !== "verdict") evidenceCalls++;
          baseHooks.onToolCall(callId, name, args);
        },
      },
      stop: this.agentStop,
    });
    this.flushDeltas(agentId);
    this.journal.append("agent.done", { agentId, taskId: task.id, steps: outcome.steps });
    return { outcome, evidenceCalls };
  }

  private async runVerifier(task: Task): Promise<boolean> {
    const strict = this.cfg.verification === "strict";
    let { outcome, evidenceCalls } = await this.verifierAgent(task, VERIFIER_KICKOFF);
    if (this.ac.signal.aborted) return true;

    // Strict mode: a pass verdict backed by zero tool calls is an opinion,
    // not a verification. One re-run demanding evidence; a second tool-free
    // pass FAILS the task back to the worker — strict means verified, and an
    // unverifiable pass is exactly what strict mode exists to refuse.
    if (strict && outcome.terminal && Boolean((outcome.terminal.args as { pass?: boolean }).pass) && evidenceCalls === 0) {
      this.journal.append("log", {
        level: "info",
        msg: `verifier passed ${task.id} without evidence — re-running with a tools-required kickoff`,
      });
      const second = await this.verifierAgent(
        task,
        "A previous verdict on this task cited no tool-gathered evidence. Verify concretely NOW — read the claimed files, run the commands — then call verdict(...)."
      );
      if (this.ac.signal.aborted) return true;
      if (second.outcome.terminal) {
        outcome = second.outcome;
        if (second.evidenceCalls === 0 && Boolean((second.outcome.terminal.args as { pass?: boolean }).pass)) {
          this.journal.append("log", {
            level: "warn",
            msg: `verifier passed ${task.id} twice without gathering evidence — failing closed (strict)`,
          });
          task.feedback =
            "Verification could not be completed with concrete evidence. Make the deliverable independently checkable: exact file paths, runnable commands, and source URLs in the report.";
          this.journal.append("verify.result", { taskId: task.id, pass: false, feedback: task.feedback });
          return false;
        }
      }
    }

    const v = (outcome.terminal?.args ?? {}) as { pass?: boolean; feedback?: string; issues?: unknown };
    // No verdict returned: in strict mode fail closed, otherwise accept.
    const pass = outcome.terminal ? Boolean(v.pass) : !strict;
    let feedback = String(v.feedback ?? (outcome.terminal ? "" : "verifier produced no verdict"));
    // Structured issues become the retry's worklist — numbered, with evidence.
    const issues = Array.isArray(v.issues)
      ? (v.issues as Record<string, unknown>[])
          .filter((i) => i && typeof i === "object" && i.problem)
          .slice(0, 5)
          .map((i) => ({
            problem: oneLine(String(i.problem), 300),
            evidence: i.evidence ? oneLine(String(i.evidence), 300) : undefined,
            fix: i.fix ? oneLine(String(i.fix), 300) : undefined,
          }))
      : [];
    if (!pass && issues.length) {
      feedback = [
        feedback,
        ...issues.map(
          (i, n) =>
            `${n + 1}. ${i.problem}${i.evidence ? `\n   evidence: ${i.evidence}` : ""}${i.fix ? `\n   fix: ${i.fix}` : ""}`
        ),
      ]
        .filter(Boolean)
        .join("\n");
    }
    task.feedback = feedback;
    this.journal.append("verify.result", {
      taskId: task.id,
      pass,
      feedback,
      ...(issues.length ? { issues } : {}),
    });
    return pass;
  }

  private finalizeTask(task: Task, status: Task["status"], reason?: string): void {
    task.status = status;
    task.endedAt = Date.now();
    if (reason && status !== "done") task.error = reason;
    // Release claims/locks held by the settled task.
    this.blackboard.releaseClaims(task.id, this.teamId);
    this.journal.append("task.status", { taskId: task.id, status, attempt: task.attempt, reason });
    this.scheduler.settledSinceUpdate.push(task.id);
    if (status === "done") {
      for (const depId of this.scheduler.dependents.get(task.id) ?? []) {
        this.pushReady(depId);
      }
    }
    this.maybeSnapshot();
  }

  // ---------------------------------------------------------------- progress snapshots

  private snapshotCounter = 0;
  private settledSinceSnapshot = 0;
  private snapshotInflight = false;

  /**
   * Periodic partial deliverable: every N settled tasks, write a cheap-tier
   * progress report to artifacts/. Fire-and-forget — a multi-day run always
   * has something readable, and a snapshot failure never blocks scheduling.
   */
  private maybeSnapshot(): void {
    if (this.mode !== "root" || this.finishing || this.snapshotInflight) return;
    const every = Number(process.env.SWARM_SNAPSHOT_EVERY ?? "25");
    if (!every || every < 1) return;
    if (++this.settledSinceSnapshot < every) return;
    this.settledSinceSnapshot = 0;
    this.snapshotInflight = true;
    const n = ++this.snapshotCounter;
    const model = this.cfg.cheapModel || this.meta.options.conductorModel;
    const tasks = this.taskList();
    const settled = tasks.filter((t) => ["done", "failed", "blocked"].includes(t.status));
    chat(this.cfg, {
      model,
      messages: [
        {
          role: "user",
          content: `Write a concise interim progress report (markdown) for an in-flight agent-swarm mission. Cover: what has been accomplished so far (with concrete results/paths from the reports), what failed, what is currently running, and what remains. This is a partial deliverable for the operator — informative, no filler.\n\nMISSION\n${this.meta.mission}\n\nTASKS\n${taskTable(tasks)}\n\nSETTLED REPORTS\n${truncateMiddle(settled.map(reportBlock).join("\n\n"), 50_000, "chars")}`,
        },
      ],
      thinking: false,
      maxTokens: 4096,
      signal: this.ac.signal,
    })
      .then((res) => {
        this.onUsage(model, res.usage);
        if (!res.content.trim()) return;
        const rel = `progress-report-${n}.md`;
        fs.writeFileSync(path.join(this.runDirPath, "artifacts", rel), res.content, "utf8");
        this.journal.append("log", { level: "info", msg: `progress snapshot written: artifacts/${rel}` });
        // Emit a structured event so the UI can surface a live "preliminary
        // results" panel without polling the artifacts directory.
        this.journal.append("run.snapshot", { n, artifact: rel, summary: clip(res.content, 500) });
        // Interim memory: a multi-day run that dies before synthesis still
        // leaves the next swarm in this workspace something to build on.
        if (!this.meta.sandbox) {
          appendMemory(this.meta.cwd, {
            runId: this.meta.id,
            mission: this.meta.mission,
            finishedAt: Date.now(),
            status: "in-progress",
            summary: clip(res.content, 600),
            keyDecisions: this.notes.filter((nt) => nt.kind === "decision").slice(-10).map((nt) => nt.text),
          });
        }
      })
      .catch((e) => {
        if (!this.ac.signal.aborted) this.journal.append("log", { level: "warn", msg: `progress snapshot failed: ${errMsg(e)}` });
      })
      .finally(() => {
        this.snapshotInflight = false;
      });
  }

  /**
   * A compact digest of the spec-test author's output, injected into ensemble
   * attempts so even if the worktree is stale (the spec tests are in the main
   * worktree but not in the branch HEAD), the attempt still knows what tests
   * it needs to pass. Falls back to the task report if the spec task settled.
   */
  private specTestDigest(): string {
    if (!this.specTaskId) return "";
    const spec = this.tasks.get(this.specTaskId);
    if (!spec || spec.status !== "done") return "";
    const tests = spec.filesTouched?.length
      ? `\nSPEC TEST FILES: ${spec.filesTouched.join(", ")}`
      : "";
    const summary = spec.report ? `\nSPEC TEST SUMMARY: ${oneLine(spec.report, 300)}` : "";
    return tests || summary ? `\n--- TDD SPEC CONTEXT (from ${this.specTaskId}) ---${tests}${summary}\nMake your implementation pass these tests.` : "";
  }

  /**
   * A one-line-per-task digest of recent file changes from settled tasks in
   * this run. Gives code workers diff-aware context — they know what prior
   * tasks changed without reading the full reports. Only includes tasks with
   * filesTouched; capped at 10 most recent.
   */
  /**
   * Heuristic: does this question concern finance/economics? Used to default
   * to a t-copula (fat tails) for generic finance questions without a domain pack.
   */
  private isFinanceQuestion(q: ForecastQuestion): boolean {
    return /\b(stock|price|market|gdp|inflation|interest rate|fed rate|bond|yield|recession|crash|bubble|deficit|debt|currency|forex|crypto|bitcoin|ethereum|s&p|nasdaq|dow jones|portfolio|fund|deriv|option|future|commodity|oil|gold|silver|housing|real estate|unemployment|cpi|ppi|wage)\b/i.test(q.text);
  }

  private recentChangesDigest(): string | undefined {
    if (!this.codeMode()) return undefined;
    const settled = this.taskList()
      .filter((t) => t.status === "done" && t.filesTouched?.length)
      .slice(-10);
    if (!settled.length) return undefined;
    return settled
      .map((t) => `- ${t.id}: ${t.filesTouched!.join(", ")} — ${oneLine(t.report ?? "", 100)}`)
      .join("\n");
  }

  private topListing(): string {
    // Remote sandboxes own their filesystem; a host listing would be a lie.
    if (!this.sandbox.localFs) return "";
    try {
      const entries = fs
        .readdirSync(this.meta.cwd, { withFileTypes: true })
        .filter((e) => !e.name.startsWith(".") && e.name !== "node_modules")
        .slice(0, 40)
        .map((e) => (e.isDirectory() ? e.name + "/" : e.name));
      return entries.join("  ");
    } catch {
      return "";
    }
  }

  // ---------------------------------------------------------------- agent hooks → journal

  /** Ends in-flight agents gracefully when the run must wind down. */
  private agentStop = (): string | null => {
    if (this.budgetExceeded()) return "The run's token budget is exhausted.";
    if (this.finishing) return "The run is finishing.";
    return null;
  };

  /**
   * Streaming deltas arrive one small chunk at a time; writing each as its own
   * journal line bloats events.jsonl enormously on long runs. Coalesce per
   * agent+channel and flush on size, on a short timer, and before any event
   * that must order after the text (tool calls, agent.done).
   */
  private deltaBuf = new Map<string, { agentId: string; taskId: string; channel: "text" | "think"; text: string }>();
  private deltaTimer: ReturnType<typeof setTimeout> | null = null;

  private thinkDropLogged = false;

  private queueDelta(agentId: string, taskId: string, channel: "text" | "think", text: string): void {
    // Deltas are UI sugar, never state — thin them under load so a 100-agent
    // swarm doesn't write gigabytes of streaming chatter into the journal.
    // inflight.size over-counts verifying tasks slightly, but these are fuzzy
    // thresholds and this runs per streaming token — O(1) matters here.
    const load = this.inflight.size;
    if (channel === "think" && load > 48) {
      if (!this.thinkDropLogged) {
        this.thinkDropLogged = true;
        this.journal.append("log", { level: "info", msg: `thinking streams muted above 48 active agents (currently ${load})` });
      }
      return;
    }
    const flushChars = load > 24 ? 2000 : 480;
    const flushMs = load > 24 ? 1000 : 200;
    const key = `${agentId}:${channel}`;
    const buf = this.deltaBuf.get(key);
    if (buf) buf.text += text;
    else this.deltaBuf.set(key, { agentId, taskId, channel, text });
    if (this.deltaBuf.get(key)!.text.length >= flushChars) {
      this.flushDeltas(agentId);
    } else if (!this.deltaTimer) {
      this.deltaTimer = setTimeout(() => this.flushDeltas(), flushMs);
    }
  }

  private flushDeltas(onlyAgent?: string): void {
    if (!onlyAgent && this.deltaTimer) {
      clearTimeout(this.deltaTimer);
      this.deltaTimer = null;
    }
    for (const [key, buf] of [...this.deltaBuf]) {
      if (onlyAgent && buf.agentId !== onlyAgent) continue;
      this.deltaBuf.delete(key);
      this.journal.append("agent.delta", {
        agentId: buf.agentId,
        taskId: buf.taskId,
        channel: buf.channel,
        text: buf.text,
      });
    }
  }

  private agentHooks(agentId: string, taskId: string, trackErrorsOn?: Task) {
    return {
      onDelta: (channel: "text" | "think", text: string) => {
        this.queueDelta(agentId, taskId, channel, text);
      },
      onToolCall: (callId: string, name: string, args: unknown) => {
        this.flushDeltas(agentId);
        this.journal.append("tool.call", { agentId, taskId, callId, name, args });
      },
      onToolResult: (callId: string, name: string, ok: boolean, summary: string, urls?: string[]) => {
        if (!ok && trackErrorsOn) trackErrorsOn.lastToolError = `${name}: ${oneLine(summary, 200)}`;
        this.journal.append("tool.result", { agentId, taskId, callId, name, ok, summary, ...(urls ? { urls } : {}) });
      },
      onUsage: (model: string, usage: Usage) => {
        this.onUsage(model, usage);
        const task = trackErrorsOn ?? this.tasks.get(taskId) ?? undefined;
        if (task) {
          task.usage = addUsage(task.usage ?? { ...ZERO_USAGE }, usage);
        }
      },
      onLog: (level: "info" | "warn" | "error", msg: string) => {
        this.journal.append("log", { level, msg });
      },
    };
  }

  // ---------------------------------------------------------------- operator control

  private operatorQueue: string[] = [];

  private drainControl(): void {
    // Only the root executor consumes operator control; teams are cancelled
    // via the parent's abort signal and would otherwise steal queued notes.
    if (this.mode === "team") return;
    for (const msg of this.control.poll()) {
      if (msg.kind === "cancel") {
        this.journal.append("operator.note", { text: "⛔ Cancel requested by operator." });
        this.cancel();
      } else if (msg.kind === "approve") {
        // Releases the plan-approval wait. drainControl owns the single shared
        // ControlReader, so the approve is recorded as a flag here (the wait loop
        // never polls itself — that would race the control timer for the line).
        this.planApproved = true;
        this.journal.append("operator.note", { text: "✅ Plan approved by operator." });
      } else if (msg.kind === "note" && msg.text) {
        this.operatorQueue.push(msg.text);
        this.journal.append("operator.note", { text: msg.text });
      } else if (msg.kind === "pause") {
        this.paused = true;
        this.journal.append("operator.note", { text: "⏸️ Pause requested by operator — inflight tasks will drain, then the run suspends." });
      } else if (msg.kind === "resume") {
        if (this.paused) {
          this.paused = false;
          this.journal.append("operator.note", { text: "▶️ Resumed by operator." });
        }
      }
    }
  }

  private peekOperatorNotes(): string[] {
    return [...this.operatorQueue];
  }

  private consumeOperatorNotes(): string[] {
    const out = [...this.operatorQueue];
    this.operatorQueue = [];
    for (let i = 0; i < out.length; i++) this.journal.append("operator.note.consumed", {});
    return out;
  }

  // ---------------------------------------------------------------- synthesis

  /** Write the final report file, set terminal status, emit run.final, flush. */
  private async writeFinal(
    status: "done" | "failed" | "cancelled",
    reason: string,
    reportMarkdown: string,
    summary: string
  ): Promise<void> {
    this.flushDeltas();
    const reportPath = path.join(this.runDirPath, "artifacts", "final-report.md");
    ensureDir(path.dirname(reportPath));
    fs.writeFileSync(reportPath, reportMarkdown, "utf8");
    // Always ship a readable, shareable HTML rendering alongside the raw
    // markdown; a rendering bug must never block run finalization.
    let htmlPath: string | undefined;
    try {
      htmlPath = path.join(this.runDirPath, "artifacts", "final-report.html");
      fs.writeFileSync(
        htmlPath,
        renderFinalHtml({
          markdown: reportMarkdown,
          mission: this.meta.mission,
          runId: this.meta.id,
          status,
          finishedAt: Date.now(),
        }),
        "utf8"
      );
    } catch (e) {
      htmlPath = undefined;
      this.journal.append("log", { level: "warn", msg: `final-report.html render failed: ${errMsg(e)}` });
    }
    // Machine-readable JSON sidecar: structured results for CI integration and
    // programmatic post-processing. Best-effort — a serialization failure must
    // never block run finalization.
    let jsonPath: string | undefined;
    try {
      jsonPath = path.join(this.runDirPath, "artifacts", "final-report.json");
      const tasks = this.taskList();
      const sidecar = {
        runId: this.meta.id,
        mission: this.meta.mission,
        status,
        reason,
        finishedAt: Date.now(),
        model: this.meta.options.model,
        summary,
        usage: { totalTokens: this.spentTokens, cost: this.cost },
        tasks: tasks.map((t) => ({
          id: t.id, title: t.title, role: t.role, status: t.status,
          ...(t.report ? { report: t.report } : {}),
          ...(t.error ? { error: t.error } : {}),
          ...(t.artifacts.length ? { artifacts: t.artifacts } : {}),
          ...(t.filesTouched?.length ? { filesTouched: t.filesTouched } : {}),
          ...(t.sources?.length ? { sources: t.sources } : {}),
          ...(t.usage ? { usage: t.usage } : {}),
        })),
        artifacts: this.listArtifacts(),
        ...(this.aggregates.size ? { forecasts: [...this.aggregates.entries()].map(([id, agg]) => ({ questionId: id, aggregate: agg })) } : {}),
      };
      fs.writeFileSync(jsonPath, JSON.stringify(sidecar, null, 2), "utf8");
    } catch (e) {
      jsonPath = undefined;
      this.journal.append("log", { level: "warn", msg: `final-report.json write failed: ${errMsg(e)}` });
    }
    this.setStatus(status, reason);
    this.journal.append("run.final", { summary, reportPath, htmlPath, jsonPath, reason, status });
    await this.journal.flush();
  }

  /** Terminate the run as failed without any further model calls. */
  private async fail(reason: string): Promise<void> {
    const md = [
      `# Run failed`,
      ``,
      `**Mission:** ${this.meta.mission}`,
      ``,
      `**What happened:** ${reason}`,
      ``,
      this.fatal && /auth/i.test(this.fatal)
        ? `## Fix\n1. Get a key at https://platform.deepseek.com\n2. Settings → paste your real DeepSeek key (it should look like \`sk-\` + ~32 characters), or run \`swarm config set apiKey <sk-...>\`\n3. Launch the mission again.`
        : `## Next steps\nReview the error above and retry.`,
    ].join("\n");
    await this.writeFinal("failed", reason, md, reason);
  }

  private async synthesize(): Promise<void> {
    // Fatal (e.g. bad API key): don't attempt an LLM synth that will just fail
    // again — fail loudly with a clear, actionable report.
    if (this.fatal) {
      await this.fail(this.fatal);
      return;
    }

    this.setStatus("synthesizing", this.finishReason);
    // Forecast runs: first the engine's inverted-framing probe joins the
    // panel (de-biases affirmative framing), then the panel is combined
    // mechanically before any synthesis prose exists, and the exact numbers
    // are pinned into the synth prompt. Both are best-effort: a probe or
    // aggregation failure must never block the final report.
    try {
      await this.coherenceProbe();
    } catch (e) {
      this.journal.append("log", { level: "warn", msg: `coherence probe failed: ${errMsg(e)}` });
    }
    try {
      await this.aggregateAndLedger();
    } catch (e) {
      this.journal.append("log", { level: "error", msg: `forecast aggregation failed: ${errMsg(e)}` });
    }
    const tasks = this.taskList();
    let reports = tasks.length
      ? tasks.map(reportBlock).join("\n\n")
      : "(no tasks were completed)";
    // Map-reduce for large runs: pre-digest task groups in parallel so the
    // synthesizer integrates ALL findings instead of a middle-truncated blob.
    if (tasks.length >= SYNTH_MAPREDUCE_THRESHOLD) {
      try {
        reports = await this.mapReduceReports(tasks);
      } catch (e) {
        this.journal.append("log", {
          level: "warn",
          msg: `group pre-digest failed — synthesizing from raw (truncated) reports: ${errMsg(e)}`,
        });
      }
    }
    const artifactList = this.listArtifacts().join("\n") || "(none)";
    // The citation pipeline's last hop: every source any worker reported,
    // deduplicated and numbered, becomes the synthesizer's bibliography.
    const allSources = aggregateSources(tasks);
    const sourcesText = allSources.length ? truncateMiddle(sourcesBlock(allSources), 40_000, "chars") : "";
    const agentId = rid("synth");

    let summary = "";
    let reportMarkdown = "";
    const synthOnce = async (extraNote?: string): Promise<void> => {
      const outcome = await runAgent({
        cfg: this.cfg,
        agentId,
        model: this.meta.options.conductorModel,
        thinking: this.meta.options.thinking,
        reasoningEffort: this.meta.options.reasoningEffort,
        system:
          synthSystem({
            meta: this.meta,
            finishNotes: [this.finishNotes, extraNote].filter(Boolean).join("\n\n"),
            reports: truncateMiddle(reports, 300_000, "chars"),
            blackboard: this.blackboardDigest(6000),
            artifactList,
            reason: this.finishReason || "completed",
            sources: sourcesText,
          }) +
          (this.aggregates.size ? `\n${forecastSynthAddendum(this.forecastBlocks(), this.aggregates.size, this.forecastBrief, this.forecastSimBlock())}` : "") +
          (this.codeMode() && this.repoProfile ? `\n${codeSynthAddendum(this.repoProfile, this.lastGateSummary || undefined, this.acceptanceItems)}` : ""),
        kickoff: SYNTH_KICKOFF,
        tools: synthToolset(),
        terminal: [SUBMIT_FINAL_TOOL],
        maxSteps: 24,
        maxTokensOut: 32000,
        signal: AbortSignal.timeout(600_000),
        ctx: this.makeToolCtx(agentId, null),
        hooks: this.agentHooks(agentId, ""),
      });
      const a = (outcome.terminal?.args ?? {}) as { report_markdown?: string; summary?: string };
      reportMarkdown = String(a.report_markdown ?? outcome.finalText ?? "");
      summary = String(a.summary ?? "");
    };
    try {
      await synthOnce();
    } catch (e) {
      // The whole run's work funnels through this one call — a transient
      // failure here must not collapse everything into the lossy fallback.
      this.journal.append("log", { level: "warn", msg: `synthesis failed (will retry once): ${errMsg(e)}` });
      try {
        await synthOnce();
      } catch (e2) {
        this.journal.append("log", { level: "error", msg: `synthesis retry failed: ${errMsg(e2)}` });
      }
    }
    if (!reportMarkdown.trim() && tasks.length) {
      // Succeeded-but-empty is the other path into the fallback; ask once more.
      try {
        await synthOnce("Your previous attempt returned an empty report. Produce the full final report now.");
      } catch (e) {
        this.journal.append("log", { level: "warn", msg: `empty-report synthesis retry failed: ${errMsg(e)}` });
      }
    }
    // Faithfulness check: compare the final report's claims against the task
    // reports (the ground truth) and re-synthesize once on discrepancies.
    // Strict mode always checks; normal mode checks once the run is big
    // enough that silent misrepresentation has room to hide (≥5 tasks).
    const checkFaithfulness =
      this.cfg.verification === "strict" || (this.cfg.verification === "normal" && tasks.length >= 5);
    if (checkFaithfulness && reportMarkdown.trim() && tasks.length) {
      try {
        const res = await this.chatClient(this.cfg, {
          model: this.meta.options.conductorModel,
          messages: [
            {
              role: "user",
              content: synthCheckPrompt(
                this.meta.mission,
                truncateMiddle(reports, 60_000, "chars"),
                truncateMiddle(reportMarkdown, 60_000, "chars"),
                sourcesText ? truncateMiddle(sourcesText, 20_000, "chars") : undefined
              ),
            },
          ],
          thinking: false,
          maxTokens: 2048,
          signal: AbortSignal.timeout(120_000),
        });
        this.onUsage(this.meta.options.conductorModel, res.usage);
        const check = (res.content || "").trim();
        if (check && !/^OK\b/i.test(check)) {
          this.journal.append("log", { level: "warn", msg: `synthesis check found discrepancies:\n${clip(check, 1500)}` });
          await synthOnce(
            `A faithfulness review of your previous draft found these discrepancies — fix them, claiming only what the task reports support:\n${clip(check, 2000)}`
          );
        }
      } catch (e) {
        this.journal.append("log", { level: "warn", msg: `synthesis check failed: ${errMsg(e)}` });
      }
    }

    if (!reportMarkdown.trim()) {
      reportMarkdown = this.fallbackReport(tasks);
      summary = summary || "Synthesis unavailable; assembled a fallback report from task results.";
    }

    // Truthful terminal status: failed if the conductor produced no tasks, or
    // every task it produced failed/blocked.
    const cancelled = this.finishReason.includes("cancel");
    const anyDone = tasks.some((t) => t.status === "done");
    const noWork = this.taskCounter === 0;
    const allFailed = tasks.length > 0 && !anyDone;
    let status: "done" | "failed" | "cancelled" = "done";
    let reason = this.finishReason;
    if (cancelled) {
      status = "cancelled";
    } else if (noWork) {
      status = "failed";
      reason = "The conductor produced no tasks (it may have failed to respond). Check the activity log.";
    } else if (allFailed) {
      status = "failed";
      reason = `All ${tasks.length} task(s) failed or were blocked.`;
    }
    // Conversational closing bubble + the turn's commit lineage (for diff/revert).
    if (this.codeMode()) {
      await this.emitCodeCommit();
      this.narrateResult(summary || clip(reportMarkdown, 400));
    }

    await this.writeFinal(status, reason, reportMarkdown, summary || clip(reportMarkdown, 600));

    // Cross-run memory: real-directory runs leave a trace for the next swarm.
    if (!this.meta.sandbox && status !== "cancelled") {
      appendMemory(this.meta.cwd, {
        runId: this.meta.id,
        mission: this.meta.mission,
        finishedAt: Date.now(),
        status,
        summary: clip(summary || reportMarkdown, 600),
        keyDecisions: this.notes.filter((n) => n.kind === "decision").slice(-10).map((n) => n.text),
      });
    }
  }

  /**
   * Pre-digest task reports for a large run: group by role (digests stay
   * coherent), chunk to SYNTH_GROUP_SIZE, summarize every group with parallel
   * cheap-model calls, and hand the synthesizer the digests plus a pointer to
   * read_report for full text. Any group failure falls back to that group's
   * raw (clipped) report blocks — the synthesizer never sees a hole.
   */
  private async mapReduceReports(tasks: Task[]): Promise<string> {
    const byRole = new Map<string, Task[]>();
    for (const t of tasks) {
      const list = byRole.get(t.role) ?? [];
      list.push(t);
      byRole.set(t.role, list);
    }
    const groups: Task[][] = [];
    for (const list of byRole.values()) {
      for (let i = 0; i < list.length; i += SYNTH_GROUP_SIZE) groups.push(list.slice(i, i + SYNTH_GROUP_SIZE));
    }
    const model = this.cfg.cheapModel || this.meta.options.conductorModel;
    const digests = await Promise.all(
      groups.map(async (group, i) => {
        const ids = group.map((t) => t.id).join(", ");
        const raw = group.map(reportBlock).join("\n\n");
        try {
          const res = await this.chatClient(this.cfg, {
            model,
            priority: "high",
            messages: [
              {
                role: "user",
                content: `You are pre-digesting one group of task reports from a large agent-swarm run so the final synthesizer can integrate ALL of them without truncation.\n\nMISSION: ${this.meta.mission}\n\nCompress these ${group.length} ${group[0].role} task reports (group ${i + 1}/${groups.length}) into a dense digest of at most 500 words. PRESERVE: every distinct finding with its numbers, exact artifact paths, source URLs that anchor key claims, which task said what (cite task ids), and any disagreement between tasks. Drop process narration. Plain text only.\n\n${truncateMiddle(raw, 60_000, "chars")}`,
              },
            ],
            thinking: false,
            maxTokens: 2000,
            signal: AbortSignal.timeout(120_000),
          });
          this.onUsage(model, res.usage);
          const text = (res.content || "").trim();
          if (!text) throw new Error("empty digest");
          return `── group ${i + 1}/${groups.length} (${group[0].role}: ${ids})\n${text}`;
        } catch (e) {
          this.journal.append("log", { level: "warn", msg: `digest of group ${i + 1} failed (${errMsg(e)}) — using raw blocks` });
          return raw;
        }
      })
    );
    return (
      `(${tasks.length} tasks, pre-digested in ${groups.length} groups — full text of ANY task: read_report(task_id))\n\n` +
      digests.join("\n\n")
    );
  }

  private fallbackReport(tasks: Task[]): string {
    const lines = [`# ${this.meta.mission}`, ``, `_Run ${this.meta.id} — ${this.finishReason}_`, ``];
    // A forecast run's aggregate is the deliverable — it survives even when
    // the synthesizer doesn't.
    if (this.aggregates.size) lines.push(this.aggregates.size > 1 ? "## Forecasts" : "## Forecast", "", this.forecastBlocks(), "");
    // Even without a synthesizer, surface the cross-task essentials first.
    const facts = tasks.flatMap((t) => (t.keyFacts ?? []).map((f) => `- ${f} _(${t.id})_`));
    if (facts.length) lines.push(`## Key facts`, ...facts.slice(0, 60), "");
    for (const t of tasks) {
      lines.push(`## ${t.id} ${t.title} (${t.status})`);
      lines.push(t.report || t.error || "(no output)");
      if (t.artifacts.length) lines.push(`Artifacts: ${t.artifacts.join(", ")}`);
      lines.push("");
    }
    const sources = aggregateSources(tasks);
    if (sources.length) {
      lines.push(`## Sources`);
      for (const s of sources.slice(0, 100)) {
        lines.push(`${s.n}. [${s.title || s.url}](${s.url})${s.date ? ` (${s.date})` : ""}`);
      }
      if (sources.length > 100) lines.push(`…and ${sources.length - 100} more in the task reports.`);
    }
    return lines.join("\n");
  }

  private listArtifacts(): string[] {
    const dir = path.join(this.runDirPath, "artifacts");
    const out: string[] = [];
    const walk = (d: string, prefix: string) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(d, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.isDirectory()) walk(path.join(d, e.name), prefix + e.name + "/");
        else {
          let size = 0;
          try { size = fs.statSync(path.join(d, e.name)).size; } catch { /* race */ }
          out.push(`${prefix}${e.name} (${size}b)`);
        }
      }
    };
    walk(dir, "");
    return out;
  }
}

function inferRole(spec: TaskSpec): string {
  const s = (spec.title + " " + spec.objective).toLowerCase();
  if (/\b(test|verify|review|audit|check)\b/.test(s)) return "reviewer";
  if (/\b(research|investigate|find|search|gather)\b/.test(s)) return "researcher";
  if (/\b(write|draft|document|summary|report)\b/.test(s)) return "writer";
  if (/\b(data|csv|dataset|scrape|parse|clean)\b/.test(s)) return "data-wrangler";
  if (/\b(analy|compare|evaluate|benchmark)\b/.test(s)) return "analyst";
  if (/\b(code|implement|build|fix|refactor|api|function|component)\b/.test(s)) return "coder";
  return "generalist";
}

/** Code mode: the files a spawn spec declares its task owns (accepts files / owned_files / ownedFiles). */
function codeOwnedFiles(spec: TaskSpec & { owned_files?: unknown; ownedFiles?: unknown }): string[] | undefined {
  const raw = spec.files ?? spec.owned_files ?? spec.ownedFiles;
  if (!Array.isArray(raw)) return undefined;
  const files = raw.map((f) => String(f).trim()).filter(Boolean);
  return files.length ? files : undefined;
}

/** Code mode: the best-of-N ensemble size a spawn spec requests, clamped to [2, cap]. */
function codeEnsembleN(spec: TaskSpec, cap: number): number | undefined {
  const n = Number(spec.ensemble);
  if (!Number.isFinite(n) || n < 2) return undefined;
  return Math.min(Math.max(2, Math.round(n)), Math.max(2, cap));
}

function safeArgs(s: string): Record<string, unknown> | undefined {
  try {
    const v = JSON.parse(s);
    return v && typeof v === "object" ? v : undefined;
  } catch {
    return undefined;
  }
}
