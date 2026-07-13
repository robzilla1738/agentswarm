import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { PROVIDERS, ProviderId, isProviderId } from "./providers";
import { ModelPrice, ReasoningEffort } from "./types";
import { ensureDir, readJson, writeJson } from "./util";

export interface ProviderCred {
  apiKey?: string;
  baseUrl?: string;
}

export interface SwarmConfig {
  /** Active model provider; resolves apiKey/baseUrl below. */
  provider: ProviderId;
  /** Per-provider credentials — switching providers never loses keys. */
  providers: Partial<Record<ProviderId, ProviderCred>>;
  /** Resolved at load time from `providers[provider]` (+ env overrides). */
  apiKey: string;
  baseUrl: string;
  model: string;
  conductorModel: string;
  /** Tiered models for spawn specs (model:"cheap"/"strong"); "" = use `model`. */
  cheapModel: string;
  strongModel: string;
  /**
   * Per-role model overrides: map a role name (researcher, coder, analyst,
   * writer, reviewer, forecaster, generalist) to a specific model id. Checked
   * BEFORE the tier-based resolution so a role override wins even when the
   * conductor also set a tier. Empty/absent = fall through to tier/default.
   * Example: { "coder": "anthropic/claude-sonnet-4.6", "researcher": "deepseek-v4-flash" }
   */
  modelForRole?: Record<string, string>;
  maxWorkers: number;
  maxStepsPerTask: number;
  maxTasks: number;
  maxTokensPerRun: number;
  verification: "off" | "normal" | "strict";
  /** Max worker attempts per task (verification failures and errors trigger retries). */
  verifyMaxAttempts: number;
  thinking: boolean;
  reasoningEffort: ReasoningEffort;
  safeMode: boolean;
  tinyfishApiKey: string;
  /** Web search engines: auto = DDG + Bing + TinyFish + context.dev (if keyed) merged; ddg = free engines only. */
  searchBackend: "auto" | "tinyfish" | "contextdev" | "ddg";
  firecrawlApiKey: string;
  contextdevApiKey: string;
  deepcrawlApiKey: string;
  /** Custom crawler endpoint (POST {base}/crawl). Required for the deepcrawl backend. */
  deepcrawlBaseUrl: string;
  /** Crawl/scrape backend for crawl_site + fetch_url upgrades: auto = first configured (Firecrawl → context.dev → deepcrawl). */
  crawlBackend: "auto" | "firecrawl" | "contextdev" | "deepcrawl" | "off";
  /** FRED (St. Louis Fed) key for the time_series tool — free at fred.stlouisfed.org. */
  fredApiKey: string;
  /** Metaculus API token for market_odds — free with an account (their API requires auth). */
  metaculusApiKey: string;
  /** The Odds API key (the-odds-api.com, free tier) — adds sportsbook consensus to market_odds. */
  oddsApiKey: string;
  /** BLS key (free) for time_series source "bls" — without it the throttled keyless v1 is used. */
  blsApiKey: string;
  /** EIA energy-data key (free) for time_series source "eia". Degrades to keyless Yahoo futures. */
  eiaApiKey: string;
  /** Forecast mode: independent forecaster panel size. */
  forecastPanelSize: number;
  /** Forecast mode: extremization exponent for the geometric-mean-of-odds aggregate. */
  forecastExtremizeK: number;
  /** Forecast mode: engine-run inverted-framing probe joins the panel (de-biases affirmative framing). */
  forecastCoherenceProbe: boolean;
  /**
   * Forecast mode: run the grounded scenario simulation (forward Monte Carlo
   * over the sub-forecasts/markets/base-rates) as a cross-check. Auto-runs on
   * decomposed questions regardless; this forces it on single questions too.
   * `--simulate` overrides per run.
   */
  forecastSimulate: boolean;
  /**
   * Forecast mode: base weight of the mechanical market anchor — the engine
   * blends the panel aggregate toward a verified matching market price in
   * log-odds space, scaled by the market's liquidity. 0 disables anchoring.
   * Re-fit from the resolved ledger once it holds 20+ anchored resolutions.
   */
  forecastMarketWeight: number;
  /**
   * Forecast mode: base weight of the sportsbook-line anchor for sports facets
   * (total/margin numerics, winner mc). A sharp closing line is the strongest
   * public predictor of a game, so it earns more pull than the generic market
   * weight. Re-fit from the resolved record once 20+ sports facets resolve.
   */
  forecastSportsMarketWeight: number;
  /**
   * Forecast mode: let an open-ended question decompose into several
   * independently-resolvable sub-forecasts (each its own panel + ledger entry).
   * A clean single question still resolves to one. `--single` overrides per run.
   */
  forecastDecompose: boolean;
  /** Forecast mode: cap on sub-forecasts a decomposed question fans out into. */
  forecastMaxSubQuestions: number;
  /**
   * Code mode: run the engine green-gate (build → typecheck → test) once before
   * synthesis; on RED the conductor gets one round to fix it. `--no-gate` per run.
   */
  codeGreenGate: boolean;
  /**
   * Code mode: after the incremental green-gate converges, run ONE authoritative
   * build from cleared caches before shipping. Catches an error a warm
   * incremental cache masked, and — just as important — leaves the delivered tree
   * with a clean, reproducible cache instead of a poisoned one (a stale `.next` /
   * `tsconfig.tsbuildinfo`) that fails the operator's first build. On by default;
   * exhaustive builds always run it regardless of this flag.
   */
  codeCleanGate: boolean;
  /**
   * Code mode: engine commits the tree on every passing verify (commit-on-green)
   * so an interrupted run resumes from a compiling commit. On the operator's real
   * directory it branches `swarm/<runid>` and refuses if the tree is dirty.
   * `--no-commit` per run.
   */
  codeAutoCommit: boolean;
  /** Code mode: max conductor fix rounds the pre-synthesis green-gate will drive before giving up. */
  codeGateMaxRounds: number;
  /**
   * Code mode: author a failing spec test-suite from the acceptance criteria
   * before implementation (TDD), and refuse a green-gate that ran 0 tests when
   * criteria exist. The single biggest quality lever — turns the green-gate into
   * a real oracle instead of "it compiles".
   */
  codeTdd: boolean;
  /**
   * Code mode: pin an engine-owned BuildPlan (module/file partition + interface
   * contracts) before the conductor's first turn, and write a DESIGN.md artifact.
   */
  codeDesign: boolean;
  /** Code mode: build a deterministic repo symbol-map and inject it into every worker so edits respect existing structure. */
  codeRepoMap: boolean;
  /** Code mode: token budget for the injected repo map (truncated hard to fit). */
  codeRepoMapMaxTokens: number;
  /** Code mode: run a blind adversarial diff-review / spec-conformance critic after the tree is green. */
  codeReview: boolean;
  /** Code mode: max conductor rounds the diff-review critic will drive to close findings. */
  codeReviewMaxRounds: number;
  /** Code mode: max rounds the completeness / parity critic will drive to build missing scope (judges the green tree against the FULL mission). Exhaustive builds scale this up automatically. */
  codeCompletenessMaxRounds: number;
  /** Code mode: allow the conductor to request a best-of-N solution ensemble (isolated worktree attempts, judged by the gate) for hard tasks. */
  codeEnsemble: boolean;
  /** Code mode: max attempts in a best-of-N ensemble task. */
  codeEnsembleN: number;
  /** Code mode: persist confirmed commands / conventions / flaky tests per repo across runs and reuse them to bootstrap the next run. */
  codeRepoFacts: boolean;
  /**
   * Code mode: before scoping a build, RESEARCH the real target (web search +
   * crawl the named product/domain) and distill a grounded ProductSpec, then
   * derive the acceptance checklist + BuildPlan from researched facts instead of
   * the model's memory. The single biggest lever against "missing details / not
   * close" on clone/parity asks. Self-contained utilities skip it via triage.
   */
  codeResearch: boolean;
  /** Code mode: max web queries the research phase fans out (deep search each). */
  codeResearchMaxQueries: number;
  /** Code mode: max pages crawled per canonical reference URL during research. */
  codeResearchMaxPages: number;
  /** Code mode: max spec-critique refinement rounds (find what the spec is missing, re-distill). */
  codeResearchCritiqueRounds: number;
  /**
   * Code mode: for web/UI builds, after the tree is green, render the built app in
   * a headless browser, compare it to the design reference (visually when a vision
   * model is configured, else structurally), and drive the primary controls to
   * catch dead/broken ones. Degrades gracefully (skips when no browser / non-UI /
   * remote sandbox). The fix for "UI not close" and dead buttons.
   */
  codeVisual: boolean;
  /** Code mode: vision-capable model for visual comparison, as "provider:model" or a bare model on the active provider. Empty → structural+functional only. */
  visionModel: string;
  /** Code mode: wall-clock cap (ms) for one visual pass (server start + render + compare), so a stuck dev server can't hang the run. */
  codeVisualTimeoutMs: number;
  /** Code mode: max rounds the visual/functional parity pass will drive fixes (exhaustive scales up automatically). */
  codeVisualMaxRounds: number;
  /**
   * Where isolated runs execute. Default "host": the run's private workspace
   * directory on this machine — works out of the box, no Docker or cloud
   * account needed. "auto" opts into auto-detection: configured cloud
   * sandboxes (E2B → Modal → Vercel), then a local container daemon, then
   * the host.
   */
  sandboxRuntime: "auto" | "host" | "docker" | "e2b" | "modal" | "vercel";
  /** Container image for docker/modal sandboxes. */
  sandboxImage: string;
  e2bApiKey: string;
  e2bTemplate: string;
  modalTokenId: string;
  modalTokenSecret: string;
  vercelToken: string;
  vercelTeamId: string;
  vercelProjectId: string;
  /** Global cap on concurrent streaming model calls per provider endpoint. */
  maxConcurrentCalls: number;
  requestTimeoutMs: number;
  idleTimeoutMs: number;
  /** Wall-clock cap per worker attempt; a hung shell or stalled page fetch fails the attempt cleanly and the task retries. */
  taskTimeoutMs: number;
  /**
   * Cost-based approval gate: if the estimated cost of the first wave's tasks
   * exceeds this threshold (in USD), the run pauses for operator approval
   * before proceeding. 0 = off (always proceed autonomously). Set to e.g. 1.0
   * to require approval before spending more than $1 on the first wave.
   */
  costApprovalThreshold: number;
  /** Per-agent context size (est. tokens) that triggers compaction. */
  contextTokenLimit: number;
  maxToolResultChars: number;
  hubPort: number;
  uiPort: number;
  pricing: Record<string, ModelPrice>;
  /**
   * Known model context windows (tokens). Caps the compaction/trim threshold
   * per model so a small-window model never overflows its prompt; edit
   * config.json to teach the engine about new models.
   */
  contextWindows: Record<string, number>;
}

