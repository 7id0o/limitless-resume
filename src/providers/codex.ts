import { spawnSync } from "node:child_process";
import type { ProviderCapabilities, ProviderAdapter, LaunchSpec, LaunchOptions, ResumeOptions, ProviderProbe, PrepareSessionRefOptions } from "./types.ts";
import { extractStructured, type StructuredExtraction } from "./structured.ts";
import { mergeAdapterArgs } from "./argv.ts";
import { createCodexThread, type CodexApprovalPolicy, type CodexSandboxMode } from "./codexThread.ts";

/**
 * OpenAI Codex CLI adapter.
 * Verified against codex-cli 0.161.0 (2026-10); `exec resume --help` flag
 * surface and the `exec resume <id> <prompt> --json --skip-git-repo-check`
 * argv shape re-probed live against codex-cli 0.180.0 (2026-12-24), and before
 * that 0.170.0 (2026-11-21) and 0.163.0 (2026-10-18): every flag this adapter
 * uses (`exec --json --skip-git-repo-check`, `exec resume <id> <prompt>`,
 * `queue --thread --message`) is still listed by 0.180.0 help, and the
 * launcher reaches thread resolution and fails cleanly ("no rollout found")
 * for a nonexistent id, i.e. parse/flag validation provably precedes billing.
 *   codex exec [PROMPT]          — non-interactive, `--json` emits JSONL events
 *   codex exec resume <ID> [P]   — non-interactive exact-session resume
 *   codex exec resume --last     — not used when an exact id exists
 *   codex resume [ID]            — interactive resume (picker unless id given)
 *   codex queue --thread T --message M — queue for a live session
 * Event schema (thread_id / turn.completed / turn.failed) is treated as
 * best-effort: unknown JSONL is ignored, textual rules remain the fallback.
 */

const DEFAULT_CONTINUATION = "Continue the original unfinished task using the existing conversation and current project state. Preserve all previous requirements and decisions. Check what has already been completed before making changes. Do not redo finished work or repeat potentially destructive operations. Continue from the last verified point. Stop if explicit user authorization is required.";

function bin(over?: string): string { return over ?? "codex"; }

function isSandboxMode(value: string): value is CodexSandboxMode {
  return value === "read-only" || value === "workspace-write" || value === "danger-full-access";
}

function isApprovalPolicy(value: string): value is CodexApprovalPolicy {
  return value === "untrusted" || value === "on-request" || value === "never";
}

function codexThreadOptions(args: string[]): {
  model?: string;
  sandbox?: CodexSandboxMode;
  approvalPolicy?: CodexApprovalPolicy;
} {
  let model: string | undefined;
  let sandbox: CodexSandboxMode | undefined;
  let approvalPolicy: CodexApprovalPolicy | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") break;
    if (arg === "--yolo" || arg === "--dangerously-bypass-approvals-and-sandbox") {
      sandbox = "danger-full-access";
      approvalPolicy = "never";
      continue;
    }
    if (arg === "--full-auto") {
      sandbox = "workspace-write";
      approvalPolicy = "on-request";
      continue;
    }
    if (arg === "--model" || arg === "-m") {
      const value = args[++i];
      if (value) model = value;
      continue;
    }
    if (arg.startsWith("--model=")) {
      const value = arg.slice("--model=".length);
      if (value) model = value;
      continue;
    }
    if (arg === "--sandbox" || arg === "-s") {
      const value = args[++i];
      if (value && isSandboxMode(value)) sandbox = value;
      continue;
    }
    if (arg.startsWith("--sandbox=")) {
      const value = arg.slice("--sandbox=".length);
      if (isSandboxMode(value)) sandbox = value;
      continue;
    }
    if (arg === "--ask-for-approval" || arg === "-a") {
      const value = args[++i];
      if (value && isApprovalPolicy(value)) approvalPolicy = value;
      continue;
    }
    if (arg.startsWith("--ask-for-approval=")) {
      const value = arg.slice("--ask-for-approval=".length);
      if (isApprovalPolicy(value)) approvalPolicy = value;
    }
  }

  return { model, sandbox, approvalPolicy };
}

/**
 * Recognise the native `codex [flags] resume <thread-id>` form inside
 * forwarded adapter args (e.g. `limitless codex -- --yolo resume <id>`).
 * The explicit thread id becomes the supervised identity, and the `resume <id>`
 * pair is removed from the persisted flags so exact-session continuation
 * (`codex <flags> exec resume <id> ...`) never carries a nested `resume`.
 * A bare `resume` without an id (interactive picker) is reported as received
 * with no id, because the exact conversation is unknown before the picker runs.
 */
