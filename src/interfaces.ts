/**
 * Dependency injection interfaces for the Executor. Defined as narrow
 * interfaces so the orchestration logic can be tested in isolation with mock
 * implementations, without spinning up a real LLM endpoint or git repo.
 *
 * In production, the executor uses the real implementations (chat from
 * deepseek.ts, git ops from codeintel.ts). In tests, these can be injected
 * via the constructor's opts parameter.
 */
import { SwarmConfig } from "./config";
import { ChatOpts, ChatResult } from "./deepseek";
import { SandboxRuntime } from "./sandbox";
import { Task } from "./types";

/**
 * LLM chat client: a function matching the signature of `chat()` from
 * deepseek.ts. Inject a mock to test orchestration logic without real API calls.
 */
export type ChatClient = (cfg: SwarmConfig, o: ChatOpts) => Promise<ChatResult>;

/**
 * Git operations interface: the subset of codeintel.ts functions the executor
 * uses for commit-on-green, worktree management, and resets. Inject a mock to
 * test code-mode logic without a real git repo.
 */
export interface GitOps {
  commitGreen: (exec: SandboxRuntime["exec"], workdir: string, message: string, signal: AbortSignal, files?: string[]) => Promise<string | null>;
  addWorktree: (exec: SandboxRuntime["exec"], workdir: string, opts: { path: string; branch: string; signal: AbortSignal }) => Promise<string | null>;
  removeWorktree: (exec: SandboxRuntime["exec"], workdir: string, wtPath: string, branch: string, signal: AbortSignal) => Promise<void>;
  mergeWorktreeBranch: (exec: SandboxRuntime["exec"], workdir: string, branch: string, signal: AbortSignal) => Promise<boolean>;
  diffSince: (exec: SandboxRuntime["exec"], workdir: string, ref: string, signal: AbortSignal) => Promise<string[]>;
  resetTo: (exec: SandboxRuntime["exec"], workdir: string, sha: string, signal: AbortSignal) => Promise<boolean>;
}

/**
 * Executor dependency injection: optional overrides for the LLM client and git
 * ops. When omitted, the real implementations are used.
 */
export interface ExecutorDeps {
  chatClient?: ChatClient;
  gitOps?: GitOps;
}
