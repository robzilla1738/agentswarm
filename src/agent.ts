import { SwarmConfig, contextLimitFor } from "./config";
import { ChatMsg, ChatResult, ToolSchema, chat } from "./deepseek";
import { compactorPrompt, forcedFinal, NUDGE_USE_TOOLS, STEP_LIMIT_FINAL } from "./prompts";
import { ToolCtx, ToolDef } from "./tools";
import { ReasoningEffort, Usage, ZERO_USAGE, addUsage } from "./types";
import { WEB_SOURCE_TOOLS, clip, errMsg, harvestUrls, safeJson, truncateMiddle } from "./util";

export interface AgentHooks {
  onDelta?: (channel: "text" | "think", text: string) => void;
  onMessage?: (content: string) => void;
  onToolCall?: (callId: string, name: string, args: unknown) => void;
  /** `urls` is the full set of web sources named in the result (the summary is clipped). */
  onToolResult?: (callId: string, name: string, ok: boolean, summary: string, urls?: string[]) => void;
  onUsage?: (model: string, usage: Usage) => void;
  onTranscript?: (messages: ChatMsg[]) => void;
  onLog?: (level: "info" | "warn" | "error", msg: string) => void;
  /** Fired with the compaction summary — a free durable progress checkpoint. */
  onCheckpoint?: (summary: string) => void;
}

export interface AgentParams {
  cfg: SwarmConfig;
  agentId: string;
  model: string;
  thinking: boolean;
  reasoningEffort?: ReasoningEffort;
  system: string;
  kickoff: string;
  tools: Record<string, ToolDef>;
  /** Terminal tools end the loop; their args are the agent's result. */
  terminal: ToolSchema[];
  maxSteps: number;
  maxTokensOut?: number;
  signal: AbortSignal;
  ctx: ToolCtx;
  hooks: AgentHooks;
  /**
   * Checked before every step. Returning a reason ends the loop early with one
   * forced terminal call (used for run-wide budget exhaustion / finish).
   */
  stop?: () => string | null;
}

export interface AgentOutcome {
  terminal: { name: string; args: any } | null;
  finalText: string;
  steps: number;
  usage: Usage;
}

/**
 * The agent loop: stream a completion, execute tool calls, feed results back,
 * until a terminal tool is called or the step budget runs out. Context is
 * compacted in place when it grows past the configured limit.
 */
