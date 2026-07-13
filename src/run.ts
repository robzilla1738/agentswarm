import { spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { SwarmConfig, runDir, runsDir } from "./config";
import { listModels, providerOf } from "./deepseek";
import { Executor } from "./executor";
import { Journal, TailState, eventsFile, readEvents, readNewEvents } from "./journal";
import { resolveSandboxKind } from "./sandbox";
import { RunState } from "./state";
import { RunMeta, RunOptions, RunSummary } from "./types";
import { ensureDir, errMsg, rid, writeJson } from "./util";

export interface CreateRunInput {
  mission: string;
  cwd: string;
  sandbox: boolean;
  options: RunOptions;
  /** Set when this run is a turn of a code-chat session. */
  sessionId?: string;
  /** The prior turn's run id (for context inheritance). */
  parentRunId?: string;
}

export function optionsFromConfig(cfg: SwarmConfig, overrides: Partial<RunOptions> = {}): RunOptions {
  return {
    model: cfg.model,
    conductorModel: cfg.conductorModel,
    maxWorkers: cfg.maxWorkers,
    maxStepsPerTask: cfg.maxStepsPerTask,
    maxTasks: cfg.maxTasks,
    maxTokens: cfg.maxTokensPerRun,
    taskTimeoutMs: cfg.taskTimeoutMs,
    panelSize: cfg.forecastPanelSize,
    verification: cfg.verification,
    thinking: cfg.thinking,
    reasoningEffort: cfg.reasoningEffort,
    safeMode: cfg.safeMode,
    // Resolved at launch so the run is reproducible across resume even if
    // the operator later changes the default.
    sandboxRuntime: resolveSandboxKind(cfg),
    ...overrides,
  };
}

/**
 * The model ids a NEW run should launch with — resolved once at creation so the
 * run is reproducible across resume. For a LOCAL provider with no model
 * configured (LM Studio / custom / a fresh Ollama ship no default), this
 * auto-picks the first model the server reports, so a keyless local setup just
 * works instead of launching a `model:""` run that 404s on every call. Cloud
 * providers — and any case where a model is already set — skip the lookup, so
 * there is zero added latency on the common path.
 */
export async function resolveRunModels(
  cfg: SwarmConfig,
  overrides: Partial<RunOptions> = {}
): Promise<{ model: string; conductorModel: string }> {
  let model = overrides.model || cfg.model;
  const provider = providerOf(cfg);
  if (provider.local && !model) {
    let models: string[] = [];
    try {
      models = await listModels(cfg);
    } catch (e) {
      throw new Error(
        `Could not reach ${provider.label} at ${cfg.baseUrl} to auto-pick a model: ${errMsg(e)}. ` +
          `Start the server, or set a model: swarm config set model <id>`
      );
    }
    if (!models.length) {
      throw new Error(
        `No model is loaded on ${provider.label} (${cfg.baseUrl}). ` +
          `Load/pull a model, or set one explicitly: swarm config set model <id>`
      );
    }
    // Prefer a chat/instruct model — never auto-pick a text-embedding model,
    // which can't drive the agent loop. Fall back to the first model if every
    // one looks like an embedding model.
    const usable = models.filter((m) => !/embed/i.test(m));
    model = usable[0] || models[0];
  }
  const conductorModel = overrides.conductorModel || cfg.conductorModel || model;
  return { model, conductorModel };
}

/** `optionsFromConfig` with the local-provider model auto-pick applied (async). */
export async function resolvedOptions(cfg: SwarmConfig, overrides: Partial<RunOptions> = {}): Promise<RunOptions> {
  const { model, conductorModel } = await resolveRunModels(cfg, overrides);
  return optionsFromConfig(cfg, { ...overrides, model, conductorModel });
}

export function createRun(input: CreateRunInput): RunMeta {
  const id = rid("run");
  const dir = runDir(id);
  let cwd = path.resolve(input.cwd);
  if (input.sandbox) {
    // Isolated working directory inside the run folder.
    cwd = path.join(dir, "workspace");
    ensureDir(cwd);
  }
  const meta: RunMeta = {
    id,
    mission: input.mission,
    createdAt: Date.now(),
    cwd,
    sandbox: input.sandbox,
    options: input.options,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
  };
  ensureDir(dir);
  ensureDir(path.join(dir, "artifacts"));
  writeJson(path.join(dir, "meta.json"), meta);
  return meta;
}

export function metaPath(id: string): string {
  return path.join(runDir(id), "meta.json");
}

export function loadMeta(id: string): RunMeta | null {
  try {
    return JSON.parse(fs.readFileSync(metaPath(id), "utf8")) as RunMeta;
  } catch {
    return null;
  }
}

/** Execute a run to completion in this process. */
export async function executeRun(cfg: SwarmConfig, meta: RunMeta, journal: Journal): Promise<Executor> {
  const ex = new Executor(cfg, meta, journal);
  await ex.run();
  return ex;
}

/**
 * Re-reducing every journal on every dashboard poll gets expensive once runs
 * accumulate; summaries are pure functions of the journal file, so cache them
 * keyed on (size, mtime).
 */
const summaryCache = new Map<string, { size: number; mtimeMs: number; summary: RunSummary }>();

/**
 * Live runs additionally tail their journal incrementally: a multi-hour run's
 * growing events.jsonl costs O(new bytes) per poll instead of a full re-parse.
 */
const liveCache = new Map<string, { state: RunState; tail: TailState }>();

const TERMINAL_STATUSES = ["done", "failed", "cancelled"];

/**
 * Grace before a silent, pid-less run is presumed dead. The pid file is the
 * primary live signal; this window only covers engine startup (before
 * writePid) and filesystem lag — generous enough that slow disks and slow
 * provider preflights never flag a healthy run as interrupted.
 */
const STALE_AFTER_MS = 45_000;

/**
 * A run whose engine process vanished without writing a terminal status
 * (kill -9, reboot) would otherwise show "running" forever. Presentation-level
 * only — the journal stays untouched.
 */
function applyLiveness(s: RunSummary): RunSummary {
  if (s.pid || TERMINAL_STATUSES.includes(s.status)) return s;
  const lastBeat = s.heartbeatAt || s.updatedAt || s.createdAt;
  if (Date.now() - lastBeat > STALE_AFTER_MS) {
    s.status = "failed";
    s.statusReason = "interrupted — the engine process is no longer running";
  }
  return s;
}

export function listRuns(pricing: SwarmConfig["pricing"]): RunSummary[] {
  let ids: string[];
  try {
    ids = fs.readdirSync(runsDir()).filter((d) => d.startsWith("run_"));
  } catch {
    return [];
  }
  const out: RunSummary[] = [];
  for (const id of ids) {
    const meta = loadMeta(id);
    if (!meta) continue;
    let stat: fs.Stats | null = null;
    try {
      stat = fs.statSync(eventsFile(runDir(id)));
    } catch {
      /* no events yet */
    }
    const cached = summaryCache.get(id);
    let pure: RunSummary;
    if (cached && stat && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      pure = cached.summary;
    } else {
      let live = liveCache.get(id);
      if (!live) {
        live = { state: new RunState(pricing), tail: { offset: 0, carry: "" } };
        liveCache.set(id, live);
      }
      for (const ev of readNewEvents(eventsFile(runDir(id)), live.tail)) live.state.apply(ev);
      if (!live.state.meta) live.state.meta = meta;
      pure = live.state.summary();
      pure.id = id;
      pure.mission = meta.mission;
      pure.model = meta.options.model;
      pure.createdAt = meta.createdAt;
      if (meta.sessionId) pure.sessionId = meta.sessionId;
      if (stat) summaryCache.set(id, { size: stat.size, mtimeMs: stat.mtimeMs, summary: pure });
      // Terminal runs never change again — the frozen summary suffices.
      if (TERMINAL_STATUSES.includes(pure.status)) liveCache.delete(id);
    }
    const s: RunSummary = { ...pure, tasks: { ...pure.tasks } };
    s.pid = readPid(id);
    out.push(applyLiveness(s));
  }
  // Deleted runs must not pin their reduced state in a long-lived hub forever.
  const live = new Set(ids);
  for (const key of summaryCache.keys()) if (!live.has(key)) summaryCache.delete(key);
  for (const key of liveCache.keys()) if (!live.has(key)) liveCache.delete(key);
  out.sort((a, b) => b.createdAt - a.createdAt);
  return out;
}

/** Permanently remove a run's directory (journal, artifacts, workspace). */
export function deleteRun(id: string): void {
  if (isRunLive(id)) throw new Error("run is live — stop it before deleting");
  // A just-launched engine takes a moment to write its pid file; deleting in
  // that window would yank the directory out from under it. Refuse while the
  // run is non-terminal and fresh enough that the engine may still appear.
  const evs = readEvents(runDir(id));
  const lastStatus = [...evs].reverse().find((e) => e.type === "run.status") as { status?: string } | undefined;
  const status = String(lastStatus?.status ?? "planning");
  if (!TERMINAL_STATUSES.includes(status)) {
    const lastT = evs.length ? evs[evs.length - 1].t : loadMeta(id)?.createdAt ?? 0;
    if (Date.now() - lastT <= STALE_AFTER_MS) {
      throw new Error("run is still starting — stop it or wait a moment");
    }
  }
  fs.rmSync(runDir(id), { recursive: true, force: true });
  summaryCache.delete(id);
  liveCache.delete(id);
}

/**
 * Whether an interrupted run can be resumed: it must exist, not be live, and
 * its journal must not have reached a terminal status. (A run the liveness
 * layer *presents* as failed/interrupted still has a non-terminal journal.)
 */
export function resumeInfo(id: string): { resumable: boolean; reason?: string } {
  const meta = loadMeta(id);
  if (!meta) return { resumable: false, reason: "run not found" };
  if (isRunLive(id)) return { resumable: false, reason: "run is already running" };
  const evs = readEvents(runDir(id));
  if (!evs.length) return { resumable: false, reason: "run never started — launch it instead" };
  const last = [...evs].reverse().find((e) => e.type === "run.status") as { status?: string } | undefined;
  const status = String(last?.status ?? "planning");
  if (TERMINAL_STATUSES.includes(status)) {
    return { resumable: false, reason: `run already ended (${status})` };
  }
  return { resumable: true };
}

/** Spawn the engine for a run as a detached background process. */
export function launchDetached(id: string, binPath: string, resume = false): void {
  let out: number | "ignore" = "ignore";
  try {
    out = fs.openSync(path.join(runDir(id), "exec.log"), "a");
  } catch {
    /* log is best-effort */
  }
  const child = spawn(process.execPath, [binPath, "_exec", id, ...(resume ? ["--resume"] : [])], {
    detached: true,
    stdio: ["ignore", out, out],
    env: process.env,
  });
  child.unref();
  if (typeof out === "number") {
    try {
      fs.closeSync(out);
    } catch {
      /* child holds its own descriptor */
    }
  }
}

export function loadRunState(id: string, pricing: SwarmConfig["pricing"]): RunState | null {
  const meta = loadMeta(id);
  if (!meta) return null;
  const state = new RunState(pricing);
  for (const ev of readEvents(runDir(id))) state.apply(ev);
  if (!state.meta) state.meta = meta;
  return state;
}

// ---------- pid tracking (for the hub to know what's live) ----------

export function pidPath(id: string): string {
  return path.join(runDir(id), "run.pid");
}

export function writePid(id: string): void {
  try {
    fs.writeFileSync(pidPath(id), String(process.pid), "utf8");
  } catch {
    /* best effort */
  }
}

export function clearPid(id: string): void {
  try {
    fs.unlinkSync(pidPath(id));
  } catch {
    /* gone */
  }
}

export function readPid(id: string): number | null {
  try {
    const pid = Number(fs.readFileSync(pidPath(id), "utf8").trim());
    if (!pid) return null;
    process.kill(pid, 0); // signal 0: checks liveness without actually signaling
    return pid;
  } catch (e: any) {
    // process.kill(pid, 0) throws ESRCH when the process doesn't exist (dead)
    // and EPERM when it exists but is owned by another user. EPERM means the
    // process IS alive — returning null would mark a running engine as dead
    // and allow a duplicate launch.
    if (e?.code === "EPERM") return Number(fs.readFileSync(pidPath(id), "utf8").trim()) || null;
    return null;
  }
}

export function isRunLive(id: string): boolean {
  return readPid(id) !== null;
}
