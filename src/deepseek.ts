import { SwarmConfig } from "./config";
import { PROVIDERS, ProviderInfo, mapEffort } from "./providers";
import { ReasoningEffort, Usage } from "./types";
import { errMsg, sleep } from "./util";
import * as crypto from "crypto";

// ---------- message / tool shapes (OpenAI-compatible) ----------

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ChatMsg {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  /**
   * Vision: data:image/...;base64 URLs attached to a USER message. When present,
   * sanitizeMessages emits OpenAI/Anthropic-compatible multimodal content (a text
   * part + one image_url part each). Ignored on non-user roles. Keeping this a
   * separate field (rather than widening `content`) avoids a type ripple across
   * the all-string call sites — only the vision path sets it.
   */
  imageParts?: string[];
  /** DeepSeek thinking mode: present on assistant turns; MUST be sent back on
   *  assistant messages that carry tool_calls, or the API returns 400. */
  reasoning_content?: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export function providerOf(cfg: SwarmConfig): ProviderInfo {
  return PROVIDERS[cfg.provider] ?? PROVIDERS.deepseek;
}

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ChatOpts {
  model: string;
  messages: ChatMsg[];
  tools?: ToolSchema[];
  /** "auto" (default), "none", or a specific function name to force. */
  toolChoice?: string;
  maxTokens?: number;
  thinking: boolean;
  reasoningEffort?: ReasoningEffort;
  signal?: AbortSignal;
  /** "high" jumps the global call queue (conductor/orchestration calls). */
  priority?: "high" | "normal";
  onDelta?: (d: { text?: string; think?: string }) => void;
}

export interface ChatResult {
  content: string;
  reasoning: string;
  toolCalls: ToolCall[];
  finishReason: string;
  usage: Usage;
}

export class ApiError extends Error {
  status: number;
  body: string;
  /** Parsed Retry-After (ms) when the server sent one with a 429. */
  retryAfterMs?: number;
  constructor(status: number, body: string, retryAfterMs?: number) {
    super(`API ${status}: ${body.slice(0, 600)}`);
    this.status = status;
    this.body = body;
    this.retryAfterMs = retryAfterMs;
  }
}

export class CancelledError extends Error {
  constructor() {
    super("cancelled");
  }
}

function retryable(e: unknown): boolean {
  if (e instanceof CancelledError) return false;
  if (e instanceof ApiError) return e.status === 429 || e.status >= 500;
  // Network hiccups, idle timeouts, broken streams.
  return true;
}

function normalizeUsage(u: any): Usage {
  const prompt = u?.prompt_tokens ?? 0;
  const completion = u?.completion_tokens ?? 0;
  const hit = u?.prompt_cache_hit_tokens ?? u?.prompt_tokens_details?.cached_tokens ?? 0;
  const miss = u?.prompt_cache_miss_tokens ?? Math.max(0, prompt - hit);
  return {
    promptTokens: prompt,
    completionTokens: completion,
    cacheHitTokens: hit,
    cacheMissTokens: miss,
  };
}

export function sanitizeMessages(messages: ChatMsg[], thinking: boolean): unknown[] {
  return messages.map((m) => {
    if (m.role === "assistant") {
      const out: Record<string, unknown> = { role: "assistant", content: m.content ?? "" };
      if (m.tool_calls?.length) {
        out.tool_calls = m.tool_calls;
        // DeepSeek thinking mode REQUIRES reasoning_content on tool-call turns
        // (400 otherwise). In non-thinking mode the field must be absent.
        if (thinking) out.reasoning_content = m.reasoning_content ?? "";
      }
      return out;
    }
    if (m.role === "tool") {
      return { role: "tool", content: m.content ?? "", tool_call_id: m.tool_call_id };
    }
    // Vision: a user message with attached images becomes multimodal content
    // (a text part + one image_url part per image) — the OpenAI/Anthropic shape.
    if (m.role === "user" && m.imageParts?.length) {
      const parts: unknown[] = [];
      if (m.content) parts.push({ type: "text", text: m.content });
      for (const url of m.imageParts) parts.push({ type: "image_url", image_url: { url } });
      return { role: "user", content: parts };
    }
    return { role: m.role, content: m.content ?? "" };
  });
}

// ---------- global call gate (AIMD concurrency limiter, per endpoint) ----------

export interface GateState {
  ceiling: number;
  active: number;
  queued: number;
}

/**
 * Bounds concurrent streaming calls per provider endpoint so a 100-agent swarm
 * doesn't turn into a 429 storm. AIMD: a 429 halves the ceiling (min 2) and
 * imposes the server's Retry-After as a cool-down; sustained successes recover
 * it additively back toward the configured max. Two-tier FIFO: "high" priority
 * (conductor/orchestration) jumps ahead so queued workers can't starve the
 * brain of the swarm.
 */
export class CallGate {
  private max: number;
  private ceiling: number;
  private active = 0;
  private high: Array<() => void> = [];
  private low: Array<() => void> = [];
  private successes = 0;
  private cooldownUntil = 0;
  onState?: (s: GateState) => void;

  constructor(max: number) {
    this.max = Math.max(1, max);
    this.ceiling = this.max;
  }

  state(): GateState {
    return { ceiling: this.ceiling, active: this.active, queued: this.high.length + this.low.length };
  }

  configure(max: number): void {
    this.max = Math.max(1, max);
    if (this.ceiling > this.max) this.ceiling = this.max;
    this.pump();
  }

  async acquire(priority: "high" | "normal", signal?: AbortSignal): Promise<void> {
    const wait = this.cooldownUntil - Date.now();
    if (wait > 0) {
      try { await sleep(wait, signal); } catch { throw new CancelledError(); }
    }
    if (signal?.aborted) throw new CancelledError();
    if (this.active < this.ceiling) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const queue = priority === "high" ? this.high : this.low;
      const entry = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        const i = queue.indexOf(entry);
        if (i >= 0) queue.splice(i, 1);
        reject(new CancelledError());
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      queue.push(entry);
    });
  }

  release(): void {
    this.active = Math.max(0, this.active - 1);
    this.pump();
  }

  reportRateLimit(retryAfterMs?: number): void {
    this.ceiling = Math.max(1, Math.floor(this.ceiling / 2));
    this.successes = 0;
    if (retryAfterMs && retryAfterMs > 0) {
      this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + Math.min(retryAfterMs, 300_000));
    }
    this.onState?.(this.state());
  }

  reportSuccess(): void {
    if (this.ceiling >= this.max) return;
    if (++this.successes >= 10) {
      this.successes = 0;
      this.ceiling++;
      this.onState?.(this.state());
      this.pump();
    }
  }

  private pump(): void {
    while (this.active < this.ceiling) {
      const next = this.high.shift() ?? this.low.shift();
      if (!next) break;
      this.active++;
      next();
    }
  }
}