export async function runAgent(p: AgentParams): Promise<AgentOutcome> {
  const { cfg, hooks } = p;
  let messages: ChatMsg[] = [
    { role: "system", content: p.system },
    { role: "user", content: p.kickoff },
  ];
  const terminalNames = new Set(p.terminal.map((t) => t.name));
  const allSchemas: ToolSchema[] = [
    ...Object.values(p.tools).map((t) => t.schema),
    ...p.terminal,
  ];
  let usage: Usage = { ...ZERO_USAGE };
  let lastText = "";
  let steps = 0;
  hooks.onTranscript?.(messages);

  // Wrap-up calls (forced or terminal-only) run with thinking disabled:
  // DeepSeek's thinking mode hard-400s on a forced function tool_choice, and
  // the final "summarize into the terminal tool" turn needs no deep reasoning.
  const callModel = (opts?: { only?: string; terminalOnly?: boolean }): Promise<ChatResult> => {
    const wrapUp = Boolean(opts?.only || opts?.terminalOnly);
    return chat(cfg, {
      model: p.model,
      messages,
      tools: opts?.only
        ? allSchemas.filter((s) => s.name === opts.only)
        : opts?.terminalOnly
          ? p.terminal
          : allSchemas,
      toolChoice: opts?.only,
      thinking: wrapUp ? false : p.thinking,
      reasoningEffort: !wrapUp && p.thinking ? p.reasoningEffort : undefined,
      maxTokens: p.maxTokensOut,
      signal: p.signal,
      onDelta: (d) => {
        if (d.think) hooks.onDelta?.("think", d.think);
        if (d.text) hooks.onDelta?.("text", d.text);
      },
    });
  };

  let stopReason: string | null = null;
  while (steps < p.maxSteps) {
    stopReason = p.stop?.() ?? null;
    if (stopReason) break;
    steps++;
    // No retry here: the chat client already retries the whole transient
    // class (429/5xx/network) with backoff; anything that escapes it is
    // permanent (4xx) and re-sending only doubles the doomed spend.
    const res: ChatResult = await callModel();
    hooks.onUsage?.(p.model, res.usage);
    usage = addUsage(usage, res.usage);

    if (res.toolCalls.length === 0) {
      // The model replied with prose. Record it and nudge it back to tools.
      messages.push({ role: "assistant", content: res.content, reasoning_content: res.reasoning });
      if (res.content) {
        lastText = res.content;
        hooks.onMessage?.(res.content);
      }
      messages.push({ role: "user", content: NUDGE_USE_TOOLS });
      hooks.onTranscript?.(messages);
      continue;
    }

    messages.push({
      role: "assistant",
      content: res.content || null,
      reasoning_content: res.reasoning,
      tool_calls: res.toolCalls,
    });
    if (res.content) {
      lastText = res.content;
      hooks.onMessage?.(res.content);
    }

    for (const call of res.toolCalls) {
      const name = call.function.name;
      const parsed = safeJson<Record<string, unknown>>(call.function.arguments);
      const args = parsed ?? {};

      if (terminalNames.has(name)) {
        if (parsed === undefined && call.function.arguments.trim()) {
          // Unparseable terminal args — tell the model and let it retry.
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content: "ERROR: arguments were not valid JSON. Call the tool again with valid JSON.",
          });
          hooks.onTranscript?.(messages);
          continue;
        }
        hooks.onToolCall?.(call.id, name, redact(args));
        hooks.onTranscript?.(messages);
        return { terminal: { name, args }, finalText: lastText, steps, usage };
      }

      const tool = p.tools[name];
      hooks.onToolCall?.(call.id, name, redact(args));
      let result: string;
      let ok = true;
      if (!tool) {
        ok = false;
        result = `ERROR: unknown tool "${name}". Available: ${allSchemas.map((s) => s.name).join(", ")}`;
      } else if (parsed === undefined && call.function.arguments.trim()) {
        ok = false;
        result = "ERROR: arguments were not valid JSON.";
      } else {
        try {
          result = await tool.run(args, p.ctx);
        } catch (e) {
          ok = false;
          result = `ERROR: ${errMsg(e)}`;
        }
      }
      if (p.signal.aborted) throw new Error("cancelled");
      // Harvest source URLs from the FULL result before any truncation — the
      // 200-char summary holds 1-2 URLs, and a middle-truncated result can
      // splice a URL into a phantom prefix.
      const urls = ok && WEB_SOURCE_TOOLS.has(name) ? harvestUrls(result) : undefined;
      result = truncateMiddle(result, cfg.maxToolResultChars, "chars");
      hooks.onToolResult?.(call.id, name, ok, clip(result.replace(/\s+/g, " "), 200), urls?.length ? urls : undefined);
      messages.push({ role: "tool", tool_call_id: call.id, content: result });
    }
    hooks.onTranscript?.(messages);

    if (estimateMessages(messages) > contextLimitFor(cfg, p.model)) {
      messages = await compact(p, messages);
      hooks.onTranscript?.(messages);
      hooks.onLog?.("info", `${p.agentId}: context compacted`);
    }
  }

  // Step budget exhausted (or stopped early) — force one final terminal call.
  // Two attempts: a forced tool_choice first, then terminal-only tools with
  // free choice, since some providers reject or ignore forced choices. The
  // agent's work must never be discarded because the wrap-up call failed.
  messages.push({ role: "user", content: stopReason ? forcedFinal(stopReason) : STEP_LIMIT_FINAL });
  for (const opts of [{ only: p.terminal[0].name }, { terminalOnly: true }]) {
    try {
      const res = await callModel(opts);
      hooks.onUsage?.(p.model, res.usage);
      usage = addUsage(usage, res.usage);
      const call = res.toolCalls.find((c) => terminalNames.has(c.function.name));
      if (call) {
        const args = safeJson<Record<string, unknown>>(call.function.arguments) ?? {};
        return { terminal: { name: call.function.name, args }, finalText: lastText, steps, usage };
      }
      if (res.content) {
        lastText = res.content;
        // The model answered in prose; keep it and demand the tool call.
        messages.push({ role: "assistant", content: res.content });
        messages.push({ role: "user", content: `Call the ${p.terminal[0].name} tool now. Do not reply with text.` });
      }
    } catch (e) {
      hooks.onLog?.("warn", `${p.agentId}: final terminal call failed: ${errMsg(e)}`);
    }
  }
  return { terminal: null, finalText: lastText, steps, usage };
}

function redact(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    out[k] = typeof v === "string" && v.length > 600 ? clip(v, 600) : v;
  }
  return out;
}

export function estimateMessages(messages: ChatMsg[], tools?: ToolSchema[]): number {
  let chars = 0;
  for (const m of messages) {
    chars += m.content?.length ?? 0;
    chars += m.reasoning_content?.length ?? 0;
    if (m.tool_calls) {
      for (const c of m.tool_calls) chars += c.function.arguments.length + 40;
    }
  }
  // Tool schemas are part of the prompt but not in the messages array —
  // a conductor with 6 tools carries ~1-3K chars of schema JSON that the
  // old estimate missed, underestimating context by ~300-850 tokens.
  if (tools?.length) {
    for (const t of tools) {
      chars += (t.name?.length ?? 0) + (t.description?.length ?? 0);
      chars += JSON.stringify(t.parameters ?? {}).length;
    }
  }
  return Math.ceil(chars / 3.5) + messages.length * 6;
}