export const DEFAULT_PRICING: Record<string, ModelPrice> = {
  // $ per 1M tokens (June 2026, api-docs.deepseek.com/quick_start/pricing)
  "deepseek-v4-flash": { inMiss: 0.14, inHit: 0.0028, out: 0.28 },
  "deepseek-v4-pro": { inMiss: 0.435, inHit: 0.003625, out: 0.87 },
  // Deprecated aliases (map to v4-flash modes until 2026-07-24)
  "deepseek-chat": { inMiss: 0.14, inHit: 0.0028, out: 0.28 },
  "deepseek-reasoner": { inMiss: 0.14, inHit: 0.0028, out: 0.28 },
  // Approximate list prices for other providers — unknown models cost $0 in
  // the UI rather than guessing.
  "gpt-5.1": { inMiss: 1.25, inHit: 0.125, out: 10 },
  "gpt-5.1-mini": { inMiss: 0.25, inHit: 0.025, out: 2 },
  "claude-sonnet-4-6": { inMiss: 3, inHit: 0.3, out: 15 },
  "claude-haiku-4-5": { inMiss: 1, inHit: 0.1, out: 5 },
  "MiniMax-M2.1": { inMiss: 0.3, inHit: 0.03, out: 1.2 },
  "MiniMax-M2": { inMiss: 0.3, inHit: 0.03, out: 1.2 },
};