const gates = new Map<string, CallGate>();

export function gateFor(cfg: SwarmConfig): CallGate {
  // Key by endpoint + a short hash of the API key so different keys on the same
  // provider get independent concurrency ceilings and rate-limit backoff. A
  // keyless provider (local models) uses a stable hash of the base URL so all
  // calls to the same local server share one gate.
  const keyHash = cfg.apiKey
    ? crypto.createHash("sha256").update(cfg.apiKey).digest("hex").slice(0, 8)
    : crypto.createHash("sha256").update(cfg.baseUrl).digest("hex").slice(0, 8);
  const key = `${cfg.baseUrl}:${keyHash}`;
  // A provider's own cap (local servers serve ~one request at a time) bounds the
  // user's maxConcurrentCalls — whichever is lower wins, so a 16-wide swarm never
  // thrashes one local GPU, but a user who lowers maxConcurrentCalls is honored.
  const cap = providerOf(cfg).maxConcurrency;
  const limit = cap ? Math.min(cfg.maxConcurrentCalls, cap) : cfg.maxConcurrentCalls;
  let g = gates.get(key);
  if (!g) {
    g = new CallGate(limit);
    gates.set(key, g);
  }
  g.configure(limit);
  return g;
}

/**
 * Parse the Retry-After header (and provider-specific rate-limit headers) into
 * milliseconds. Handles three formats per RFC 7231:
 *  - seconds (e.g. "30") — the most common
 *  - HTTP-date (e.g. "Wed, 21 Oct 2026 07:28:00 GMT") — some CDNs use this
 *  - absent — check x-ratelimit-reset-requests / x-ratelimit-reset-tokens
 *    (OpenAI's convention) as a fallback. Capped at 5 minutes so a
 *    misconfigured server can't stall the swarm indefinitely.
 */
