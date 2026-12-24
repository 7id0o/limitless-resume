import { spawnSync } from "node:child_process";
import { join } from "node:path";
import type { ProviderCapabilities, ProviderAdapter, LaunchSpec, LaunchOptions, ResumeOptions, ProviderProbe } from "./types.ts";
import { extractStructured, type StructuredExtraction } from "./structured.ts";
import { mergeAdapterArgs } from "./argv.ts";

/**
 * OpenCode adapter (SST / opencode.ai).
 * Verified against opencode 1.19.6 (2026-11-19) and re-checked against the
 * installed opencode 2.4.5 help (2026-12-24). Version 2 keeps the same
 * interface this adapter uses and the same JSONL envelope
 * (`{type, timestamp, sessionID, ...}` with step_start/step_finish/text/
 * tool_use/error), so no argv or parser change was needed:
 *   opencode run --format json "<prompt>"     — NDJSON events, one per line
 *   opencode run --session <ses_id> "<msg>"   — resume the EXACT session
 *   opencode session list --format json       — exact ids for the workspace
 * Every run event carries `sessionID` (`ses_…`), so headless identity is
 * captured from the provider itself — never guessed from a "latest" listing.
 * TUI identity: a fresh interactive TUI does not emit that JSON envelope; this
 * adapter therefore does not claim automatic continuation while a TUI stays
 * open. `--session <id>` can reopen a previously identified conversation.
 * Version 2 note: `--session <id>` CREATES the session when the id is unknown,
 * so a stale id can start a new conversation instead of failing. `listSessions`
 * exposes the exact ids for that check; the supervisor does not select a
 * conversation from a listing.
 *
 * Quota: OpenCode surfaces provider errors through structured `error` events or
 * plain text. The shared versioned rules remain the fallback; no provider
 * bypass, approval grant, or `--auto` flag is ever injected.
 */

const DEFAULT_CONTINUATION = "Continue the original unfinished task using the existing conversation and current project state. Preserve all previous requirements and decisions. Check what has already been completed before making changes. Do not redo finished work or repeat potentially destructive operations. Continue from the last verified point. Stop if explicit user authorization is required.";

function bin(over?: string): string { return over ?? "opencode"; }

export class OpenCodeAdapter implements ProviderAdapter {
  id = "opencode" as const;
  displayName = "OpenCode";
  verifiedAgainstVersion = "2.4.5";
  capabilities: ProviderCapabilities = {
    nonInteractive: true,
    interactivePty: true,
    structuredEvents: true,
    resumeById: "both",
    resumeByLatest: true,
    queueSync: false,
    ptyInjection: false,
    sessionAccessibilityProbe: "native-list",
    interactiveResumePrompt: true,
  };

  /** Last bin path that answered --version (a Windows npm shim can shadow PATH). */
  private resolvedBin?: string;

  private candidates(override?: string): string[] {
    if (override) return [override];
    const out = ["opencode"];
    if (process.platform === "win32") {
      const appData = process.env.APPDATA;
      if (appData) out.push(join(appData, "npm", "opencode.cmd"));
    }
    return out;
  }

  async probe(binOverride?: string): Promise<ProviderProbe> {
    let last = "not found";
    for (const candidate of this.candidates(binOverride)) {
      try {
        const r = spawnSync(candidate, ["--version"], { encoding: "utf8", timeout: 15000, shell: process.platform === "win32" });
        const v = (r.stdout ?? "").trim();
        if (r.status === 0 && v) {
          this.resolvedBin = candidate;
          return { available: true, version: v.replace(/^opencode\s*/i, ""), binPath: candidate };
        }
        last = r.stderr?.trim() || `exit ${r.status}`;
      } catch (e) {
        last = `not found: ${String(e)}`;
      }
    }
    return { available: false, detail: last };
  }

  launch(opts: LaunchOptions): LaunchSpec {
    const binPath = this.resolvedBin ?? bin(opts.binOverride);
    const extra = mergeAdapterArgs(undefined, opts.adapterArgs);
    if (opts.mode === "non-interactive") {
      const argv = [binPath, "run", "--format", "json", ...extra];
      if (opts.sessionRef) argv.push("--session", opts.sessionRef);
      if (opts.prompt) argv.push(opts.prompt);
      return { argv, cwd: opts.workspace, usePty: false, streamFormat: "jsonl" };
    }
    // TUI: the project is the working directory (cwd). `--prompt` is the
    // documented initial-prompt flag; a positional token would be parsed as a
    // project path instead.
    const argv = [binPath, ...extra];
    if (opts.sessionRef) argv.push("--session", opts.sessionRef);
    if (opts.prompt) argv.push("--prompt", opts.prompt);
    return { argv, cwd: opts.workspace, usePty: true, streamFormat: "text" };
  }

  resumeExec(opts: ResumeOptions): LaunchSpec {
    const argv = [this.resolvedBin ?? bin(opts.binOverride), "run", "--format", "json", ...mergeAdapterArgs(undefined, opts.adapterArgs)];
    argv.push("--session", opts.sessionRef, opts.continuation);
    return { argv, cwd: opts.workspace, usePty: false, streamFormat: "jsonl" };
  }

  parseStreamLine(line: string): StructuredExtraction {
    return extractStructured("opencode", line);
  }

  /**
   * Exact session ids for diagnostics/contract tests. Read-only; this is never
   * used to pick a "latest" conversation for recovery.
   */
  listSessions(workspace: string, binOverride?: string): Array<{ id: string; title?: string; directory?: string; updated?: number }> {
    try {
      const r = spawnSync(this.resolvedBin ?? bin(binOverride), ["session", "list", "--format", "json"], {
        cwd: workspace, encoding: "utf8", timeout: 30_000, shell: process.platform === "win32",
      });
      if (r.status !== 0) return [];
      const parsed: unknown = JSON.parse(r.stdout ?? "[]");
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((s): s is Record<string, unknown> => !!s && typeof s === "object" && typeof (s as Record<string, unknown>).id === "string")
        .map(s => ({ id: String(s.id), title: typeof s.title === "string" ? s.title : undefined, directory: typeof s.directory === "string" ? s.directory : undefined, updated: typeof s.updated === "number" ? s.updated : undefined }));
    } catch { return []; }
  }

  readyMarkers(): RegExp[] { return [/^\s*[>❯]\s*/m, /Ask anything/i, /\/help/i]; }

  continuationPrompt(): string { return DEFAULT_CONTINUATION; }
}