export const DEFAULT_WINDOWS: Record<string, number> = {
  // tokens (June 2026 published limits; conservative where ranges exist)
  "deepseek-v4-flash": 128_000,
  "deepseek-v4-pro": 128_000,
  "deepseek-chat": 128_000,
  "deepseek-reasoner": 128_000,
  "gpt-5.1": 272_000,
  "gpt-5.1-mini": 272_000,
  "claude-opus-4-8": 200_000,
  "claude-sonnet-4-6": 200_000,
  "claude-haiku-4-5": 200_000,
  "MiniMax-M2.1": 192_000,
  "MiniMax-M2": 192_000,
};

export const DEFAULTS: SwarmConfig = {
  provider: "deepseek",
  providers: {},
  apiKey: "",
  baseUrl: PROVIDERS.deepseek.baseUrl,
  model: "deepseek-v4-flash",
  conductorModel: "deepseek-v4-flash",
  cheapModel: "",
  strongModel: "",
  maxWorkers: 6,
  maxStepsPerTask: 30,
  maxTasks: 200,
  maxTokensPerRun: 12_000_000,
  verification: "normal",
  verifyMaxAttempts: 2,
  thinking: true,
  reasoningEffort: "high",
  safeMode: true,
  tinyfishApiKey: "",
  searchBackend: "auto",
  firecrawlApiKey: "",
  contextdevApiKey: "",
  deepcrawlApiKey: "",
  deepcrawlBaseUrl: "",
  crawlBackend: "auto",
  fredApiKey: "",
  metaculusApiKey: "",
  oddsApiKey: "",
  blsApiKey: "",
  eiaApiKey: "",
  forecastPanelSize: 5,
  forecastExtremizeK: 2.5,
  forecastCoherenceProbe: true,
  forecastSimulate: false,
  forecastMarketWeight: 0.4,
  forecastSportsMarketWeight: 0.75,
  forecastDecompose: true,
  forecastMaxSubQuestions: 6,
  codeGreenGate: true,
  codeCleanGate: true,
  codeAutoCommit: true,
  codeGateMaxRounds: 2,
  codeTdd: true,
  codeDesign: true,
  codeRepoMap: true,
  codeRepoMapMaxTokens: 6000,
  codeReview: true,
  codeReviewMaxRounds: 2,
  // The completeness/parity critic round budget for standard builds. Code mode
  // now defaults to "exhaustive" (codeAmbition()), which auto-scales this to ≥2
  // rounds regardless; an explicit --depth standard run still gets real parity
  // passes off this value. Prototype gets 0 (codeCompletenessRounds()).
  codeCompletenessMaxRounds: 2,
  codeEnsemble: true,
  codeEnsembleN: 3,
  codeRepoFacts: true,
  codeResearch: true,
  codeResearchMaxQueries: 6,
  codeResearchMaxPages: 8,
  codeResearchCritiqueRounds: 1,
  codeVisual: true,
  visionModel: "",
  codeVisualTimeoutMs: 120_000,
  codeVisualMaxRounds: 1,
  sandboxRuntime: "host",
  sandboxImage: "node:22-bookworm",
  e2bApiKey: "",
  e2bTemplate: "base",
  modalTokenId: "",
  modalTokenSecret: "",
  vercelToken: "",
  vercelTeamId: "",
  vercelProjectId: "",
  maxConcurrentCalls: 16,
  requestTimeoutMs: 900_000,
  idleTimeoutMs: 180_000,
  taskTimeoutMs: 1_200_000,
  costApprovalThreshold: 0,
  contextTokenLimit: 120_000,
  maxToolResultChars: 50_000,
  hubPort: 7777,
  uiPort: 7780,
  pricing: DEFAULT_PRICING,
  contextWindows: DEFAULT_WINDOWS,
};