function parseRetryAfter(headers: Headers): number | undefined {
  const raw = headers.get("retry-after");
  if (raw) {
    // Try numeric seconds first.
    const secs = Number(raw);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 300_000);
    // Try HTTP-date.
    const date = Date.parse(raw);
    if (Number.isFinite(date)) {
      const ms = date - Date.now();
      if (ms > 0) return Math.min(ms, 300_000);
    }
  }
  // OpenAI x-ratelimit-reset-* headers (seconds until reset, e.g. "1s", "200ms").
  for (const h of ["x-ratelimit-reset-requests", "x-ratelimit-reset-tokens"]) {
    const v = headers.get(h);
    if (!v) continue;
    const ms = v.endsWith("ms") ? Number(v.slice(0, -2)) : Number(v.replace(/s$/, "")) * 1000;
    if (Number.isFinite(ms) && ms > 0) return Math.min(ms, 300_000);
  }
  return undefined;
}

/**
 * One streaming chat-completions call with retries, behind the global gate.
 * The retry backoff sleeps OUTSIDE the gate so a waiting call never holds a
 * concurrency slot.
 */
export async function chat(cfg: SwarmConfig, o: ChatOpts): Promise<ChatResult> {
  const gate = gateFor(cfg);
  let lastErr: unknown;
  const attempts = 4;
  for (let i = 0; i < attempts; i++) {
    await gate.acquire(o.priority ?? "normal", o.signal);
    try {
      const res = await chatOnce(cfg, o);
      gate.reportSuccess();
      return res;
    } catch (e) {
      lastErr = e;
      if (e instanceof ApiError && e.status === 429) gate.reportRateLimit(e.retryAfterMs);
      if (!retryable(e) || i === attempts - 1) throw e;
    } finally {
      gate.release();
    }
    const backoff = [1500, 5000, 15000][i] ?? 15000;
    await sleep(backoff + Math.random() * 1000);
    if (o.signal?.aborted) throw new CancelledError();
  }
  throw lastErr;
}


/**
 * Transform a JSON Schema to OpenAI Structured Outputs strict mode:
 *  - `additionalProperties: false` on every object
 *  - all properties listed in `required`
 *  - originally-optional properties become nullable (type includes "null")
 *
 * Returns null when the schema uses features strict mode doesn't support
 * ($ref, oneOf/anyOf/allOf, patternProperties, etc.) — the caller then omits
 * `strict: true` for that tool. Recursive up to depth 5; deeper nesting bails.
 */
