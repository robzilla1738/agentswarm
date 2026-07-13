const { test } = require("node:test");
const assert = require("node:assert");
const { RunState } = require("../../dist/state.js");
const { Journal, readEvents } = require("../../dist/journal.js");
const fs = require("fs");
const path = require("path");
const os = require("os");

let seq = 0;
const ev = (type, payload = {}) => ({ seq: ++seq, t: 1000 + seq, type, ...payload });
const mkTask = (id, extra = {}) => ({
  id, objective: `do ${id}`, role: "worker", status: "pending",
  deps: [], attempt: 0, wave: 1, artifacts: [], createdAt: 0, agentIds: [],
  title: id, ...extra,
});

// ===== RunState reducer: every event type =====

test("run.created sets meta and createdAt", () => {
  const s = new RunState();
  const meta = { id: "run_1", mission: "test", createdAt: 5000, cwd: "/tmp", sandbox: false, options: {} };
  s.apply(ev("run.created", { meta }));
  assert.strictEqual(s.meta.id, "run_1");
  assert.strictEqual(s.createdAt, 5000);
});

test("run.status updates status and reason", () => {
  const s = new RunState();
  s.apply(ev("run.status", { status: "running" }));
  assert.strictEqual(s.status, "running");
  s.apply(ev("run.status", { status: "failed", reason: "oops" }));
  assert.strictEqual(s.status, "failed");
  assert.strictEqual(s.statusReason, "oops");
});

test("run.resumed resets in-flight tasks and closes running agents", () => {
  const s = new RunState();
  s.apply(ev("task.created", { task: mkTask("T1") }));
  s.apply(ev("task.created", { task: mkTask("T2") }));
  s.apply(ev("task.status", { taskId: "T1", status: "done" }));
  s.apply(ev("task.status", { taskId: "T2", status: "running" }));
  s.apply(ev("agent.spawned", { agentId: "a1", taskId: "T2" }));
  s.apply(ev("run.resumed", { resets: ["T2"] }));
  assert.strictEqual(s.tasks.get("T1").status, "done");
  assert.strictEqual(s.tasks.get("T2").status, "pending");
  assert.strictEqual(s.tasks.get("T2").startedAt, undefined);
  assert.strictEqual(s.agents.get("a1").status, "done");
});

test("task.created adds to taskOrder and tasks map", () => {
  const s = new RunState();
  s.apply(ev("task.created", { task: mkTask("T1") }));
  s.apply(ev("task.created", { task: mkTask("T2") }));
  assert.strictEqual(s.taskOrder.length, 2);
  assert.deepStrictEqual(s.taskOrder, ["T1", "T2"]);
  assert.ok(s.tasks.has("T1"));
  assert.ok(s.tasks.has("T2"));
});

test("task.created does not duplicate existing task in taskOrder", () => {
  const s = new RunState();
  s.apply(ev("task.created", { task: mkTask("T1") }));
  s.apply(ev("task.created", { task: mkTask("T1") })); // duplicate
  assert.strictEqual(s.taskOrder.length, 1);
});

test("task.status sets running startedAt once", () => {
  const s = new RunState();
  s.apply(ev("task.created", { task: mkTask("T1") }));
  s.apply(ev("task.status", { taskId: "T1", status: "running" }));
  assert.strictEqual(s.tasks.get("T1").status, "running");
  assert.ok(s.tasks.get("T1").startedAt);
  const firstStart = s.tasks.get("T1").startedAt;
  s.apply(ev("task.status", { taskId: "T1", status: "running" }));
  assert.strictEqual(s.tasks.get("T1").startedAt, firstStart); // not overwritten
});

test("task.status sets endedAt on terminal statuses", () => {
  const s = new RunState();
  s.apply(ev("task.created", { task: mkTask("T1") }));
  for (const st of ["done", "failed", "blocked"]) {
    const s2 = new RunState();
    s2.apply(ev("task.created", { task: mkTask("T1") }));
    s2.apply(ev("task.status", { taskId: "T1", status: st }));
    assert.ok(s2.tasks.get("T1").endedAt, `${st} should set endedAt`);
  }
});