/**
 * Effective compaction/trim threshold for a model: the configured limit,
 * hard-capped by the model's known context window (15% headroom for output
 * and estimation error). Models we don't know keep the configured limit.
 */
export function contextLimitFor(cfg: SwarmConfig, model: string): number {
  const win = cfg.contextWindows[model];
  return win ? Math.min(cfg.contextTokenLimit, Math.floor(win * 0.85)) : cfg.contextTokenLimit;
}

/**
 * Env vars that must never leak into agent shell commands when they execute
 * directly on the host: every provider key env plus the search/sandbox
 * credentials the engine itself understands.
 */
export const SECRET_ENV_KEYS: string[] = [
  ...new Set([
    ...Object.values(PROVIDERS)
      .map((p) => p.keyEnv)
      .filter((k): k is string => Boolean(k)),
    "TINYFISH_API_KEY",
    "FIRECRAWL_API_KEY",
    "CONTEXT_DEV_API_KEY",
    "DEEPCRAWL_API_KEY",
    "FRED_API_KEY",
    "METACULUS_API_KEY",
    "ODDS_API_KEY",
    "BLS_API_KEY",
    "EIA_API_KEY",
    "E2B_API_KEY",
    "MODAL_TOKEN_ID",
    "MODAL_TOKEN_SECRET",
    "VERCEL_SANDBOX_TOKEN",
  ]),
];