export function toStrictSchema(schema: Record<string, unknown>, depth = 0): Record<string, unknown> | null {
  if (depth > 5 || typeof schema !== "object" || schema === null) return null;
  // Bail on unsupported features.
  if (schema.$ref || schema.oneOf || schema.anyOf || schema.allOf || schema.patternProperties) return null;

  const out: Record<string, unknown> = {};
  if (typeof schema.description === "string") out.description = schema.description;
  if (Array.isArray(schema.enum)) out.enum = schema.enum;

  // Object schema
  if (schema.type === "object" || schema.properties) {
    const props = schema.properties as Record<string, Record<string, unknown>> | undefined;
    if (!props || typeof props !== "object") return null;
    const required = new Set<string>((schema.required as string[]) ?? []);
    const strictProps: Record<string, unknown> = {};
    const strictRequired: string[] = [];
    for (const [key, propSchema] of Object.entries(props)) {
      if (typeof propSchema !== "object" || propSchema === null) return null;
      const transformed = toStrictSchema(propSchema as Record<string, unknown>, depth + 1);
      if (transformed === null) return null;
      if (!required.has(key)) {
        // Make optional properties nullable so the model can send null.
        const t = transformed.type;
        const types = Array.isArray(t) ? [...new Set([...t, "null"])] : t ? [t, "null"] : ["null"];
        strictProps[key] = { ...transformed, type: types.length === 1 ? types[0] : types };
      } else {
        strictProps[key] = transformed;
      }
      strictRequired.push(key);
    }
    out.type = "object";
    out.properties = strictProps;
    out.required = strictRequired;
    out.additionalProperties = false;
    return out;
  }

  // Array schema
  if (schema.type === "array" || schema.items) {
    const items = schema.items as Record<string, unknown> | undefined;
    if (!items || typeof items !== "object") return null;
    const transformedItems = toStrictSchema(items, depth + 1);
    if (transformedItems === null) return null;
    out.type = "array";
    out.items = transformedItems;
    return out;
  }

  // Primitive type
  if (typeof schema.type === "string") {
    out.type = schema.type;
    return out;
  }

  // Unknown structure — can't safely transform.
  return null;
}

