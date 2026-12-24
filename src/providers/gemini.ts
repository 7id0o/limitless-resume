import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { ProviderCapabilities, ProviderAdapter, LaunchSpec, LaunchOptions, ResumeOptions, ProviderProbe } from "./types.ts";
import { extractStructured, type StructuredExtraction } from "./structured.ts";
import { exactIndexFromListing } from "../resume/coordinator.ts";

/**
 * Google Gemini CLI adapter.
 * Interface verified against @google/gemini-cli 0.53.1 (2026-10) and
 * re-checked against the installed 0.70.0 help (2026-11-21 and 2026-12-24):
 *   gemini -p "<prompt>"        — headless mode
 *   gemini --session-id <uuid>  — start with a manually provided UUID (deterministic ids)
 *   gemini --list-sessions      — list sessions for the current project
 *   gemini --resume latest|<N>  — resume by most-recent or list index
 * NOTE: 0.53.x resume accepts "latest" or a list index; direct UUID resume is not
 * documented. We inject our own session UUID at launch and match it at resume
 * time via --list-sessions output, then resume by the matching index. This chain
 * is the documented supported path; direct uuid resume is flagged experimental.
 * Live probe (2026-11-04, 0.53.1): the real numbered listing format is
 * `N. <title> (<relative time>) [<uuid>]`; exactIndexFromListing matches it
 * after trim. Exact-session manual resume was live-proven with `-r <index>`.
 * Caveats observed upstream: `--list-sessions` may block while the CLI
 * generates a session summary (a session carrying `memoryScratchpad` metadata
 * is skipped), and a resume re-creates the session JSONL under the same UUID
 * with a new timestamp, so the session can disappear from the listing after a
 * completed resume. We still refuse to fall back to "latest". The full daemon
 * path (wake -> exact-index resume -> COMPLETED, one confirmed resume op) was
 * live-proven on 2026-11-05 with --model gemini-2.5-flash.
 */

const DEFAULT_CONTINUATION = "Continue the original unfinished task using the existing conversation and current project state. Preserve all previous requirements and decisions. Check what has already been completed before making changes. Do not redo finished work or repeat potentially destructive operations. Continue from the last verified point. Stop if explicit user authorization is required.";

function bin(over?: string): string { return over ?? "gemini"; }

export class GeminiAdapter implements ProviderAdapter {
  id = "gemini" as const;
  displayName = "Google Gemini CLI";
  verifiedAgainstVersion = "0.70.0";
  capabilities: ProviderCapabilities = {
    nonInteractive: true,
    interactivePty: true,
    structuredEvents: false,
    resumeById: "none",       // by uuid: experimental; index resolution required
    resumeByLatest: true,
    queueSync: false,
    ptyInjection: true,
    sessionAccessibilityProbe: "native-list",
    // Interactive resume needs an exactly-resolved list index; not available
    // as a launch-argument resume, so automatic interactive reattach stays off.
    interactiveResumePrompt: false,
  };

  newSessionId(): string { return randomUUID(); }

  /**
   * Gemini only exposes deterministic ids through `--session-id <uuid>` at
   * launch. Without a precreated ref an interactive session would inherit a
   * provider-generated id we never learn, so exact-session recovery would be
   * impossible even though the capability matrix advertises it.
   */
  async prepareSessionRef(): Promise<string | undefined> {
    return this.newSessionId();
  }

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
      if (opts.adapterArgs) argv.push(...opts.adapterArgs);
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

  /**
   * Build resume from a resolved list index (from --list-sessions parsing).
   * Throws when no exact index was resolved — callers must not be able to
   * silently resume "latest" (that would continue a different conversation).
   * We do NOT pass --skip-trust: silently trusting the workspace would bypass
   * the provider's workspace-trust/approval boundary. If gemini
   * instead shows its trust prompt, the supervisor parks the session for the
   * user; users who explicitly want it can add --skip-trust via config.
   *   providers.gemini.adapterArgs = ["--skip-trust"]
   */
  resumeExec(opts: ResumeOptions & { index?: string }): LaunchSpec {
    if (!opts.index) throw new Error("gemini resume requires an exactly-resolved session index — refusing to fall back to 'latest' (resume the session manually or fix identity resolution)");
    return {
      argv: [bin(opts.binOverride), "-r", opts.index, "-p", opts.continuation, ...(opts.adapterArgs ?? [])],
      cwd: opts.workspace, usePty: false, streamFormat: "text",
    };
  }

  parseStreamLine(line: string): StructuredExtraction {
    return extractStructured("gemini", line);
  }



  readyMarkers(): RegExp[] { return [/^\s*[>❯]\s*/m, /Type an idea/i, /workspace context/i]; }

  continuationPrompt(): string { return DEFAULT_CONTINUATION; }
}