/**
 * Pattern that catches env vars whose names follow common secret-naming
 * conventions. Applied in addition to the explicit SECRET_ENV_KEYS list so
 * operator-set credentials the engine doesn't know about (e.g.
 * STRIPE_SECRET_KEY, AWS_SECRET_ACCESS_KEY, GITHUB_TOKEN, PG_PASSWORD) are
 * scrubbed from agent shell commands on the host runtime.
 *
 * Matches at `_` or string boundaries so KEYBOARD_LAYOUT and KEYSTORE_PATH
 * don't trigger while API_KEY and SECRET_KEY do.
 */
export const SECRET_ENV_PATTERN = /(?:^|_)(KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASS|CREDENTIAL|PRIVATE|AUTH|COOKIE)(?:_|$)/i;

/**
 * Additional env vars to scrub, set by the operator via the
 * AGENTSWARM_SCRUB_ENV env var (comma-separated). For credentials whose names
 * don't match the pattern (e.g. DATABASE_URL, CONNECTION_STRING).
 */
export const EXTRA_SCRUB_ENV = (() => {
  const raw = process.env.AGENTSWARM_SCRUB_ENV ?? "";
  return raw.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
})();

/**
 * Remove secret env vars from a copy of the environment before spawning agent
 * shell commands on the host. Scrubs:
 *  - Every var in SECRET_ENV_KEYS (engine-known credentials)
 *  - Every var whose name matches SECRET_ENV_PATTERN (common secret naming)
 *  - Every var the operator listed in AGENTSWARM_SCRUB_ENV
 *
 * The agent runs with the operator's permissions; without this, a `curl` or
 * `env` command exfiltrates every credential in the host environment.
 */
export function scrubSecretEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    const upper = k.toUpperCase();
    if (SECRET_ENV_KEYS.includes(upper)) continue;
    if (SECRET_ENV_PATTERN.test(upper)) continue;
    if (EXTRA_SCRUB_ENV.includes(upper)) continue;
    out[k] = v;
  }
  return out;
}

export function home(): string {
  return process.env.AGENTSWARM_HOME || path.join(os.homedir(), ".agentswarm");
}

export function runsDir(): string {
  return path.join(home(), "runs");
}

export function runDir(id: string): string {
  return path.join(runsDir(), id);
}

export function sessionsDir(): string {
  return path.join(home(), "sessions");
}

export function sessionDir(id: string): string {
  return path.join(sessionsDir(), id);
}

export function configPath(): string {
  return path.join(home(), "config.json");
}

type RawConfig = Partial<SwarmConfig> & { providers?: Partial<Record<ProviderId, ProviderCred>> };

/**
 * Migrate a pre-provider config file in place: flat apiKey/baseUrl belonged
 * to DeepSeek (the only provider that existed).
 */
function migrate(file: RawConfig): RawConfig {
  const out = { ...file, providers: { ...(file.providers || {}) } };
  if ((file.apiKey || file.baseUrl) && !out.providers.deepseek) {
    out.providers.deepseek = {
      ...(file.apiKey ? { apiKey: file.apiKey } : {}),
      ...(file.baseUrl && file.baseUrl !== PROVIDERS.deepseek.baseUrl ? { baseUrl: file.baseUrl } : {}),
    };
  }
  return out;
}

