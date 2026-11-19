import type { StructuredExtraction } from "./structured.ts";
import type { ProviderCapabilities } from "../core/types.ts";
import type { ProviderId } from "../detect/rules.ts";

export type { ProviderCapabilities };

export interface LaunchSpec {
  argv: string[];
  cwd: string;
  usePty: boolean;
  env?: Record<string, string>;
  streamFormat: "jsonl" | "text";
  /** Optional initial prompt supplied as a separate stdin write (interactive). */
  stdinPrompt?: string;
}

export interface ProviderProbe {
  available: boolean;
  version?: string;
  binPath?: string;
  detail?: string;
}

export interface PrepareSessionRefOptions {
  workspace: string;
  adapterArgs?: string[];
  binOverride?: string;
  sessionId?: string;
}

export interface ProviderAdapter {
  id: ProviderId;
  displayName: string;
  capabilities: ProviderCapabilities;
  /** Verified CLI version notes shown in doctor output. */
  verifiedAgainstVersion: string;
  probe(binOverride?: string): Promise<ProviderProbe>;
  prepareSessionRef?(opts: PrepareSessionRefOptions): Promise<string | undefined>;
  launch(opts: LaunchOptions): LaunchSpec;
  resumeExec(opts: ResumeOptions): LaunchSpec;
  /**
   * Providers with server-side deterministic ids (Gemini, Copilot) can be
   * given the exact conversation id at launch. Providers that only reveal the
   * id in their output (Codex, Claude, OpenCode) leave this undefined and the
   * supervisor captures the announced id instead.
   */
  newSessionId?(): string;
  /** Preferred non-injective delivery when supported (e.g. codex queue). */
  queue?(opts: { sessionRef: string; message: string; binOverride?: string }): { argv: string[] };
  /** Parse a single line of the provider stream (structured events). */
  parseStreamLine(line: string): StructuredExtraction;
  /** Interactive prompt ready markers (gates PTY injection; never enables dangerous modes). */
  readyMarkers(): RegExp[];
  /** Default continuation instruction. */
  continuationPrompt(long?: boolean): string;
}

export interface LaunchOptions {
  workspace: string;
  prompt?: string;
  adapterArgs?: string[];
  mode: "interactive" | "non-interactive";
  binOverride?: string;
  /** Session id to (re)use, when the provider supports explicit ids. */
  sessionRef?: string;
}

export interface ResumeOptions {
  sessionRef: string;
  continuation: string;
  workspace: string;
  binOverride?: string;
  attempt?: number;
  mode?: "interactive" | "non-interactive";
  /** Extra provider-CLI args for resume delivery (e.g. opt-in trust flags). */
  adapterArgs?: string[];
  /** Gemini: exactly-resolved list index (never defaulted to "latest"). */
  index?: string;
}
