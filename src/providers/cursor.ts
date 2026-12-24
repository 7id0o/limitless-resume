import { spawnSync } from "node:child_process";
import type { ProviderCapabilities, ProviderAdapter, LaunchSpec, LaunchOptions, ResumeOptions, ProviderProbe } from "./types.ts";
import { extractStructured, type StructuredExtraction } from "./structured.ts";
import { mergeAdapterArgs } from "./argv.ts";

/**
 * Cursor Agent CLI adapter (cursor.com/docs/cli).
 * Documented surface (2026-11):
 *   cursor-agent -p "<prompt>" --output-format stream-json
 *   cursor-agent --resume <chat-id>        (interactive)
 *   cursor-agent -p --resume <chat-id> ... (headless)
 * `system/init` and the terminal `result` event both carry `session_id`; the
 * adapter captures that exact id and never selects a "latest" chat.
 *
 * VERIFICATION: the Cursor CLI is NOT installed in this environment. The
 * adapter is implemented from the official parameter/output-format docs and is
 * reported as NOT VERIFIED by the capability matrix until a real run proves
 * identity + continuation. No GUI/IDE automation exists here by design.
 */

const DEFAULT_CONTINUATION = "Continue the original unfinished task using the existing conversation and current project state. Preserve all previous requirements and decisions. Check what has already been completed before making changes. Do not redo finished work or repeat potentially destructive operations. Continue from the last verified point. Stop if explicit user authorization is required.";

function bin(over?: string): string { return over ?? "cursor-agent"; }

export class CursorAdapter implements ProviderAdapter {
  id = "cursor" as const;
  displayName = "Cursor CLI";
  verifiedAgainstVersion = "not installed (docs 2026-11)";
  capabilities: ProviderCapabilities = {
    nonInteractive: true,
    interactivePty: true,
    structuredEvents: true,
    resumeById: "both",
    resumeByLatest: true,
    queueSync: false,
    ptyInjection: false,
    sessionAccessibilityProbe: "none",
    interactiveResumePrompt: true,
  };

  /** Actual binary that answered the probe (`cursor-agent` or legacy `agent`). */
  private resolvedBin?: string;

  async probe(binOverride?: string): Promise<ProviderProbe> {
    const candidates = binOverride ? [binOverride] : ["cursor-agent", "agent"];
    let last = "";
    for (const candidate of candidates) {
      try {
        const r = spawnSync(candidate, ["--version"], { encoding: "utf8", timeout: 15000, shell: process.platform === "win32" });
        const v = (r.stdout ?? "").trim();
        if (r.status === 0 && v) {
          this.resolvedBin = candidate;
          return { available: true, version: v, binPath: candidate };
        }
        last = r.stderr?.trim() || `exit ${r.status}`;
      } catch (e) {
        last = `not found: ${String(e)}`;
      }
    }
    // A shell error such as "'agent' is not recognized" is normalised so the
    // provider list reads as a missing binary instead of raw cmd output.
    const detail = /is not recognized|command not found/i.test(last) ? "cursor-agent is not on PATH" : last;
    return { available: false, detail: detail || "cursor-agent not found" };
  }

  launch(opts: LaunchOptions): LaunchSpec {
    const extra = mergeAdapterArgs(undefined, opts.adapterArgs);
    if (opts.mode === "non-interactive") {
      const argv = [this.resolvedBin ?? bin(opts.binOverride), "-p", "--output-format", "stream-json", ...extra];
      if (opts.sessionRef) argv.push("--resume", opts.sessionRef);
      if (opts.prompt) argv.push(opts.prompt);
      return { argv, cwd: opts.workspace, usePty: false, streamFormat: "jsonl" };
    }
    const argv = [this.resolvedBin ?? bin(opts.binOverride), ...extra];
    if (opts.sessionRef) argv.push("--resume", opts.sessionRef);
    if (opts.prompt) argv.push(opts.prompt);
    return { argv, cwd: opts.workspace, usePty: true, streamFormat: "text" };
  }

  resumeExec(opts: ResumeOptions): LaunchSpec {
    return {
      argv: [
        this.resolvedBin ?? bin(opts.binOverride), "-p", "--output-format", "stream-json",
        ...mergeAdapterArgs(undefined, opts.adapterArgs),
        "--resume", opts.sessionRef, opts.continuation,
      ],
      cwd: opts.workspace, usePty: false, streamFormat: "jsonl",
    };
  }

  parseStreamLine(line: string): StructuredExtraction {
    return extractStructured("cursor", line);
  }

  readyMarkers(): RegExp[] { return [/^\s*[>❯]\s*/m, /plan mode/i, /agent mode/i]; }

  continuationPrompt(): string { return DEFAULT_CONTINUATION; }
}
