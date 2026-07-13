const { test } = require("node:test");
const assert = require("node:assert");
const { pruneOrphanedToolMessages } = require("../../dist/agent.js");

// Helper: build a ChatMsg
const sys = (content) => ({ role: "system", content });
const usr = (content) => ({ role: "user", content });
const ast = (content, toolCalls, reasoning) => ({
  role: "assistant",
  content: content ?? "",
  ...(toolCalls ? { tool_calls: toolCalls } : {}),
  ...(reasoning ? { reasoning_content: reasoning } : {}),
});
const tool = (callId, content) => ({
  role: "tool",
  tool_call_id: callId,
  content: content ?? "result",
});
const tc = (id, name, args = "{}") => ({
  id,
  type: "function",
  function: { name, arguments: args },
});

test("pruneOrphanedToolMessages: returns short arrays unchanged", () => {
  const msgs = [sys("s"), usr("u")];
  assert.deepStrictEqual(pruneOrphanedToolMessages(msgs), msgs);
  assert.deepStrictEqual(pruneOrphanedToolMessages([]), []);
  assert.deepStrictEqual(pruneOrphanedToolMessages([sys("s")]), [sys("s")]);
});

test("pruneOrphanedToolMessages: keeps a well-formed conversation intact", () => {
  const msgs = [
    sys("s"),
    usr("u"),
    ast("thinking", [tc("c1", "spawn_tasks")]),
    tool("c1", "created T1"),
    usr("update"),
    ast("done", [tc("c2", "finish")]),
    tool("c2", "ok"),
  ];
  assert.deepStrictEqual(pruneOrphanedToolMessages(msgs), msgs);
});

test("pruneOrphanedToolMessages: drops orphaned tool results (assistant trimmed away)", () => {
  const msgs = [
    sys("s"),
    usr("u"),
    // This assistant was trimmed — it's NOT in the array.
    // But its tool result IS still here (orphaned):
    tool("c1", "created T1"),
    usr("update"),
    ast("done", [tc("c2", "finish")]),
    tool("c2", "ok"),
  ];
  const result = pruneOrphanedToolMessages(msgs);
  // The orphaned tool result at the start should be removed.
  assert.strictEqual(result.length, 5);
  assert.strictEqual(result[0].role, "system");
  assert.strictEqual(result[1].role, "user");
  assert.strictEqual(result[2].role, "user"); // the "update" message
  assert.strictEqual(result[3].role, "assistant");
  assert.strictEqual(result[4].role, "tool");
});

test("pruneOrphanedToolMessages: strips orphaned tool_calls (results trimmed away)", () => {
  const msgs = [
    sys("s"),
    usr("u"),
    // Assistant with tool_calls but no following tool results (they were trimmed):
    ast("let me spawn", [tc("c1", "spawn_tasks")]),
    usr("nudge"),
    ast("done", [tc("c2", "finish")]),
    tool("c2", "ok"),
  ];
  const result = pruneOrphanedToolMessages(msgs);
  // The orphaned assistant should have its tool_calls stripped.
  assert.strictEqual(result.length, 6);
  assert.strictEqual(result[2].role, "assistant");
  assert.strictEqual(result[2].tool_calls, undefined);
  assert.strictEqual(result[2].reasoning_content, undefined);
  // The well-formed pair stays intact.
  assert.strictEqual(result[4].role, "assistant");
  assert.ok(result[4].tool_calls?.length === 1);
  assert.strictEqual(result[5].role, "tool");
  assert.strictEqual(result[5].tool_call_id, "c2");
});

test("pruneOrphanedToolMessages: tool-call-only orphaned assistant gets a note", () => {
  const msgs = [
    sys("s"),
    usr("u"),
    ast(null, [tc("c1", "spawn_tasks")]), // no content, only tool_calls — results trimmed
    usr("update"),
  ];
  const result = pruneOrphanedToolMessages(msgs);
  assert.strictEqual(result.length, 4);
  assert.strictEqual(result[2].role, "assistant");
  assert.strictEqual(result[2].tool_calls, undefined);
  assert.ok(result[2].content.includes("dropped"));
});