test("task.report sets report, artifacts, keyFacts, sources", () => {
  const s = new RunState();
  s.apply(ev("task.created", { task: mkTask("T1") }));
  s.apply(ev("task.report", {
    taskId: "T1", status: "done", report: "did it",
    artifacts: ["a.md"], keyFacts: ["fact1"], openQuestions: ["q1"],
    filesTouched: ["f.ts"], sources: [{ url: "https://example.com", title: "ex" }],
  }));
  const t = s.tasks.get("T1");
  assert.strictEqual(t.report, "did it");
  assert.deepStrictEqual(t.artifacts, ["a.md"]);
  assert.deepStrictEqual(t.keyFacts, ["fact1"]);
  assert.deepStrictEqual(t.openQuestions, ["q1"]);
  assert.deepStrictEqual(t.filesTouched, ["f.ts"]);
  assert.ok(t.sources.length === 1);
});

test("task.checkpoint sets lastCheckpoint", () => {
  const s = new RunState();
  s.apply(ev("task.created", { task: mkTask("T1") }));
  s.apply(ev("task.checkpoint", { taskId: "T1", summary: "halfway done" }));
  assert.strictEqual(s.tasks.get("T1").lastCheckpoint, "halfway done");
});

test("verify.result sets feedback on task", () => {
  const s = new RunState();
  s.apply(ev("task.created", { task: mkTask("T1") }));
  s.apply(ev("verify.result", { taskId: "T1", pass: false, feedback: "needs work" }));
  assert.strictEqual(s.tasks.get("T1").feedback, "needs work");
});

test("agent.spawned creates agent view", () => {
  const s = new RunState();
  s.apply(ev("agent.spawned", { agentId: "a1", taskId: "T1", role: "researcher", model: "m1", purpose: "scout" }));
  const a = s.agents.get("a1");
  assert.ok(a);
  assert.strictEqual(a.role, "researcher");
  assert.strictEqual(a.status, "running");
  assert.strictEqual(a.model, "m1");
});

test("agent.delta appends text to lastText/lastThink (capped)", () => {
  const s = new RunState();
  s.apply(ev("agent.spawned", { agentId: "a1", taskId: "T1" }));
  s.apply(ev("agent.delta", { agentId: "a1", channel: "text", text: "hello " }));
  s.apply(ev("agent.delta", { agentId: "a1", channel: "text", text: "world" }));
  assert.strictEqual(s.agents.get("a1").lastText, "hello world");
  s.apply(ev("agent.delta", { agentId: "a1", channel: "think", text: "thinking" }));
  assert.strictEqual(s.agents.get("a1").lastThink, "thinking");
});

test("agent.done sets status done and steps", () => {
  const s = new RunState();
  s.apply(ev("agent.spawned", { agentId: "a1", taskId: "T1" }));
  s.apply(ev("agent.done", { agentId: "a1", taskId: "T1", steps: 5 }));
  assert.strictEqual(s.agents.get("a1").status, "done");
  assert.strictEqual(s.agents.get("a1").steps, 5);
});

test("tool.call increments agent steps and tracks last tool", () => {
  const s = new RunState();
  s.apply(ev("agent.spawned", { agentId: "a1", taskId: "T1" }));
  s.apply(ev("tool.call", { agentId: "a1", taskId: "T1", callId: "c1", name: "shell", args: {} }));
  assert.strictEqual(s.agents.get("a1").steps, 1);
  assert.strictEqual(s.agents.get("a1").lastTool, "shell");
});

test("plan.updated sets planExcerpt", () => {
  const s = new RunState();
  s.apply(ev("plan.updated", { excerpt: "# Plan\nDo stuff" }));
  assert.strictEqual(s.planExcerpt, "# Plan\nDo stuff");
});

test("phase.set adds to phases array", () => {
  const s = new RunState();
  s.apply(ev("phase.set", { name: "discovery", goal: "find stuff", exit_criteria: "all found" }));
  assert.strictEqual(s.phases.length, 1);
  assert.strictEqual(s.phases[0].name, "discovery");
  assert.strictEqual(s.phases[0].goal, "find stuff");
});

test("note.added adds to notes and tracks source URL", () => {
  const s = new RunState();
  s.apply(ev("note.added", { taskId: "T1", text: "found something", kind: "finding", url: "https://example.com" }));
  assert.strictEqual(s.notes.length, 1);
  assert.strictEqual(s.notes[0].text, "found something");
  assert.strictEqual(s.notes[0].url, "https://example.com");
  assert.ok(s.sourceUrls.has("https://example.com/"));
});

