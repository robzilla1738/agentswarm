const { test } = require("node:test");
const assert = require("node:assert");
const path = require("path");
const fs = require("fs");
const os = require("os");

// We test resolveWrite indirectly through the tools module since it's not exported.
// Instead, let's test the path confinement logic directly.
const { pathInside } = require("../../dist/util.js");

// Mock remote sandbox
function makeRemoteSandbox(workdir) {
  return {
    kind: "e2b",
    label: "test e2b",
    workdir,
    localFs: false,
    start: async () => {},
    exec: async (cmd, opts) => {
      // Simulate realpath: if the command asks for realpath of a path,
      // return it as-is (no symlinks in this mock) unless it's a known symlink.
      const match = cmd.match(/realpath '([^']+)'/);
      if (match) {
        const p = match[1];
        // Simulate a symlink: /workspace/evil -> /etc/passwd
        if (p.endsWith("/evil")) return { code: 0, out: "/etc/passwd", timedOut: false };
        return { code: 0, out: p, timedOut: false };
      }
      return { code: 0, out: "", timedOut: false };
    },
    readFile: async (abs) => "content",
    writeFile: async (abs, content) => {},
    pull: async (remote, local) => {},
    destroy: async () => {},
  };
}

// Mock host sandbox
function makeHostSandbox(workdir) {
  return {
    kind: "host",
    label: "test host",
    workdir,
    localFs: true,
    start: async () => {},
    exec: async (cmd, opts) => ({ code: 0, out: "", timedOut: false }),
    readFile: async (abs) => fs.readFileSync(abs, "utf8"),
    writeFile: async (abs, content) => fs.writeFileSync(abs, content),
    pull: async (remote, local) => fs.copyFileSync(remote, local),
    destroy: async () => {},
  };
}

// Minimal ToolCtx for testing
function makeCtx(sandbox, opts = {}) {
  return {
    cfg: { safeMode: opts.safeMode !== false, ...opts.cfg },
    meta: { id: "run_test", cwd: sandbox.workdir, sandbox: false, options: {} },
    runDirPath: opts.runDirPath || "/tmp/runs/run_test",
    workdir: sandbox.workdir,
    sandbox,
    agentId: "w_test",
    taskId: "T1",
    signal: new AbortController().signal,
    addNote: () => {},
    addArtifact: () => {},
    readBlackboard: () => "",
    ...opts.extra,
  };
}

test("pathInside: correctly identifies paths inside and outside a directory", () => {
  assert.ok(pathInside("/home/user/workspace", "/home/user/workspace/file.txt"));
  assert.ok(pathInside("/home/user/workspace", "/home/user/workspace"));
  assert.ok(!pathInside("/home/user/workspace", "/etc/passwd"));
  assert.ok(!pathInside("/home/user/workspace", "/home/user/workspace-evil/file"));
});

// Test the confinement logic that resolveWrite uses for remote sandboxes
test("remote sandbox confinement: lexical check rejects path traversal", () => {
  const workdir = "/home/user/workspace";
  const escapePath = "../../etc/passwd";
  const abs = path.resolve(workdir, escapePath);
  assert.ok(!pathInside(workdir, abs), "path escaping workdir should fail pathInside");
});

test("remote sandbox confinement: lexical check accepts valid paths", () => {
  const workdir = "/home/user/workspace";
  const validPath = "src/main.ts";
  const abs = path.resolve(workdir, validPath);
  assert.ok(pathInside(workdir, abs), "path inside workdir should pass pathInside");
});

test("remote sandbox confinement: lexical check rejects absolute paths outside workdir", () => {
  const workdir = "/home/user/workspace";
  const abs = path.resolve(workdir, "/etc/passwd");
  assert.ok(!pathInside(workdir, abs), "absolute path outside workdir should fail");
});
