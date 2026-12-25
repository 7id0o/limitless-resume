// Domain types for LIMITLESS RESUME.

/** Explicit finite-state machine states. */
export type SessionState =
  | "INITIALIZING"
  | "RUNNING"
  | "RATE_LIMITED"
  | "WAITING_FOR_RESET"
  | "CHECKING_AVAILABILITY"
  | "RESUMING"
  | "PAUSED"
  | "WAITING_FOR_USER"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED";

export const SESSION_STATES: readonly SessionState[] = [
  "INITIALIZING", "RUNNING", "RATE_LIMITED", "WAITING_FOR_RESET",
  "CHECKING_AVAILABILITY", "RESUMING", "PAUSED", "WAITING_FOR_USER",
  "COMPLETED", "FAILED", "CANCELLED",
];

/** Classification categories. */
export type EventKind =
  | "QUOTA_EXHAUSTED"          // A subscription/user quota, wait for reset
  | "RATE_LIMIT_TRANSIENT"     // B temporary API rate limit / Retry-After
  | "NETWORK"                  // C network interruption
  | "AUTH_EXPIRED"             // D authentication required
  | "BILLING"                  // E billing / credits
  | "CONTEXT_EXHAUSTED"        // F context window
  | "APPROVAL_REQUIRED"        // G manual approval pending
  | "COMPLETED"                // H normal completion
  | "UNKNOWN_ERROR"            // I unknown / unclassified
  | "INFO";                    // non-event (activity, progress)

export type EvidenceSource =
  | "structured"    // provider JSONL / stream-json events (trusted)
  | "headers"       // HTTP Retry-After / X-RateLimit-Reset metadata
  | "text"          // textual output matching versioned rules
  | "inference";    // weak inference (never auto-resumed from)

export interface ClassifiedEvent {
  kind: EventKind;
  confidence: number;          // 0..1
  source: EvidenceSource;
  /** Absolute reset epoch-ms when quota exhaustion with a stated reset. */
  resetAtMs?: number;
  /** How the reset time entity was derived (evidence for audit). */
  resetBasis?: ResetBasis;
  /** For transient rate limits: honoring Retry-After. */
  retryAfterMs?: number;
  /** Short human summary, safe to log/display. */
  summary: string;
  /** Raw matched text (bounded) for diagnostics. */
  raw?: string;
  /** Recovery should only proceed automatically if a reset time is resolvable. */
  requiresReset?: boolean;
  rulesetVersion: number;
}

export type ResetBasis =
  | "absolute-unix-seconds"      // structured field (provider epoch)
  | "iso-8601"
  | "provider-local-clock"       // e.g. "resets at 4:30 PM" (provider prints local time)
  | "relative-delay"
  | "retry-after-header"
  | "conservative-policy"       // OUR bounded estimate, never a provider timestamp
  | "user-provided";            // explicitly entered by the user, still not provider-confirmed

/** Resume operation lifecycle. */
export type ResumeOpState =
  | "committed"          // durably recorded before delivery
  | "sent-unconfirmed"   // delivered, acknowledgement not yet observed
  | "confirmed"          // continuation observed in resumed stream
  | "superseded"         // replaced after reconciliation
  | "abandoned";

export interface ResumeOp {
  id: string;
  sessionId: string;
  command: string;              // rendered argv for audit (no secrets)
  continuationHash: string;
  state: ResumeOpState;
  committedAtMs: number;
  deliveredAtMs?: number;
  ackAtMs?: number;
  deliveryMode: "exec-resume" | "queue" | "pty-injection";
}

/** Adapter-declared capabilities, per verified provider CLI version. */
export interface ProviderCapabilities {
  nonInteractive: boolean;
  interactivePty: boolean;
  structuredEvents: boolean;
  resumeById: "none" | "exec" | "interactive" | "both";
  resumeByLatest: boolean;
  queueSync: boolean;          // e.g. codex queue --thread
  ptyInjection: boolean;       // last-resort input injection
  sessionAccessibilityProbe: "none" | "native-list" | "resume-dry";
  /**
   * `launch({ mode: "interactive", sessionRef, prompt })` resumes the EXACT
   * conversation and submits `prompt` without a picker/injection step. When
   * absent, automatic resume must fall back to the non-interactive path.
   */
  interactiveResumePrompt?: boolean;
  /**
   * The provider starts a NEW provider session on the next message while the
   * conversation stays the same (e.g. Freebuff's hourly free session). Safe to
   * deliver the continuation into the open window without waiting for a reset.
   */
  continuesOnNextMessage?: boolean;
}