export function loadConfig(): SwarmConfig {
  const file = migrate(readJson<RawConfig>(configPath(), {}));
  const provider: ProviderId = isProviderId(file.provider) ? file.provider : "deepseek";
  const info = PROVIDERS[provider];
  const cred = file.providers?.[provider] || {};

  const cfg: SwarmConfig = {
    ...DEFAULTS,
    ...file,
    provider,
    providers: file.providers || {},
    pricing: { ...DEFAULT_PRICING, ...(file.pricing || {}) },
    contextWindows: { ...DEFAULT_WINDOWS, ...(file.contextWindows || {}) },
    apiKey: cred.apiKey || "",
    baseUrl: cred.baseUrl || info.baseUrl,
  };
  // When the config file doesn't pin a model, default to the ACTIVE PROVIDER's
  // default — NOT the global DEFAULTS (which is a DeepSeek id). Otherwise
  // switching provider (e.g. to a local one, whose default is "" → auto-picked
  // at launch from what the server has loaded) would silently keep a stale model
  // from another provider and 404 every call. An explicit `model` in the file is
  // always honored. (cheapModel/strongModel legitimately clear to "" — they mean
  // "use `model`".)
  if (!file.model) cfg.model = info.defaultModel;
  if (!file.conductorModel) cfg.conductorModel = cfg.model;
  // Env overrides: provider-specific key env, plus legacy DEEPSEEK_API_KEY.
  if (info.keyEnv && process.env[info.keyEnv]) cfg.apiKey = process.env[info.keyEnv]!;
  if (process.env.TINYFISH_API_KEY) cfg.tinyfishApiKey = process.env.TINYFISH_API_KEY;
  if (process.env.FIRECRAWL_API_KEY) cfg.firecrawlApiKey = process.env.FIRECRAWL_API_KEY;
  if (process.env.CONTEXT_DEV_API_KEY) cfg.contextdevApiKey = process.env.CONTEXT_DEV_API_KEY;
  if (process.env.DEEPCRAWL_API_KEY) cfg.deepcrawlApiKey = process.env.DEEPCRAWL_API_KEY;
  if (process.env.DEEPCRAWL_BASE_URL) cfg.deepcrawlBaseUrl = process.env.DEEPCRAWL_BASE_URL;
  if (process.env.FRED_API_KEY) cfg.fredApiKey = process.env.FRED_API_KEY;
  if (process.env.METACULUS_API_KEY) cfg.metaculusApiKey = process.env.METACULUS_API_KEY;
  if (process.env.ODDS_API_KEY) cfg.oddsApiKey = process.env.ODDS_API_KEY;
  if (process.env.BLS_API_KEY) cfg.blsApiKey = process.env.BLS_API_KEY;
  if (process.env.EIA_API_KEY) cfg.eiaApiKey = process.env.EIA_API_KEY;
  if (process.env.E2B_API_KEY) cfg.e2bApiKey = process.env.E2B_API_KEY;
  if (process.env.MODAL_TOKEN_ID) cfg.modalTokenId = process.env.MODAL_TOKEN_ID;
  if (process.env.MODAL_TOKEN_SECRET) cfg.modalTokenSecret = process.env.MODAL_TOKEN_SECRET;
  if (process.env.VERCEL_SANDBOX_TOKEN) cfg.vercelToken = process.env.VERCEL_SANDBOX_TOKEN;
  if (process.env.SWARM_HUB_PORT) cfg.hubPort = Number(process.env.SWARM_HUB_PORT) || cfg.hubPort;
  return cfg;
}

export function saveConfig(patch: Partial<SwarmConfig> & { providers?: Partial<Record<ProviderId, ProviderCred>> }): SwarmConfig {
  ensureDir(home());
  const current = migrate(readJson<RawConfig>(configPath(), {}));
  const next: RawConfig = { ...current, ...patch };

  // Per-provider creds deep-merge so saving one provider's key keeps the rest.
  if (patch.providers) {
    next.providers = { ...(current.providers || {}) };
    for (const [id, cred] of Object.entries(patch.providers)) {
      if (!isProviderId(id) || !cred) continue;
      next.providers[id] = { ...(next.providers[id] || {}), ...cred };
    }
  }

  // Legacy flat fields (CLI `swarm config set apiKey/baseUrl`) target the
  // active provider rather than a dead top-level slot.
  const active: ProviderId = isProviderId(next.provider) ? next.provider : "deepseek";
  for (const k of ["apiKey", "baseUrl"] as const) {
    if (patch[k] !== undefined) {
      next.providers = next.providers || {};
      next.providers[active] = { ...(next.providers[active] || {}), [k]: patch[k] };
      delete (next as any)[k];
    }
  }

  writeJson(configPath(), next, 0o600);
  try {
    fs.chmodSync(configPath(), 0o600);
  } catch {
    /* best effort */
  }
  // Warn the operator when a key is written to the plaintext config file:
  // backups, sync tools, or shared filesystems expose it. Env vars
  // (DEEPSEEK_API_KEY, etc.) are the keyless-on-disk alternative and already
  // work — they override the config at load time without writing to disk.
  if (patch.providers || patch.apiKey !== undefined) {
    const hasKey = Object.values(next.providers ?? {}).some((p) => p?.apiKey);
    if (hasKey) {
      process.stderr.write(
        "agentswarm: API key saved to " + configPath() + " (mode 0600). " +
        "For a keyless-on-disk setup, unset it here and export DEEPSEEK_API_KEY (or your provider's env var) instead.\n"
      );
    }
  }
  return loadConfig();
}