export function splitExplicitCodexResume(args: string[]): {
  adapterArgs: string[];
  sessionRef?: string;
  receivedResume: boolean;
} {
  const adapterArgs: string[] = [];
  let sessionRef: string | undefined;
  let receivedResume = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "resume" && !receivedResume) {
      receivedResume = true;
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        sessionRef = next;
        i++;
      }
      continue;
    }
    adapterArgs.push(arg);
  }
  return { adapterArgs, sessionRef, receivedResume };
}

export class CodexAdapter implements ProviderAdapter {
  id = "codex" as const;
  displayName = "OpenAI Codex CLI";
  verifiedAgainstVersion = "0.180.0";
  capabilities: ProviderCapabilities = {
    nonInteractive: true,
    interactivePty: true,
    structuredEvents: true,
    resumeById: "both",
    resumeByLatest: true,
    queueSync: true,
    ptyInjection: true,
    sessionAccessibilityProbe: "resume-dry",
    interactiveResumePrompt: true,
  };

  async probe(binOverride?: string): Promise<ProviderProbe> {
    try {
      const r = spawnSync(bin(binOverride), ["--version"], { encoding: "utf8", timeout: 10000, shell: process.platform === "win32" });
      const v = (r.stdout ?? "").trim();
      if (r.status === 0 && v) {
        return { available: true, version: v.replace(/^codex[- ]?cli\s*/i, ""), binPath: bin(binOverride) };
      }
      return { available: false, detail: r.stderr?.trim() || `exit ${r.status}` };
    } catch (e) {
      return { available: false, detail: `not found: ${String(e)}` };
    }
  }

  async prepareSessionRef(opts: PrepareSessionRefOptions): Promise<string | undefined> {
    const threadOpts = codexThreadOptions(opts.adapterArgs ?? []);
    const handle = await createCodexThread({
      cwd: opts.workspace,
      binOverride: opts.binOverride,
      name: `limitless-${opts.sessionId ?? Date.now().toString(36)}`,
      ...threadOpts,
    });
    return handle.threadId;
  }

  launch(opts: LaunchOptions): LaunchSpec {
    // Global codex flags (e.g. --model) precede the `exec` subcommand and are
    // passed through as separate argv elements — never joined or re-split.
    const argv: string[] = [bin(opts.binOverride), ...(opts.adapterArgs ?? [])];
    if (opts.mode === "non-interactive") {
      argv.push("exec", "--json", "--skip-git-repo-check");
      if (opts.sessionRef) {
        argv.push("resume", opts.sessionRef);
        if (opts.prompt) argv.push(opts.prompt);
      } else if (opts.prompt) {
        argv.push(opts.prompt);
      }
    } else if (opts.sessionRef) {
      argv.push("resume", opts.sessionRef);
      if (opts.prompt) argv.push(opts.prompt);
    } else if (opts.prompt) {
      argv.push(opts.prompt);
    }
    return {
      argv,
      cwd: opts.workspace,
      usePty: opts.mode === "interactive",
      streamFormat: opts.mode === "non-interactive" ? "jsonl" : "text",
    };
  }

  resumeExec(opts: ResumeOptions): LaunchSpec {
    // Per-session adapter args ride along on continuation deliveries too, so a
    // resumed conversation runs with the same options it was started with.
    const argv = [
      bin(opts.binOverride),
      ...mergeAdapterArgs(undefined, opts.adapterArgs),
      "exec", "resume", opts.sessionRef, opts.continuation, "--json", "--skip-git-repo-check",
    ];
    return { argv, cwd: opts.workspace, usePty: false, streamFormat: "jsonl" };
  }

  queue(opts: { sessionRef: string; message: string; binOverride?: string }): { argv: string[] } {
    return { argv: [bin(opts.binOverride), "queue", "--thread", opts.sessionRef, "--message", opts.message] };
  }

  parseStreamLine(line: string): StructuredExtraction {
    return extractStructured("codex", line);
  }

  readyMarkers(): RegExp[] {
    // Codex TUI readiness (best-effort; injection is last-resort and opt-in).
    return [/^\s*[>❯›]\s*/m, /Token usage:/i, /To escape or exit the cli/i];
  }

  continuationPrompt(): string { return DEFAULT_CONTINUATION; }
}
