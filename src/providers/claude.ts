import { spawnSync } from "node:child_process";
import type { ProviderCapabilities, ProviderAdapter, LaunchSpec, LaunchOptions, ResumeOptions, ProviderProbe } from "./types.ts";
import { extractStructured, type StructuredExtraction } from "./structured.ts";

/**
 * Anthropic Claude Code adapter.
 * Verified against Claude Code 2.1.263 (2026-10):
 *   claude -p --output-format=stream-json ...  — structured events incl. session_id
 *   claude --resume <session-id>               — interactive resume by id
 *   claude -c / --continue                     — continue most recent conversation
 *   claude -p --resume <id> --output-format=stream-json — non-interactive resume
 * Live probe (2026-10-18, 2.1.263): the resume argv shape is accepted and the
 * CLI emits the `stream-json` result event consumed by this adapter's parser;
 * a nonexistent session id is rejected before any API turn (cost 0, turns 0).
 * Auth/permission settings are never modified by this adapter.
 */

const DEFAULT_CONTINUATION = "Continue the original unfinished task using the existing conversation and current project state. Preserve all previous requirements and decisions. Check what has already been completed before making changes. Do not redo finished work or repeat potentially destructive operations. Continue from the last verified point. Stop if explicit user authorization is required.";

function bin(over?: string): string { return over ?? "claude"; }

export class ClaudeAdapter implements ProviderAdapter {
  id = "claude" as const;
  displayName = "Anthropic Claude Code";
  verifiedAgainstVersion = "2.1.263";
  capabilities: ProviderCapabilities = {
    nonInteractive: true,
    interactivePty: true,
    structuredEvents: true,
    resumeById: "both",
    resumeByLatest: true,
    queueSync: false,
    ptyInjection: true,
    sessionAccessibilityProbe: "none",
  };

  async probe(binOverride?: string): Promise<ProviderProbe> {
    try {
      const r = spawnSync(bin(binOverride), ["--version"], { encoding: "utf8", timeout: 10000, shell: process.platform === "win32" });
      const v = (r.stdout ?? "").trim();
      if (r.status === 0 && v) return { available: true, version: v, binPath: bin(binOverride) };
      return { available: false, detail: r.stderr?.trim() || `exit ${r.status}` };
    } catch (e) {
      return { available: false, detail: `not found: ${String(e)}` };
    }
  }

  launch(opts: LaunchOptions): LaunchSpec {
    const argv: string[] = [bin(opts.binOverride)];
    if (opts.mode === "non-interactive") {
      argv.push("-p", "--output-format=stream-json", "--verbose");
      if (opts.prompt) argv.push(opts.prompt);
    } else {
      if (opts.adapterArgs) argv.push(...opts.adapterArgs);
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
    if (opts.mode === "interactive") {
      return {
        argv: [bin(opts.binOverride), "--resume", opts.sessionRef, opts.continuation],
        cwd: opts.workspace, usePty: true, streamFormat: "text",
        stdinPrompt: opts.continuation,
      };
    }
    return {
      argv: [bin(opts.binOverride), "-p", "--resume", opts.sessionRef, "--output-format=stream-json", "--verbose", opts.continuation],
      cwd: opts.workspace, usePty: false, streamFormat: "jsonl",
    };
  }

  parseStreamLine(line: string): StructuredExtraction {
    return extractStructured("claude", line);
  }

  readyMarkers(): RegExp[] {
    // Claude Code prompt box / input readiness markers (best effort, injection last resort).
    return [/^\s*[❯>]\s*/m, /\? for shortcuts/i, /proactive/i];
  }

  continuationPrompt(): string { return DEFAULT_CONTINUATION; }
}