test("conductor.say adds to conductorLog (capped at 300)", () => {
  const s = new RunState();
  for (let i = 0; i < 350; i++) s.apply(ev("conductor.say", { text: `msg ${i}` }));
  assert.ok(s.conductorLog.length <= 300);
  assert.strictEqual(s.conductorLog[s.conductorLog.length - 1].text, "msg 349");
});

test("operator.note and operator.note.consumed", () => {
  const s = new RunState();
  s.apply(ev("operator.note", { text: "skip section 3" }));
  s.apply(ev("operator.note", { text: "also skip section 4" }));
  assert.strictEqual(s.operatorNotes.length, 2);
  assert.strictEqual(s.pendingOperatorNotes().length, 2);
  s.apply(ev("operator.note.consumed", {}));
  assert.strictEqual(s.pendingOperatorNotes().length, 1);
});

test("usage accumulates per model and totals", () => {
  const s = new RunState();
  const u = { promptTokens: 100, completionTokens: 50, cacheHitTokens: 0, cacheMissTokens: 100 };
  s.apply(ev("usage", { model: "m1", usage: u }));
  s.apply(ev("usage", { model: "m1", usage: u }));
  s.apply(ev("usage", { model: "m2", usage: u }));
  assert.strictEqual(s.totalUsage.promptTokens, 300);
  assert.strictEqual(s.usageByModel.get("m1").promptTokens, 200);
  assert.strictEqual(s.usageByModel.get("m2").promptTokens, 100);
});

test("run.final sets finalSummary and finalReportPath", () => {
  const s = new RunState();
  s.apply(ev("run.final", { summary: "done", reportPath: "/tmp/report.md" }));
  assert.strictEqual(s.finalSummary, "done");
  assert.strictEqual(s.finalReportPath, "/tmp/report.md");
});

test("forecast.plan sets questions, brief, domain", () => {
  const s = new RunState();
  s.apply(ev("forecast.plan", {
    questions: [{ id: "sf1", text: "Will X happen?", kind: "binary", resolutionCriteria: "YES if", resolutionDate: "2027-01-01" }],
    brief: "Outlook for X",
    domain: "finance",
  }));
  assert.strictEqual(s.questions.length, 1);
  assert.strictEqual(s.forecastBrief, "Outlook for X");
  assert.strictEqual(s.domainPack, "finance");
});

test("forecast.aggregated sets aggregate and panel", () => {
  const s = new RunState();
  s.apply(ev("forecast.plan", {
    questions: [{ id: "sf1", text: "Will X?", kind: "binary", resolutionCriteria: "y", resolutionDate: "2027-01-01" }],
  }));
  const agg = { probability: 0.65, n: 3, gmo: 0.6 };
  s.apply(ev("forecast.aggregated", { questionId: "sf1", aggregate: agg, panel: [{ taskId: "T1", method: "outside-view", probability: 0.65 }] }));
  assert.strictEqual(s.aggregates.length, 1);
  assert.strictEqual(s.aggregate.probability, 0.65);
});

test("code.plan sets repoProfile, commit, branch, baseline", () => {
  const s = new RunState();
  const profile = { greenfield: false, primaryLanguage: "typescript", commands: { build: "tsc" } };
  s.apply(ev("code.plan", { profile, commit: true, branch: "swarm/run_1", baseline: "abc123" }));
  assert.strictEqual(s.repoProfile.primaryLanguage, "typescript");
  assert.strictEqual(s.codeCommitEnabled, true);
  assert.strictEqual(s.codeBranch, "swarm/run_1");
  assert.strictEqual(s.codeBaselineSha, "abc123");
});

test("code.checkpoint sets lastGreenSha", () => {
  const s = new RunState();
  s.apply(ev("code.checkpoint", { sha: "def456" }));
  assert.strictEqual(s.lastGreenSha, "def456");
});

test("code.criteria sets acceptanceItems", () => {
  const s = new RunState();
  s.apply(ev("code.criteria", { items: [{ id: "AC1", text: "greet works", status: "pending" }] }));
  assert.strictEqual(s.acceptanceItems.length, 1);
  assert.strictEqual(s.acceptanceItems[0].id, "AC1");
});

test("code.research sets productSpec", () => {
  const s = new RunState();
  s.apply(ev("code.research", { spec: { summary: "A clone of X", features: ["auth"] } }));
  assert.ok(s.productSpec);
  assert.strictEqual(s.productSpec.summary, "A clone of X");
});

