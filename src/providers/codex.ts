import { spawnSync } from "node:child_process";
import type { ProviderCapabilities, ProviderAdapter, LaunchSpec, LaunchOptions, ResumeOptions, ProviderProbe } from "./types.ts";
import { extractStructured, type StructuredExtraction } from "./structured.ts";
import { mergeAdapterArgs } from "./argv.ts";

/**
 * OpenAI Codex CLI adapter.
 * Verified against codex-cli 0.161.0 (2026-10); `exec resume --help` flag
 * surface and the `exec resume <id> <prompt> --json --skip-git-repo-check`
 * argv shape re-probed live against codex-cli 0.163.0 (2026-10-18): the
 * launcher reaches thread resolution and fails cleanly ("no rollout found")
 * for a nonexistent id, i.e. parse/flag validation provably precedes billing.
 *   codex exec [PROMPT]          — non-interactive, `--json` emits JSONL events
 *   codex exec resume <ID> [P]   — non-interactive exact-session resume
 *   codex exec resume --last     — not used when an exact id exists (spec §2)
 *   codex resume [ID]            — interactive resume (picker unless id given)
 *   codex queue --thread T --message M — queue for a live session
 * Event schema (thread_id / turn.completed / turn.failed) is treated as
 * best-effort: unknown JSONL is ignored, textual rules remain the fallback.
 */

const DEFAULT_CONTINUATION = "Continue the original unfinished task using the existing conversation and current project state. Preserve all previous requirements and decisions. Check what has already been completed before making changes. Do not redo finished work or repeat potentially destructive operations. Continue from the last verified point. Stop if explicit user authorization is required.";

function bin(over?: string): string { return over ?? "codex"; }

export class CodexAdapter implements ProviderAdapter {
  id = "codex" as const;
  displayName = "OpenAI Codex CLI";
  verifiedAgainstVersion = "0.161.0";
  capabilities: ProviderCapabilities = {
    nonInteractive: true,
    interactivePty: true,
    structuredEvents: true,
    resumeById: "both",
    resumeByLatest: true,
    queueSync: true,
    ptyInjection: true,
    sessionAccessibilityProbe: "resume-dry",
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
    } else {
      // Interactive TUI; optional positional opening prompt
      if (opts.prompt) argv.push(opts.prompt);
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