async function chatOnce(cfg: SwarmConfig, o: ChatOpts): Promise<ChatResult> {
  const provider = providerOf(cfg);
  if (!cfg.apiKey && provider.keyRequired) {
    throw new ApiError(
      401,
      `No ${provider.label} API key configured. Run \`swarm config set apiKey ...\` or open Settings in the UI.`
    );
  }
  if (o.signal?.aborted) throw new CancelledError();

  // DeepSeek's thinking protocol (the `thinking` body field + reasoning_content
  // echo) is provider-specific; unknown body params are hard 400s elsewhere.
  const dsThinking = provider.deepseekThinking;
  const body: Record<string, unknown> = {
    model: o.model,
    messages: sanitizeMessages(o.messages, o.thinking && dsThinking),
    stream: true,
    stream_options: { include_usage: true },
    [provider.maxTokensParam]: o.maxTokens ?? 16384,
  };
  if (dsThinking) body.thinking = { type: o.thinking ? "enabled" : "disabled" };
  const effort = o.thinking ? mapEffort(o.reasoningEffort, provider) : undefined;
  if (effort) body.reasoning_effort = effort;
  if (o.tools?.length) {
    const useStrict = providerOf(cfg).strictToolCalls === true;
    body.tools = o.tools.map((t) => {
      const fn: Record<string, unknown> = {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      };
      if (useStrict) {
        const strict = toStrictSchema(t.parameters as Record<string, unknown>);
        if (strict) {
          fn.parameters = strict;
          fn.strict = true;
        }
      }
      return { type: "function", function: fn };
    });
    if (
      o.toolChoice === "none" ||
      o.toolChoice === "auto" ||
      o.toolChoice === "required" ||
      o.toolChoice === undefined
    ) {
      body.tool_choice = o.toolChoice ?? "auto";
    } else {
      body.tool_choice = { type: "function", function: { name: o.toolChoice } };
    }
  }

  const ac = new AbortController();
  const onOuterAbort = () => ac.abort();
  o.signal?.addEventListener("abort", onOuterAbort, { once: true });

  // A local model loading cold can take minutes before its first token — give
  // local providers a much longer idle window so a slow prefill isn't aborted as
  // a hung request. The hard ceiling (requestTimeoutMs) still bounds the call.
  const idleMs = providerOf(cfg).local ? Math.max(cfg.idleTimeoutMs, 600_000) : cfg.idleTimeoutMs;
  let lastActivity = Date.now();
  const idleTimer = setInterval(() => {
    if (Date.now() - lastActivity > idleMs) ac.abort();
  }, 5000);
  const hardTimer = setTimeout(() => ac.abort(), cfg.requestTimeoutMs);

  // Declare streaming accumulators outside the try so the catch block can
  // check them for partial-content recovery on a mid-stream disconnect.
  let content = "";
  let reasoning = "";
  let finishReason = "stop";
  let usage: Usage = { promptTokens: 0, completionTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 };
  const calls = new Map<number, { id: string; name: string; args: string }>();

  try {
    const base = cfg.baseUrl.replace(/\/+$/, "");
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
    if (cfg.provider === "openrouter") headers["x-title"] = "agentswarm";
    const res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: ac.signal,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      const ra = Number(res.headers.get("retry-after"));
      throw new ApiError(res.status, text, Number.isFinite(ra) && ra >= 0 ? ra * 1000 : undefined);
    }
    if (!res.body) throw new ApiError(0, "empty response body");

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";

    const handleLine = (line: string) => {
      const s = line.trim();
      if (!s.startsWith("data:")) return;
      const payload = s.slice(5).trim();
      if (!payload || payload === "[DONE]") return;
      let chunk: any;
      try {
        chunk = JSON.parse(payload);
      } catch {
        return;
      }
      if (chunk.usage) usage = normalizeUsage(chunk.usage);
      const choice = chunk.choices?.[0];
      if (!choice) return;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const delta = choice.delta || {};
      // reasoning_content: DeepSeek / MiniMax. reasoning: OpenRouter / LM Studio.
      const think = typeof delta.reasoning_content === "string" && delta.reasoning_content
        ? delta.reasoning_content
        : typeof delta.reasoning === "string" && delta.reasoning
          ? delta.reasoning
          : "";
      if (think) {
        reasoning += think;
        o.onDelta?.({ think });
      }
      if (typeof delta.content === "string" && delta.content) {
        content += delta.content;
        o.onDelta?.({ text: delta.content });
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          const cur = calls.get(idx) ?? { id: "", name: "", args: "" };
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.name = tc.function.name;
          if (tc.function?.arguments) cur.args += tc.function.arguments;
          calls.set(idx, cur);
        }
      }
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      lastActivity = Date.now();
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        handleLine(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
    }
    if (buf) handleLine(buf);

    const toolCalls: ToolCall[] = [...calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([i, c]) => ({
        id: c.id || `call_${i}`,
        type: "function" as const,
        function: { name: c.name, arguments: c.args || "{}" },
      }))
      .filter((c) => c.function.name);

    if (!usage.promptTokens && !usage.completionTokens) {
      // Usage chunk missing — estimate so budgets still move. 3.0 chars/token
      // is a better middle ground than 3.5 (code-heavy prompts are ~2.5, prose
      // ~4.0; the average across mixed agent traffic is closer to 3.0).
      // Tool-call arguments and reasoning are code-like (denser), so they use
      // a lower ratio. The estimate is conservative (overestimates slightly)
      // so budgets trigger a touch early rather than a touch late.
      const inChars = o.messages.reduce((n, m) => {
        const base = m.content?.length ?? 0;
        const toolArgs = m.tool_calls?.reduce((s, tc) => s + tc.function.arguments.length, 0) ?? 0;
        return n + base + toolArgs;
      }, 0);
      const outChars = content.length;
      const outThinkChars = reasoning.length;
      usage = {
        promptTokens: Math.ceil(inChars / 3.0),
        completionTokens: Math.ceil(outChars / 3.0) + Math.ceil(outThinkChars / 2.5),
        cacheHitTokens: 0,
        cacheMissTokens: Math.ceil(inChars / 3.0),
      };
    }

    return { content, reasoning, toolCalls, finishReason, usage };
  } catch (e) {
    if (o.signal?.aborted) throw new CancelledError();
    // Streaming error recovery: if the connection dropped mid-stream but we
    // already accumulated prose content (and no tool calls — incomplete JSON
    // is dangerous), return the partial result instead of failing. The agent
    // loop's nudge logic can handle incomplete prose; a full retry would waste
    // the tokens already received. Only applies when the response has content
    // (not an empty stream) and no tool calls (which need complete JSON).
    if (content && !calls.size && finishReason !== "stop") {
      // Estimate usage for the partial content so budgets still move.
      if (!usage.promptTokens && !usage.completionTokens) {
        const inChars = o.messages.reduce((n, m) => n + (m.content?.length ?? 0), 0);
        usage = {
          promptTokens: Math.ceil(inChars / 3.0),
          completionTokens: Math.ceil(content.length / 3.0),
          cacheHitTokens: 0,
          cacheMissTokens: Math.ceil(inChars / 3.0),
        };
      }
      return { content, reasoning, toolCalls: [], finishReason: "length", usage };
    }
    throw e;
  } finally {
    clearInterval(idleTimer);
    clearTimeout(hardTimer);
    o.signal?.removeEventListener("abort", onOuterAbort);
  }
}

