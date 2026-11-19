import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { ProviderCapabilities, ProviderAdapter, LaunchSpec, LaunchOptions, ResumeOptions, ProviderProbe } from "./types.ts";
import { extractStructured, type StructuredExtraction } from "./structured.ts";
import { mergeAdapterArgs } from "./argv.ts";

/**
 * GitHub Copilot CLI adapter.
 * Current documented surface (2026-11):
 *   copilot -p "<prompt>"                 — non-interactive, exits after the run
 *   copilot --session-id <uuid>           — create/resume an EXACT session id
 *   copilot --resume=<session-id>         — restore a saved conversation
 *   copilot --output-format=json          — JSONL (schema not a documented
 *                                           stable identity contract)
 *
 * The adapter supplies a UUID at launch for deterministic identity. It does NOT
 * depend on undocumented JSON fields: stdout stays a text stream, so quota
 * classification uses the shared versioned rules. `--resume` with an explicit
 * id is always used instead of `--continue`/bare `--resume` (which can pick a
 * different conversation or open a picker).
 *
 * VERIFICATION: Copilot CLI is NOT installed here; runtime capability is
 * reported NOT VERIFIED. No `--allow-all`/`--yolo` is ever injected.
 */

const DEFAULT_CONTINUATION = "Continue the original unfinished task using the existing conversation and current project state. Preserve all previous requirements and decisions. Check what has already been completed before making changes. Do not redo finished work or repeat potentially destructive operations. Continue from the last verified point. Stop if explicit user authorization is required.";

function bin(over?: string): string { return over ?? "copilot"; }

export class CopilotAdapter implements ProviderAdapter {
  id = "copilot" as const;
  displayName = "GitHub Copilot CLI";
  verifiedAgainstVersion = "not installed (docs 2026-11)";
  capabilities: ProviderCapabilities = {
    nonInteractive: true,
    interactivePty: true,
    structuredEvents: false,
    resumeById: "both",
    resumeByLatest: true,
    queueSync: false,
    ptyInjection: false,
    sessionAccessibilityProbe: "none",
    interactiveResumePrompt: true,
  };

  /** UUID-shaped ids are the only values Copilot accepts for session creation. */
  newSessionId(): string { return randomUUID(); }

  async probe(binOverride?: string): Promise<ProviderProbe> {
    const attempts: string[][] = [["--version"], ["version"]];
    let last = "";
    for (const args of attempts) {
      try {
        const r = spawnSync(bin(binOverride), args, { encoding: "utf8", timeout: 20000, shell: process.platform === "win32" });
        const v = (r.stdout ?? "").trim();
        if (r.status === 0 && v) return { available: true, version: v.split(/\r?\n/)[0], binPath: bin(binOverride) };
        last = r.stderr?.trim() || `exit ${r.status}`;
      } catch (e) {
        last = `not found: ${String(e)}`;
      }
    }
    return { available: false, detail: last || "copilot not found" };
  }

  launch(opts: LaunchOptions): LaunchSpec {
    const extra = mergeAdapterArgs(undefined, opts.adapterArgs);
    if (opts.mode === "non-interactive") {
      const argv = [bin(opts.binOverride), ...extra, "-p", opts.prompt ?? ""];
      if (opts.sessionRef) argv.push("--session-id", opts.sessionRef);
      return { argv, cwd: opts.workspace, usePty: false, streamFormat: "text" };
    }
    const argv = [bin(opts.binOverride), ...extra];
    if (opts.sessionRef) argv.push("--session-id", opts.sessionRef);
    return { argv, cwd: opts.workspace, usePty: true, streamFormat: "text" };
  }

  resumeExec(opts: ResumeOptions): LaunchSpec {
    return {
      argv: [
        bin(opts.binOverride), ...mergeAdapterArgs(undefined, opts.adapterArgs),
        "-p", opts.continuation, `--resume=${opts.sessionRef}`,
      ],
      cwd: opts.workspace, usePty: false, streamFormat: "text",
    };
  }

  /** Best-effort only; text rules remain authoritative for this provider. */
  parseStreamLine(line: string): StructuredExtraction {
    return extractStructured("copilot", line);
  }

  readyMarkers(): RegExp[] { return [/^\s*[>❯]\s*/m, /Copilot/i]; }

  continuationPrompt(): string { return DEFAULT_CONTINUATION; }
}