/**
 * Config keys whose values must never print in cleartext — CLI output ends up
 * in terminal scrollback and pasted bug reports. `providers` holds nested
 * per-provider apiKeys, so it counts too. Single source of truth for the CLI
 * masking sites (the hub's publicConfig is a strict allowlist already).
 */
export function isSecretConfigKey(key: string): boolean {
  return /apikey|token|secret/i.test(key) || key === "providers";
}

export function maskKey(key: string): string {
  if (!key) return "";
  if (key.length <= 9) return key[0] + "…";
  return key.slice(0, 5) + "…" + key.slice(-4);
}

/** Settable via `swarm config set <key> <value>` and the UI settings page. */
export const SETTABLE_KEYS: (keyof SwarmConfig)[] = [
  "provider",
  "apiKey",
  "baseUrl",
  "model",
  "conductorModel",
  "cheapModel",
  "strongModel",
  "modelForRole",
  "maxWorkers",
  "maxStepsPerTask",
  "maxTasks",
  "maxTokensPerRun",
  "verification",
  "verifyMaxAttempts",
  "thinking",
  "reasoningEffort",
  "safeMode",
  "tinyfishApiKey",
  "searchBackend",
  "firecrawlApiKey",
  "contextdevApiKey",
  "deepcrawlApiKey",
  "deepcrawlBaseUrl",
  "crawlBackend",
  "fredApiKey",
  "metaculusApiKey",
  "oddsApiKey",
  "blsApiKey",
  "eiaApiKey",
  "forecastPanelSize",
  "forecastExtremizeK",
  "forecastCoherenceProbe",
  "forecastSimulate",
  "forecastMarketWeight",
  "forecastSportsMarketWeight",
  "forecastDecompose",
  "forecastMaxSubQuestions",
  "codeGreenGate",
  "codeCleanGate",
  "codeAutoCommit",
  "codeGateMaxRounds",
  "codeTdd",
  "codeDesign",
  "codeRepoMap",
  "codeRepoMapMaxTokens",
  "codeReview",
  "codeReviewMaxRounds",
  "codeCompletenessMaxRounds",
  "codeEnsemble",
  "codeEnsembleN",
  "codeRepoFacts",
  "codeResearch",
  "codeResearchMaxQueries",
  "codeResearchMaxPages",
  "codeResearchCritiqueRounds",
  "codeVisual",
  "visionModel",
  "codeVisualTimeoutMs",
  "codeVisualMaxRounds",
  "maxToolResultChars",
  "sandboxRuntime",
  "sandboxImage",
  "e2bApiKey",
  "e2bTemplate",
  "modalTokenId",
  "modalTokenSecret",
  "vercelToken",
  "vercelTeamId",
  "vercelProjectId",
  "maxConcurrentCalls",
  "taskTimeoutMs",
  "costApprovalThreshold",
  "contextTokenLimit",
  "hubPort",
  "uiPort",
];

/** Allowed ranges for numeric settings (values are clamped, not rejected). */
const NUM_RANGES: Partial<Record<keyof SwarmConfig, [number, number]>> = {
  maxWorkers: [1, 256],
  maxConcurrentCalls: [1, 256],
  maxStepsPerTask: [3, 200],
  maxTasks: [1, 1000],
  verifyMaxAttempts: [1, 5],
  maxTokensPerRun: [50_000, 2_000_000_000],
  taskTimeoutMs: [60_000, 86_400_000],
  costApprovalThreshold: [0, 1_000],
  contextTokenLimit: [8_000, 900_000],
  maxToolResultChars: [4_000, 500_000],
  forecastPanelSize: [3, 11],
  forecastMaxSubQuestions: [1, 8],
  codeGateMaxRounds: [1, 4],
  codeReviewMaxRounds: [0, 4],
  codeCompletenessMaxRounds: [0, 4],
  codeEnsembleN: [2, 6],
  codeResearchMaxQueries: [0, 12],
  codeResearchMaxPages: [0, 20],
  codeResearchCritiqueRounds: [0, 3],
  codeVisualTimeoutMs: [30_000, 600_000],
  codeVisualMaxRounds: [0, 3],
  codeRepoMapMaxTokens: [1000, 40_000],
  hubPort: [0, 65535],
  uiPort: [0, 65535],
};