test("code.design sets buildPlan", () => {
  const s = new RunState();
  s.apply(ev("code.design", { plan: { modules: [{ id: "m1", files: ["a.ts"], purpose: "x", deps: [] }] } }));
  assert.ok(s.buildPlan);
  assert.strictEqual(s.buildPlan.modules.length, 1);
});

test("summary() returns correct task counts", () => {
  const s = new RunState();
  s.apply(ev("task.created", { task: mkTask("T1") }));
  s.apply(ev("task.created", { task: mkTask("T2") }));
  s.apply(ev("task.created", { task: mkTask("T3") }));
  s.apply(ev("task.status", { taskId: "T1", status: "done" }));
  s.apply(ev("task.status", { taskId: "T2", status: "running" }));
  s.apply(ev("task.status", { taskId: "T3", status: "failed" }));
  const sum = s.summary();
  assert.strictEqual(sum.tasks.total, 3);
  assert.strictEqual(sum.tasks.done, 1);
  assert.strictEqual(sum.tasks.running, 1);
  assert.strictEqual(sum.tasks.failed, 1);
});

// ===== Journal replay (crash recovery) =====

test("journal replay: events survive a crash and replay correctly", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-journal-test-"));
  try {
    const j = new Journal(dir);
    j.append("run.created", { meta: { id: "run_test", mission: "test", createdAt: 1000, cwd: "/tmp", sandbox: false, options: {} } });
    j.append("task.created", { task: mkTask("T1") });
    j.append("task.status", { taskId: "T1", status: "running" });
    j.append("task.report", { taskId: "T1", status: "done", report: "done it" });
    j.append("task.status", { taskId: "T1", status: "done" });
    // Simulate a crash: flushSync instead of async flush
    j.flushSync();

    // Read back and replay
    const events = readEvents(dir);
    assert.ok(events.length >= 5);
    const s = new RunState();
    for (const e of events) s.apply(e);
    assert.strictEqual(s.tasks.get("T1").status, "done");
    assert.strictEqual(s.tasks.get("T1").report, "done it");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("journal replay: torn final line is skipped", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-journal-torn-"));
  try {
    const j = new Journal(dir);
    j.append("task.created", { task: mkTask("T1") });
    j.flushSync();
    // Append a partial line (simulating a crash mid-write)
    fs.appendFileSync(path.join(dir, "events.jsonl"), '{"seq":99,"t":2000,"type":"task.cr');
    const events = readEvents(dir);
    // The torn line should be skipped, the valid one kept
    assert.ok(events.length >= 1);
    assert.strictEqual(events[events.length - 1].type, "task.created");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("journal replay: seq dedup handles flushSync race", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-journal-dedup-"));
  try {
    const j = new Journal(dir);
    j.append("task.created", { task: mkTask("T1") });
    // Force the async drain to start, then flushSync the same chunk
    j.flushSync();
    // The event might appear twice in the file — readEvents must dedup by seq
    const events = readEvents(dir);
    const ids = events.filter((e) => e.type === "task.created").map((e) => e.seq);
    assert.strictEqual(ids.length, 1, "duplicate seq should be deduped");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ===== Resume path: mixed task statuses =====

test("resume: settled tasks keep results, in-flight tasks reset to pending", () => {
  const s = new RunState();
  // Simulate a journal from a crashed run
  s.apply(ev("task.created", { task: mkTask("T1", { deps: [] }) }));
  s.apply(ev("task.created", { task: mkTask("T2", { deps: ["T1"] }) }));
  s.apply(ev("task.created", { task: mkTask("T3", { deps: ["T1"] }) }));
  // T1 done, T2 in-flight (running), T3 pending
  s.apply(ev("task.status", { taskId: "T1", status: "done" }));
  s.apply(ev("task.report", { taskId: "T1", status: "done", report: "T1 results" }));
  s.apply(ev("task.status", { taskId: "T2", status: "running" }));
  // Crash + resume: T2 is reset
  s.apply(ev("run.resumed", { resets: ["T2"] }));
  assert.strictEqual(s.tasks.get("T1").status, "done");
  assert.strictEqual(s.tasks.get("T1").report, "T1 results");
  assert.strictEqual(s.tasks.get("T2").status, "pending");
  assert.strictEqual(s.tasks.get("T2").startedAt, undefined);
  assert.strictEqual(s.tasks.get("T3").status, "pending");
  // T2 and T3 both depend on T1 which is done → both should be runnable
  const runnable = s.taskList().filter(
    (t) => t.status === "pending" && t.deps.every((d) => s.tasks.get(d)?.status === "done")
  );
  assert.strictEqual(runnable.length, 2);
});

test("resume: code mode state survives (repoProfile, buildPlan, acceptanceItems)", () => {
  const s = new RunState();
  const profile = { greenfield: false, primaryLanguage: "typescript", commands: { build: "tsc", test: "vitest" } };
  s.apply(ev("code.plan", { profile, commit: true, branch: "swarm/run_1", baseline: "abc123" }));
  s.apply(ev("code.criteria", { items: [{ id: "AC1", text: "works", status: "pending" }] }));
  s.apply(ev("code.design", { plan: { modules: [{ id: "m1", files: ["a.ts"], purpose: "x", deps: [] }] } }));
  s.apply(ev("code.checkpoint", { sha: "def456" }));
  // Simulate crash + resume
  s.apply(ev("run.resumed", { resets: [] }));
  // All code state should survive
  assert.strictEqual(s.repoProfile.primaryLanguage, "typescript");
  assert.strictEqual(s.codeCommitEnabled, true);
  assert.strictEqual(s.codeBranch, "swarm/run_1");
  assert.strictEqual(s.codeBaselineSha, "abc123");
  assert.strictEqual(s.lastGreenSha, "def456");
  assert.strictEqual(s.acceptanceItems.length, 1);
  assert.ok(s.buildPlan);
});

test("resume: forecast state survives (questions, aggregates, domain)", () => {
  const s = new RunState();
  s.apply(ev("forecast.plan", {
    questions: [
      { id: "sf1", text: "Will A?", kind: "binary", resolutionCriteria: "y", resolutionDate: "2027-01-01" },
      { id: "sf2", text: "Will B?", kind: "binary", resolutionCriteria: "y", resolutionDate: "2027-01-01" },
    ],
    brief: "Outlook",
    domain: "finance",
  }));
  s.apply(ev("forecast.aggregated", { questionId: "sf1", aggregate: { probability: 0.6, n: 3 }, panel: [] }));
  // Crash + resume
  s.apply(ev("run.resumed", { resets: [] }));
  assert.strictEqual(s.questions.length, 2);
  assert.strictEqual(s.forecastBrief, "Outlook");
  assert.strictEqual(s.domainPack, "finance");
  assert.strictEqual(s.aggregates.length, 1);
  assert.strictEqual(s.aggregates[0].aggregate.probability, 0.6);
});

test("resume: token spend and cost carry over", () => {
  const s = new RunState({ m1: { inMiss: 1, inHit: 0, out: 2 } });
  const u = { promptTokens: 1000, completionTokens: 500, cacheHitTokens: 0, cacheMissTokens: 1000 };
  s.apply(ev("usage", { model: "m1", usage: u }));
  s.apply(ev("usage", { model: "m1", usage: u }));
  // Crash + resume
  s.apply(ev("run.resumed", { resets: [] }));
  assert.strictEqual(s.totalUsage.promptTokens, 2000);
  assert.strictEqual(s.totalUsage.completionTokens, 1000);
  assert.ok(s.cost > 0);
});

// ===== Team sub-state =====

test("team events reduce into a sub-state, usage rolls up to root", () => {
  const s = new RunState();
  const u = { promptTokens: 50, completionTokens: 20, cacheHitTokens: 0, cacheMissTokens: 50 };
  s.apply(ev("task.created", { task: mkTask("T1") }));
  s.apply(ev("usage", { teamId: "T1", model: "m1", usage: u }));
  // The team's usage should roll up to the root
  assert.strictEqual(s.totalUsage.promptTokens, 50);
  // The team's tasks should be in a sub-state, not the root
  assert.strictEqual(s.taskList().length, 1); // only T1 at root level
  assert.ok(s.teams.has("T1"));
});

test("team notes roll up to root blackboard", () => {
  const s = new RunState();
  s.apply(ev("task.created", { task: mkTask("T1") }));
  s.apply(ev("note.added", { teamId: "T1", text: "team finding", kind: "finding" }));
  assert.strictEqual(s.notes.length, 1);
  assert.strictEqual(s.notes[0].text, "team finding");
  assert.strictEqual(s.notes[0].teamId, "T1");
});