export function isFatalAuthError(e: unknown): boolean {
  if (e instanceof ApiError) return e.status === 401 || e.status === 403;
  if (e instanceof Error) return /no \S+ api key/i.test(e.message);
  return false;
}

/**
 * Cheap auth preflight. Hits /models (no generation cost) and classifies the
 * result so callers can give the operator an instant, clear error instead of a
 * phantom run. Returns "ok" on success, "invalid" only on explicit 401/403,
 * and "unknown" for anything else (never block on transient/unsupported).
 */
export async function validateAuth(
  cfg: SwarmConfig
): Promise<{ status: "ok" | "invalid" | "unknown"; message?: string }> {
  const provider = providerOf(cfg);
  if (!cfg.apiKey && provider.keyRequired) {
    return { status: "invalid", message: `No ${provider.label} API key configured.` };
  }
  try {
    const base = cfg.baseUrl.replace(/\/+$/, "");
    const headers: Record<string, string> = {};
    if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
    const res = await fetch(`${base}/models`, {
      headers,
      signal: AbortSignal.timeout(12000),
    });
    if (res.ok) return { status: "ok" };
    const body = await res.text().catch(() => "");
    if (res.status === 401 || res.status === 403) {
      return { status: "invalid", message: extractApiMessage(body) || "API key rejected (401)." };
    }
    return { status: "unknown", message: `HTTP ${res.status}` };
  } catch (e) {
    return { status: "unknown", message: errMsg(e) };
  }
}

function extractApiMessage(body: string): string {
  try {
    const j = JSON.parse(body);
    return j?.error?.message || j?.message || "";
  } catch {
    return body.slice(0, 200);
  }
}

export async function listModels(cfg: SwarmConfig): Promise<string[]> {
  const base = cfg.baseUrl.replace(/\/+$/, "");
  const headers: Record<string, string> = {};
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
  // Ollama: prefer the native /api/tags — it's the canonical list of *pulled*
  // models and stays populated even when the OpenAI-compat /v1/models shim is
  // empty. Fall through to /v1/models on any failure.
  if (cfg.provider === "ollama") {
    try {
      const tags = await ollamaTags(base, headers);
      if (tags.length) return tags;
    } catch {
      /* fall back to /v1/models below */
    }
  }
  const res = await fetch(`${base}/models`, {
    headers,
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new ApiError(res.status, await res.text().catch(() => ""));
  const data: any = await res.json();
  return (data.data || []).map((m: any) => m.id).filter(Boolean);
}

/** Ollama's native pulled-model endpoint, derived from the OpenAI-compat base (…:11434/v1 → …:11434/api/tags). */
export function ollamaTagsUrl(base: string): string {
  return `${base.replace(/\/+$/, "").replace(/\/v1$/, "")}/api/tags`;
}

/** Pulled Ollama models via the native /api/tags (returns model names). */
async function ollamaTags(base: string, headers: Record<string, string>): Promise<string[]> {
  const res = await fetch(ollamaTagsUrl(base), { headers, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new ApiError(res.status, await res.text().catch(() => ""));
  const data: any = await res.json();
  return (data.models || []).map((m: any) => m.name).filter(Boolean);
}