/** Like NUM_RANGES, but the value keeps its fraction (extremization exponents are not integers). */
const FLOAT_RANGES: Partial<Record<keyof SwarmConfig, [number, number]>> = {
  forecastExtremizeK: [1, 4],
  forecastMarketWeight: [0, 1],
  forecastSportsMarketWeight: [0, 1],
};

const ENUMS: Partial<Record<keyof SwarmConfig, string[]>> = {
  verification: ["off", "normal", "strict"],
  reasoningEffort: ["low", "medium", "high", "max"],
  searchBackend: ["auto", "tinyfish", "contextdev", "ddg"],
  crawlBackend: ["auto", "firecrawl", "contextdev", "deepcrawl", "off"],
  sandboxRuntime: ["auto", "host", "docker", "e2b", "modal", "vercel"],
  provider: Object.keys(PROVIDERS),
};

/**
 * Validate + normalize one settable config value (from the CLI or the hub's
 * JSON body). Throws with a human message on invalid input — never lets NaN
 * or a bad enum reach config.json, where it would poison every later run.
 */
export function coerceConfigValue(key: keyof SwarmConfig, raw: unknown): unknown {
  const range = NUM_RANGES[key];
  if (range) {
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new Error(`${key} must be a number`);
    return Math.min(range[1], Math.max(range[0], Math.round(n)));
  }
  const floatRange = FLOAT_RANGES[key];
  if (floatRange) {
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new Error(`${key} must be a number`);
    return Math.min(floatRange[1], Math.max(floatRange[0], n));
  }
  if (
    key === "thinking" ||
    key === "safeMode" ||
    key === "forecastCoherenceProbe" ||
    key === "forecastSimulate" ||
    key === "forecastDecompose" ||
    key === "codeGreenGate" ||
    key === "codeCleanGate" ||
    key === "codeAutoCommit" ||
    key === "codeTdd" ||
    key === "codeDesign" ||
    key === "codeRepoMap" ||
    key === "codeReview" ||
    key === "codeEnsemble" ||
    key === "codeRepoFacts" ||
    key === "codeResearch" ||
    key === "codeVisual"
  ) {
    if (typeof raw === "boolean") return raw;
    return raw === "true" || raw === "1" || raw === "on";
  }
  const allowed = ENUMS[key];
  if (allowed) {
    const v = String(raw);
    if (!allowed.includes(v)) throw new Error(`${key} must be one of: ${allowed.join(" | ")}`);
    return v;
  }
  // Secrets, URLs, model names: strip stray whitespace/newlines from pastes.
  return String(raw).trim();
}

/**
 * Resolve the configured vision model into a usable {cfg, model}, or null when
 * unset/unresolvable (the caller then degrades to structural + functional
 * checking — never an error). `visionModel` is "provider:model" (use that
 * provider's stored creds + base URL) or a bare model id (use the ACTIVE
 * provider, only if it is vision-capable). A keyless local VLM must use the
 * explicit "lmstudio:llava" / "ollama:llava" form.
 */
export function resolveVisionModel(cfg: SwarmConfig): { cfg: SwarmConfig; model: string } | null {
  const raw = (cfg.visionModel || "").trim();
  if (!raw) return null;
  const colon = raw.indexOf(":");
  if (colon < 0) {
    // Bare model on the active provider — only if that provider can see.
    const info = PROVIDERS[cfg.provider];
    if (!info?.vision) return null;
    if (info.keyRequired && !cfg.apiKey) return null;
    return { cfg: { ...cfg, model: raw }, model: raw };
  }
  const provider = raw.slice(0, colon).trim();
  const model = raw.slice(colon + 1).trim();
  if (!isProviderId(provider) || !model) return null;
  const info = PROVIDERS[provider];
  const cred = cfg.providers[provider] || {};
  const envKey = info.keyEnv ? process.env[info.keyEnv] : undefined;
  const apiKey = cred.apiKey || envKey || "";
  if (info.keyRequired && !apiKey) return null;
  const baseUrl = cred.baseUrl || info.baseUrl;
  return { cfg: { ...cfg, provider, apiKey, baseUrl, model }, model };
}