test("pruneOrphanedToolMessages: handles partial orphan (some calls have results, some don't)", () => {
  const msgs = [
    sys("s"),
    usr("u"),
    ast("batch", [tc("c1", "spawn_tasks"), tc("c2", "update_plan")]),
    tool("c1", "created T1"), // c1 has a result, c2 doesn't (trimmed)
    usr("update"),
  ];
  const result = pruneOrphanedToolMessages(msgs);
  // The assistant should keep only the call that has a result (c1).
  assert.strictEqual(result.length, 5);
  assert.strictEqual(result[2].role, "assistant");
  assert.ok(result[2].tool_calls?.length === 1);
  assert.strictEqual(result[2].tool_calls[0].id, "c1");
  assert.strictEqual(result[3].role, "tool");
  assert.strictEqual(result[3].tool_call_id, "c1");
});

test("pruneOrphanedToolMessages: handles multiple consecutive orphaned tool results", () => {
  const msgs = [
    sys("s"),
    usr("u"),
    tool("c1", "result1"), // orphaned
    tool("c2", "result2"), // orphaned
    tool("c3", "result3"), // orphaned
    usr("update"),
    ast("done", [tc("c4", "finish")]),
    tool("c4", "ok"),
  ];
  const result = pruneOrphanedToolMessages(msgs);
  // All three orphaned tool results should be removed.
  assert.strictEqual(result.length, 5);
  assert.strictEqual(result[2].role, "user");
  assert.strictEqual(result[3].role, "assistant");
  assert.strictEqual(result[4].role, "tool");
  assert.strictEqual(result[4].tool_call_id, "c4");
});

test("pruneOrphanedToolMessages: preserves reasoning_content on well-formed tool-call turns", () => {
  const msgs = [
    sys("s"),
    usr("u"),
    ast("thinking", [tc("c1", "spawn_tasks")], "my reasoning"),
    tool("c1", "created T1"),
  ];
  const result = pruneOrphanedToolMessages(msgs);
  assert.strictEqual(result[2].reasoning_content, "my reasoning");
  assert.ok(result[2].tool_calls?.length === 1);
});

test("pruneOrphanedToolMessages: simulates trimConductorHistory budget path", () => {
  // Simulate what happens when the budget while loop splices from the front:
  // [sys, ledger, ast(tc A), tool(A res), user, ast(tc B), tool(B res), user]
  // After splicing index 2 (ast A) without the old while loop:
  const afterSplice = [
    sys("s"),
    usr("ledger"),
    tool("cA", "A result"),  // orphaned — assistant A was spliced out
    usr("update"),
    ast("done", [tc("cB", "finish")]),
    tool("cB", "ok"),
    usr("final"),
  ];
  const result = pruneOrphanedToolMessages(afterSplice);
  // The orphaned tool result should be removed.
  assert.strictEqual(result.length, 6);
  assert.strictEqual(result[2].role, "user"); // "update"
  assert.strictEqual(result[3].role, "assistant");
  assert.strictEqual(result[3].tool_calls[0].id, "cB");
  assert.strictEqual(result[4].role, "tool");
  assert.strictEqual(result[4].tool_call_id, "cB");
});

test("pruneOrphanedToolMessages: simulates compact() cut landing on a tool result", () => {
  // After compact, the tail might start with a tool result whose assistant
  // was in the compacted middle:
  const afterCompact = [
    sys("s"),
    usr("u"),
    usr("[Context was compacted...]"),
    tool("cX", "old result"),  // orphaned — assistant cX was in the compacted middle
    ast("new work", [tc("cY", "spawn_tasks")]),
    tool("cY", "created T1"),
    usr("update"),
    ast("done", [tc("cZ", "finish")]),
    tool("cZ", "ok"),
  ];
  const result = pruneOrphanedToolMessages(afterCompact);
  // The orphaned tool result should be removed.
  assert.strictEqual(result.length, 8);
  assert.strictEqual(result[3].role, "assistant");
  assert.strictEqual(result[3].tool_calls[0].id, "cY");
});
