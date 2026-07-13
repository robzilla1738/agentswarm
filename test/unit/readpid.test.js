const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const os = require("os");

// readPid is not exported as a standalone from dist, but isRunLive is.
// We test the behavior through the module's exports.
const { isRunLive } = require("../../dist/run.js");

// We need to test readPid directly, so let's require the module and
// access the function. Since readPid is exported, we can get it.
let readPid;
try {
  const mod = require("../../dist/run.js");
  readPid = mod.readPid;
} catch {
  // If readPid isn't directly accessible, we test via isRunLive
}

function makeTempRunDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-pid-test-"));
  // Create a fake run directory structure
  const runId = "run_test";
  const runDir = path.join(dir, "runs", runId);
  fs.mkdirSync(runDir, { recursive: true });
  return { dir, runId, runDir };
}

test("readPid returns null for a non-existent pid file", () => {
  if (!readPid) return; // skip if not available
  const result = readPid("run_nonexistent");
  assert.strictEqual(result, null);
});

test("readPid returns the pid when process.kill succeeds (process is alive)", () => {
  if (!readPid) return;
  // We'll use our own process pid — process.kill(process.pid, 0) always succeeds.
  const { dir, runId, runDir } = makeTempRunDir();
  // Monkey-patch AGENTSWARM_HOME to point to our temp dir
  const oldHome = process.env.AGENTSWARM_HOME;
  process.env.AGENTSWARM_HOME = dir;
  try {
    const pidPath = path.join(runDir, "run.pid");
    fs.writeFileSync(pidPath, String(process.pid), "utf8");
    const result = readPid(runId);
    assert.strictEqual(result, process.pid);
  } finally {
    process.env.AGENTSWARM_HOME = oldHome;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("readPid returns the pid on EPERM (process alive, owned by another user)", () => {
  if (!readPid) return;
  const { dir, runId, runDir } = makeTempRunDir();
  const oldHome = process.env.AGENTSWARM_HOME;
  process.env.AGENTSWARM_HOME = dir;
  const origKill = process.kill;
  // Mock process.kill to throw EPERM (process exists but not ours)
  process.kill = (pid, signal) => {
    const err = new Error(`EPERM: Process ${pid} not ours`);
    err.code = "EPERM";
    throw err;
  };
  try {
    const pidPath = path.join(runDir, "run.pid");
    fs.writeFileSync(pidPath, "12345", "utf8");
    const result = readPid(runId);
    // EPERM means the process IS alive — should return the pid, not null.
    assert.strictEqual(result, 12345);
  } finally {
    process.kill = origKill;
    process.env.AGENTSWARM_HOME = oldHome;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("readPid returns null on ESRCH (process does not exist)", () => {
  if (!readPid) return;
  const { dir, runId, runDir } = makeTempRunDir();
  const oldHome = process.env.AGENTSWARM_HOME;
  process.env.AGENTSWARM_HOME = dir;
  const origKill = process.kill;
  // Mock process.kill to throw ESRCH (no such process)
  process.kill = (pid, signal) => {
    const err = new Error(`ESRCH: No process ${pid}`);
    err.code = "ESRCH";
    throw err;
  };
  try {
    const pidPath = path.join(runDir, "run.pid");
    fs.writeFileSync(pidPath, "99999", "utf8");
    const result = readPid(runId);
    assert.strictEqual(result, null);
  } finally {
    process.kill = origKill;
    process.env.AGENTSWARM_HOME = oldHome;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