export interface LaunchSpec {
  argv: string[];              // full command to spawn
  cwd: string;
  usePty: boolean;
  env?: Record<string, string>;
  /** Expected stdout event format. */
  streamFormat: "jsonl" | "text";
}

export interface ProviderAdapter {
  id: string;
  displayName: string;
  capabilities: ProviderCapabilities;
  /** Detect installed binary + version. Must not require auth. */
  probe(): Promise<{ available: boolean; version?: string; binPath?: string; detail?: string }>;
  /** Build launch spec for a fresh (or supplied) session. */
  launch(opts: { workspace: string; prompt?: string; adapterArgs?: string[]; mode: "interactive" | "non-interactive"; binOverride?: string }): LaunchSpec;
  /** Build resume spec for an exact saved session. */
  resumeExec(opts: { sessionRef: string; continuation: string; workspace: string; binOverride?: string; attempt?: number }): LaunchSpec;
  /** Prefer non-injective delivery (e.g. codex queue) when available. queueSync native only for codex */
  queue?(opts: { sessionRef: string; message: string; binOverride?: string }): { argv: string[] };
  /** Extract session id refs from structured events / text. */
  sessionRefHints(): { structuredKeys: string[] };
  /** Text marker that the interactive prompt is ready for input (PTY injection gating). */
  readyMarkers(): RegExp[];
}

export interface SessionRecord {
  id: string;
  provider: string;
  providerVersion?: string;
  displayName: string;
  sessionRef?: string;      // provider session id / thread id / uuid we supplied
  workspace: string;
  taskRef?: string;         // original objective summary (by user or first prompt hash)
  /** Full original prompt. Persisted ONLY for headless/detached runs (restart
   * recovery must be able to re-deliver the task); interactive sessions keep it
   * in memory only (avoids plaintext-at-rest duplication of user content). */
  taskPrompt?: string;
  /** Confirmed automatic resumptions performed for this session. */
  resumeCount: number;
  state: SessionState;
  stateReason?: string;
  lastKind?: EventKind;
  lastConfidence?: number;
  resetAtMs?: number;
  resetBasis?: ResetBasis;
  /** Reset instant already satisfied by a delivered resume; persisted so a
   * replayed provider transcript is still recognised after a supervisor restart. */
  satisfiedResetAtMs?: number;
  retryCount: number;       // retries within current interruption
  usageWindow: number;      // quota windows consumed in this run
  nextWakeAtMs?: number;
  wakeReason?: string;
  budgetExpiresAtMs?: number;
  unattendedStartedAtMs?: number;
  resumeOpId?: string;
  resumeOpState?: ResumeOpState;
  lastError?: string;
  /** Audit metadata: argv at launch (no secrets). */
  masterArgv?: string;
  /** Persisted log file for detached/background supervision. */
  logPath?: string;
  /** Store pid of a detached background supervisor/child for liveness checks. */
  detachPid?: number;
  /** One-shot manual resume authorization (set by an explicit user resume).
   * Consumed by the next wake attempt; never enables automatic resumption. */
  manualWake?: boolean;
  /** Durable two-agents-guard plan: the original interactive TUI was still
   * alive when a wake fired. Once that process exits, the saved exact-session
   * plan is re-armed — including after a daemon/supervisor restart. */
  resumeAfterChildExit?: boolean;
  /** Safe archive marker. Archived sessions are hidden from live dashboard
   * counts; archiving never terminates a child or deletes the provider thread. */
  archivedAtMs?: number;
  /** Per-session adapter argv (overriding provider defaults where they conflict). */
  adapterArgs?: string[];
  /** Per-window continuation message; empty/undefined uses the global default. */
  continuationMessage?: string;
  createdAtMs: number;
  updatedAtMs: number;
  history?: string[];       // capped recent audit summaries
}

/** Injectable clock. */
export interface AsyncHandle {
  cancel(): void;
}

export interface Clock {
  nowMs(): number;
  setTimeoutCancellable(fn: () => void, ms: number): AsyncHandle;
  setIntervalCancellable(fn: () => void, ms: number): AsyncHandle;
}

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
  child(scope: string): Logger;
}
