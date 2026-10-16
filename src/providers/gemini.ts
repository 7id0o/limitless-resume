import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { ProviderCapabilities, ProviderAdapter, LaunchSpec, LaunchOptions, ResumeOptions, ProviderProbe } from "./types.ts";
import { extractStructured, type StructuredExtraction } from "./structured.ts";

/**
 * Google Gemini CLI adapter.
 * Verified against @google/gemini-cli 0.53.1 (2026-10):
 *   gemini -p "<prompt>"        — headless mode
 *   gemini --session-id <uuid>  — start with a manually provided UUID (deterministic ids)
 *   gemini --list-sessions      — list sessions for the current project
 *   gemini --resume latest|<N>  — resume by most-recent or list index
 * NOTE: 0.53.x resume accepts "latest" or a list index; direct UUID resume is not
 * documented. We inject our own session UUID at launch and match it at resume
 * time via --list-sessions output, then resume by the matching index. This chain
 * is the documented supported path; direct uuid resume is flagged experimental.
 */

const DEFAULT_CONTINUATION = "Continue the previously assigned unfinished task from the last verified point. Preserve the original requirements and existing progress. Do not repeat completed operations. If a user decision, approval, or missing prerequisite is required, stop and report it.";

function bin(over?: string): string { return over ?? "gemini"; }

export class GeminiAdapter implements ProviderAdapter {
  id = "gemini" as const;
  displayName = "Google Gemini CLI";
  verifiedAgainstVersion = "0.53.1";
  capabilities: ProviderCapabilities = {
    nonInteractive: true,
    interactivePty: true,
    structuredEvents: false,
    resumeById: "none",       // by uuid: experimental; index resolution required
    resumeByLatest: true,
    queueSync: false,
    ptyInjection: true,
    sessionAccessibilityProbe: "native-list",
  };

  newSessionId(): string { return randomUUID(); }

  async probe(binOverride?: string): Promise<ProviderProbe> {
    try {
      const r = spawnSync(bin(binOverride), ["--version"], { encoding: "utf8", timeout: 20000, shell: process.platform === "win32" });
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
      argv.push("-p", opts.prompt ?? "");
      if (opts.sessionRef) argv.push("--session-id", opts.sessionRef);
    } else {
      if (opts.adapterArgs) argv.push(...opts.adapterArgs);
      if (opts.prompt) argv.push(opts.prompt);
      if (opts.sessionRef) argv.push("--session-id", opts.sessionRef);
    }
    return { argv, cwd: opts.workspace, usePty: opts.mode === "interactive", streamFormat: "text" };
  }

  /** Build resume from a resolved list index (from --list-sessions parsing). */
  resumeExec(opts: ResumeOptions & { index?: string }): LaunchSpec {
    const idx = opts.index ?? "latest";
    return {
      argv: [bin(opts.binOverride), "-r", idx, "-p", opts.continuation, "--skip-trust"],
      cwd: opts.workspace, usePty: false, streamFormat: "text",
    };
  }

  parseStreamLine(line: string): StructuredExtraction {
    return extractStructured("gemini", line);
  }

  readyMarkers(): RegExp[] { return [/^\s*[>❯]\s*/m, /Type an idea/i, /workspace context/i]; }

  continuationPrompt(): string { return DEFAULT_CONTINUATION; }
}
