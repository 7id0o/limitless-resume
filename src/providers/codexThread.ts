import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { statSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { resolveExecutable } from "../supervisor/process.ts";
import { VERSION } from "../core/version.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const ROLLOUT_WAIT_MS = 10_000;
const NAME_SET_TIMEOUT_MS = 4_000;
const SHUTDOWN_GRACE_MS = 1_500;
const SHUTDOWN_KILL_MS = 750;
const STDERR_LIMIT = 8_192;

export type CodexSandboxMode = "read-only" | "workspace-write" | "danger-full-access";
export type CodexApprovalPolicy = "untrusted" | "on-request" | "never";

export interface CodexThreadOptions {
  cwd: string;
  name: string;
  binOverride?: string;
  model?: string;
  sandbox?: CodexSandboxMode;
  approvalPolicy?: CodexApprovalPolicy;
  timeoutMs?: number;
}

export interface CodexThreadHandle {
  threadId: string;
  rolloutPath?: string;
}

export class CodexThreadError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "CodexThreadError";
  }
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(reason: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface RpcMessage {
  id?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string };
}

export async function createCodexThread(opts: CodexThreadOptions): Promise<CodexThreadHandle> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const executable = resolveExecutable(opts.binOverride ?? "codex");
  const useShell = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(executable);
  const child = spawn(executable, ["app-server", "--listen", "stdio://"], {
    cwd: opts.cwd,
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    shell: useShell,
  }) as ChildProcessWithoutNullStreams;

  const pending = new Map<number, PendingRequest>();
  let nextId = 0;
  let stdoutBuffer = "";
  let stderr = "";
  let stopped = false;
  let exitMessage: CodexThreadError | undefined;

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");

  const failAll = (reason: Error): void => {
    for (const [id, request] of pending) {
      clearTimeout(request.timer);
      pending.delete(id);
      request.reject(reason);
    }
  };

  const terminate = (reason: CodexThreadError): void => {
    if (exitMessage) return;
    exitMessage = reason;
    failAll(reason);
  };

  child.stdout.on("data", (chunk: string) => {
    stdoutBuffer += chunk;
    for (;;) {
      const newline = stdoutBuffer.indexOf("\n");
      if (newline < 0) break;
      const line = stdoutBuffer.slice(0, newline).replace(/\r$/, "");
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      if (!line.trim()) continue;
      let message: RpcMessage;
      try {
        message = JSON.parse(line) as RpcMessage;
      } catch {
        continue;
      }
      if (typeof message.id !== "number") continue;
      const request = pending.get(message.id);
      if (!request) continue;
      pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) {
        const detail = message.error.message ?? "request failed";
        request.reject(new CodexThreadError(detail));
      } else {
        request.resolve(message.result);
      }
    }
  });
  child.stderr.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-STDERR_LIMIT);
  });
  child.stdin.on("error", () => {});
  child.on("error", (error) => {
    terminate(new CodexThreadError(`failed to start codex app-server: ${error.message}`, { cause: error }));
  });
  child.on("exit", (code, signal) => {
    stopped = true;
    terminate(new CodexThreadError(
      `codex app-server exited before the thread was ready (code=${String(code)}, signal=${String(signal)})${stderr ? `: ${stderr.trim()}` : ""}`,
    ));
  });

  const request = (method: string, params?: unknown, timeoutOverrideMs?: number): Promise<unknown> => {
    if (exitMessage) return Promise.reject(exitMessage);
    if (stopped) return Promise.reject(new CodexThreadError("codex app-server has exited"));
    const remaining = deadline - Date.now();
    if (remaining <= 0) return Promise.reject(new CodexThreadError(`codex app-server timed out before ${method}`));
    const timeoutMs = timeoutOverrideMs === undefined ? remaining : Math.min(remaining, timeoutOverrideMs);
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new CodexThreadError(`codex app-server ${method} timed out`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        reject(new CodexThreadError(`failed to write ${method} to codex app-server`, { cause: error }));
      }
    });
  };

  const notify = (method: string): void => {
    if (exitMessage || stopped) return;
    try {
      child.stdin.write(`${JSON.stringify({ method })}\n`);
    } catch {
    }
  };

  const shutdown = async (): Promise<void> => {
    if (stopped) return;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    try { child.stdin.end(); } catch { }
    await Promise.race([exited, delay(SHUTDOWN_GRACE_MS)]);
    if (!stopped) {
      try { child.kill("SIGKILL"); } catch { }
      await Promise.race([exited, delay(SHUTDOWN_KILL_MS)]);
    }
  };

  try {
    await request("initialize", {
      clientInfo: { name: "limitless-resume", version: VERSION },
      capabilities: { experimentalApi: true },
    });
    notify("initialized");

    const startParams: Record<string, unknown> = { cwd: opts.cwd, ephemeral: false };
    if (opts.model) startParams.model = opts.model;
    if (opts.sandbox) startParams.sandbox = opts.sandbox;
    if (opts.approvalPolicy) startParams.approvalPolicy = opts.approvalPolicy;

    const started = await request("thread/start", startParams) as {
      thread?: { id?: unknown; path?: unknown };
    };
    const threadId = started?.thread?.id;
    if (typeof threadId !== "string" || threadId.length === 0) {
      throw new CodexThreadError("codex app-server returned no thread id");
    }

    const name = opts.name.trim();
    // The app-server's thread id IS the exact conversation identity. Naming and
    // the rollout file are persistence aids, not identity: a loaded machine can
    // delay either past its timeout. Never discard a valid thread id because a
    // cosmetic RPC/file was slow — that made the first interactive TUI launch
    // without a saved id and become unrecoverable at the quota wake.
    if (name) {
      const nameRequest = request("thread/name/set", { threadId, name }, NAME_SET_TIMEOUT_MS);
      void nameRequest.catch(() => {});
    }

    const rolloutPath = typeof started?.thread?.path === "string" ? started.thread.path : undefined;
    if (rolloutPath) await waitForRollout(rolloutPath);

    return { threadId, rolloutPath };
  } finally {
    await shutdown();
  }
}

async function waitForRollout(path: string): Promise<void> {
  // Best-effort: give Codex a moment to write the rollout, but return the
  // already-valid thread id if the file is slow. Resume uses the id.
  const deadline = Date.now() + ROLLOUT_WAIT_MS;
  while (Date.now() < deadline) {
    try {
      if (statSync(path).size > 0) return;
    } catch {
    }
    await delay(50);
  }
}