/**
 * Enforce conversation well-formedness after history trimming or context
 * compaction: every tool result must reference a surviving assistant tool_calls
 * entry, and every assistant tool_calls entry must have at least one surviving
 * tool result.
 *
 * Trimming and compaction remove messages from the middle of a conversation.
 * This can leave:
 *  - **Orphaned tool results**: a tool message whose `tool_call_id` matches an
 *    assistant that was trimmed away. APIs reject these (unknown tool_call_id).
 *  - **Orphaned tool_calls**: an assistant with `tool_calls` whose tool results
 *    were all trimmed away. APIs reject these (tool_call without a response).
 *
 * This function removes orphaned tool results and strips orphaned tool_calls
 * from assistant messages (preserving any text content, or adding a note when
 * the assistant was tool-call-only). Partial orphans — where an assistant made
 * multiple tool calls but only some results survived — are handled by keeping
 * only the calls that have results (the API requires a result for every call).
 *
 * Called as the single post-condition enforcer after every trim/compact site,
 * replacing the scattered ad-hoc while-loops that previously tried (correctly
 * but fragily) to prevent orphans at each site.
 */
export function pruneOrphanedToolMessages(messages: ChatMsg[]): ChatMsg[] {
  if (messages.length <= 1) return messages;

  // Pass 1: collect every tool_call id that survives in an assistant message.
  const survivingCallIds = new Set<string>();
  for (const m of messages) {
    if (m.role === "assistant" && m.tool_calls) {
      for (const c of m.tool_calls) survivingCallIds.add(c.id);
    }
  }

  // Pass 2: drop tool results whose call id didn't survive (their assistant
  // was trimmed away).
  const filtered: ChatMsg[] = [];
  for (const m of messages) {
    if (m.role === "tool") {
      if (m.tool_call_id && survivingCallIds.has(m.tool_call_id)) {
        filtered.push(m);
      }
      // else: orphaned tool result — silently dropped
    } else {
      filtered.push(m);
    }
  }

  // Pass 3: for each assistant with tool_calls, check which calls have results
  // in the filtered array. Strip calls with no results (orphaned tool_calls).
  const callIdsWithResults = new Set<string>();
  for (const m of filtered) {
    if (m.role === "tool" && m.tool_call_id) callIdsWithResults.add(m.tool_call_id);
  }
  const result: ChatMsg[] = [];
  for (const m of filtered) {
    if (m.role === "assistant" && m.tool_calls?.length) {
      const survivingCalls = m.tool_calls.filter((c) => callIdsWithResults.has(c.id));
      if (survivingCalls.length === 0) {
        // All tool calls orphaned — strip tool_calls entirely. Keep any text
        // content; if the message was tool-call-only, inject a note so the
        // conversation flow isn't broken (an empty assistant turn is valid but
        // uninformative). reasoning_content is DeepSeek-specific to tool-call
        // turns and must not survive without its tool_calls.
        const content = m.content?.trim()
          ? m.content
          : "(tool calls from this turn were dropped during context trimming)";
        result.push({ ...m, content, tool_calls: undefined, reasoning_content: undefined });
        continue;
      }
      if (survivingCalls.length < m.tool_calls.length) {
        // Partial orphan: keep only the calls that have results. The API
        // requires a tool result for every tool_call in the message.
        result.push({ ...m, tool_calls: survivingCalls });
        continue;
      }
    }
    result.push(m);
  }
  return result;
}


async function compact(p: AgentParams, messages: ChatMsg[]): Promise<ChatMsg[]> {
  const KEEP_TAIL = 8;
  if (messages.length <= 2 + KEEP_TAIL + 2) return messages;
  const cut = messages.length - KEEP_TAIL;
  if (cut <= 2) return messages;
  const middle = messages.slice(2, cut);
  const serialized = middle
    .map((m) => {
      const tools =
        m.tool_calls?.map((c) => ` [${c.function.name}(${clip(c.function.arguments, 300)})]`).join("") ?? "";
      const body = clip(m.content ?? "", m.role === "tool" ? 900 : 1500);
      return `${m.role.toUpperCase()}:${tools} ${body}`;
    })
    .join("\n");
  let summary: string;
  try {
    const res = await chat(p.cfg, {
      model: p.model,
      messages: [{ role: "user", content: compactorPrompt(truncateMiddle(serialized, 300_000, "chars")) }],
      thinking: false,
      maxTokens: 2048,
      signal: p.signal,
    });
    p.hooks.onUsage?.(p.model, res.usage);
    summary = res.content || "(compaction produced no summary)";
    if (res.content) p.hooks.onCheckpoint?.(res.content);
  } catch (e) {
    // Compaction is best-effort; fall back to hard truncation.
    summary = "(compaction failed: " + errMsg(e) + ") Earlier steps were dropped.";
  }
  return pruneOrphanedToolMessages([
    messages[0],
    messages[1],
    {
      role: "user",
      content: `[Context was compacted to save space. Faithful summary of your earlier work:]\n${summary}\n[Continue from here. The most recent steps follow.]`,
    },
    ...messages.slice(cut),
  ]);
}
