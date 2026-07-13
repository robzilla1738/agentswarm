/**
 * Task scheduler extracted from the Executor: owns the ready queue, the
 * reverse-dependency index, and the dispatch loop. Pure scheduling logic with
 * clear invariants, independently testable.
 *
 * The scheduler holds references to the executor's shared state (tasks map,
 * task order, inflight promises) and receives callbacks for executor-specific
 * behavior (runTaskPipeline, degradedWorkers, finishing flag). This avoids
 * circular dependencies while keeping the scheduling logic in one place.
 */
import { Task, TaskStatus } from "./types";
import { SwarmEventType, SwarmEventPayloads } from "./types";
import type { JournalLike } from "./journal";
import { oneLine } from "./util";

export interface SchedulerDeps {
  tasks: Map<string, Task>;
  taskOrder: string[];
  inflight: Map<string, Promise<void>>;
  journal: JournalLike;
  maxWorkers: () => number;
  degradedWorkers: () => number | null;
  isFinishing: () => boolean;
  runTaskPipeline: (task: Task) => Promise<void>;
}

export class Scheduler {
  readyQueue: string[] = [];
  dependents = new Map<string, string[]>();
  settledSinceUpdate: string[] = [];

  constructor(private d: SchedulerDeps) {}

  taskList(): Task[] {
    return this.d.taskOrder.map((id) => this.d.tasks.get(id)!).filter(Boolean);
  }

  runnableTasks(): Task[] {
    return this.taskList().filter(
      (t) => t.status === "pending" && t.deps.every((d) => this.d.tasks.get(d)?.status === "done")
    );
  }

  hasOpenWork(): boolean {
    return this.taskList().some((t) => ["pending", "running", "verifying"].includes(t.status));
  }

  currentWave(): number {
    let w = 0;
    for (const t of this.d.tasks.values()) w = Math.max(w, t.wave);
    return w + 1;
  }

  taskPriority(id: string): number {
    const t = this.d.tasks.get(id);
    if (!t) return 0;
    let p = 0;
    if (t.verify) p += 1000;
    if (t.modelTier === "strong") p += 500;
    if (t.team) p += 200;
    p += (this.dependents.get(id)?.length ?? 0) * 10;
    return p;
  }

  pushReady(id: string): void {
    const t = this.d.tasks.get(id);
    if (!t || t.status !== "pending") return;
    if (t.deps.every((d) => this.d.tasks.get(d)?.status === "done")) {
      if (!this.readyQueue.includes(id)) this.readyQueue.push(id);
    }
  }

  rebuildReadyQueue(): void {
    this.readyQueue = [];
    this.dependents.clear();
    for (const t of this.taskList()) {
      for (const dep of t.deps) {
        const list = this.dependents.get(dep) ?? [];
        list.push(t.id);
        this.dependents.set(dep, list);
      }
    }
    for (const t of this.taskList()) {
      if (t.status === "pending") this.pushReady(t.id);
    }
  }

  rootFailure(id: string): Task | undefined {
    let cur = this.d.tasks.get(id);
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      const next = cur.deps
        .map((d) => this.d.tasks.get(d))
        .find((t): t is Task => !!t && (t.status === "failed" || t.status === "blocked"));
      if (!next) return cur;
      cur = next;
    }
    return cur;
  }

  blockStuckTasks(): void {
    for (let changed = true; changed; ) {
      changed = false;
      for (const t of this.taskList()) {
        if (t.status !== "pending") continue;
        const bad = t.deps.find((d) => {
          const s = this.d.tasks.get(d)?.status;
          return s === "failed" || s === "blocked";
        });
        if (!bad) continue;
        const root = this.rootFailure(bad);
        const cause = root ? oneLine(root.feedback ?? root.error ?? "unknown failure", 160) : "";
        t.status = "blocked";
        t.error =
          root && root.id !== bad
            ? `dependency ${bad} did not complete (root cause ${root.id}: ${cause})`
            : `dependency ${bad} did not complete${cause ? ` (${cause})` : ""}`;
        t.endedAt = Date.now();
        this.d.journal.append("task.status", { taskId: t.id, status: "blocked", attempt: t.attempt, reason: t.error });
        this.settledSinceUpdate.push(t.id);
        changed = true;
      }
    }
  }

  activeWorkerCount(): number {
    let n = 0;
    for (const id of this.d.inflight.keys()) {
      const t = this.d.tasks.get(id);
      if (t?.status !== "running") continue;
      n += t.team ? Math.max(1, t.teamMaxWorkers ?? Math.max(2, Math.floor(this.d.maxWorkers() / 2))) : 1;
    }
    return n;
  }

  startReadyTasks(): void {
    const max = this.d.degradedWorkers() ?? this.d.maxWorkers();
    while (this.activeWorkerCount() < max && !this.d.isFinishing()) {
      if (!this.readyQueue.length) {
        this.rebuildReadyQueue();
        if (!this.readyQueue.length) break;
      }
      this.readyQueue.sort((a, b) => this.taskPriority(b) - this.taskPriority(a));
      const nextId = this.readyQueue.shift()!;
      const next = this.d.tasks.get(nextId);
      if (!next || next.status !== "pending") continue;
      if (!next.deps.every((d) => this.d.tasks.get(d)?.status === "done")) continue;
      next.status = "running";
      next.startedAt = Date.now();
      this.d.journal.append("task.status", { taskId: next.id, status: "running", attempt: next.attempt });
      const p = this.d.runTaskPipeline(next).finally(() => this.d.inflight.delete(next.id));
      p.catch(() => {});
      this.d.inflight.set(next.id, p);
    }
  }

  drainSettled(): Task[] {
    const ids = this.settledSinceUpdate.splice(0);
    const seen = new Set<string>();
    const out: Task[] = [];
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const t = this.d.tasks.get(id);
      if (t) out.push(t);
    }
    return out;
  }
}
