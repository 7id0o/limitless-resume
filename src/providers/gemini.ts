import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { ProviderCapabilities, ProviderAdapter, LaunchSpec, LaunchOptions, ResumeOptions, ProviderProbe } from "./types.ts";
import { extractStructured, type StructuredExtraction } from "./structured.ts";
import { exactIndexFromListing } from "../resume/coordinator.ts";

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

const DEFAULT_CONTINUATION = "Continue the original unfinished task using the existing conversation and current project state. Preserve all previous requirements and decisions. Check what has already been completed before making changes. Do not redo finished work or repeat potentially destructive operations. Continue from the last verified point. Stop if explicit user authorization is required.";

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

  /**
   * Resolve our injected session UUID to the exact list index of that session.
   * Returns undefined unless the UUID appears exactly once — NEVER falls back
   * to "latest" (resuming the newest conversation would continue someone
   * else's work). Async long-running listing is avoided on the hot path.
   */
  resolveResumeIndex(ws: string, uuid: string): string | undefined {
    if (!uuid) return undefined;
    try {
      const r = spawnSync(bin(), ["--list-sessions"], { cwd: ws, encoding: "utf8", timeout: 30_000, shell: process.platform === "win32" });
      if (r.status !== 0) return undefined;
      return exactIndexFromListing(r.stdout ?? "", uuid);
    } catch { return undefined; }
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
