/**
 * Provider capability matrix.
 *
 * This is not a single "supported" flag. A provider can launch an
 * agent but be unable to restore the exact conversation, or restore it but not
 * while the TUI stays open. The GUI renders these statuses verbatim so an
 * installed executable is never mistaken for verified recovery.
 *
 * Statuses:
 *   SUPPORTED     implemented AND verified against the installed CLI here
 *   LIMITED       works, with a documented restriction (e.g. index-only resume)
 *   EXPERIMENTAL  implemented from current docs; live recovery not yet proven
 *   UNAVAILABLE   provider exposes no supported mechanism (not implemented)
 *   NOT VERIFIED  implemented from docs, but the CLI is absent in this environment
 */

export type CapabilityStatus =
  | "SUPPORTED"
  | "LIMITED"
  | "EXPERIMENTAL"
  | "UNAVAILABLE"
  | "NOT VERIFIED";

export type CapabilityKey =
  | "interactiveLaunch"
  | "headlessLaunch"
  | "exactSessionId"
  | "exactSessionResume"
  | "quotaDetection"
  | "resetTimeDetection"
  | "autoResumeAfterExit"
  | "autoResumeWhileTuiOpen"
  | "multiWindowRecovery"
  | "backgroundExecution"
  | "argumentPreservation"
  | "completionDetection";

export const CAPABILITY_KEYS: readonly CapabilityKey[] = [
  "interactiveLaunch",
  "headlessLaunch",
  "exactSessionId",
  "exactSessionResume",
  "quotaDetection",
  "resetTimeDetection",
  "autoResumeAfterExit",
  "autoResumeWhileTuiOpen",
  "multiWindowRecovery",
  "backgroundExecution",
  "argumentPreservation",
  "completionDetection",
];

export const CAPABILITY_LABELS: Record<CapabilityKey, string> = {
  interactiveLaunch: "Interactive launch",
  headlessLaunch: "Headless launch",
  exactSessionId: "Exact session id",
  exactSessionResume: "Exact-session resume",
  quotaDetection: "Quota detection",
  resetTimeDetection: "Reset-time detection",
  autoResumeAfterExit: "Auto-resume after exit",
  autoResumeWhileTuiOpen: "Auto-resume while TUI open",
  multiWindowRecovery: "Multi-window recovery",
  backgroundExecution: "Background execution",
  argumentPreservation: "Argument preservation",
  completionDetection: "Completion detection",
};

export interface ProviderMatrixEntry {
  id: string;
  displayName: string;
  tier: 1 | 2;
  /** Version probed in this environment, when installed. */
  installedVersion?: string;
  /** Date the evidence below was last gathered. */
  verifiedAt: string;
  capabilities: Record<CapabilityKey, CapabilityStatus>;
  limitations: string[];
  evidence: string[];
  docsUrl: string;
}

const all = (s: CapabilityStatus): Record<CapabilityKey, CapabilityStatus> =>
  Object.fromEntries(CAPABILITY_KEYS.map(k => [k, s])) as Record<CapabilityKey, CapabilityStatus>;

export const PROVIDER_MATRIX: Record<string, ProviderMatrixEntry> = {
  codex: {
    id: "codex",
    displayName: "OpenAI Codex CLI",
    tier: 1,
    installedVersion: "0.180.0",
    verifiedAt: "2026-11-22",
    capabilities: {
      ...all("SUPPORTED"),
      autoResumeWhileTuiOpen: "LIMITED",
    },
    limitations: [
      "An open Codex window is continued by typing the continuation message into it (`resume.allowPtyInjection`, on by default) after a verified quota block and a quiet period; no second agent starts. With that setting off, the same thread resumes only after the TUI exits. The explicit `resume.handoffOpenTui` opt-in can instead tree-kill a verified idle quota-blocked TUI and reopen the exact thread.",
    ],
    evidence: [
      "Real Codex 0.170.0 TUI E2E re-run 2026-11-22: quota park -> wake -> reopen exact thread -> continuation against a local fake endpoint (no billing).",
      "Real SIGKILL daemon restart and two-window recovery: same conversation id, exactly one continuation per window, arguments preserved.",
      "Headless exact-session resume (`codex exec resume <id>`) and thread identity from structured JSONL.",
      "Help surface re-checked on 0.180.0 (2026-12-24): `exec --json`, `--skip-git-repo-check`, `exec resume <id> <prompt>` and `queue --thread --message` are all still present. No live recovery was re-run on 0.180.0.",
    ],
    docsUrl: "https://learn.chatgpt.com/docs/cli/reference",
  },
  claude: {
    id: "claude",
    displayName: "Anthropic Claude Code",
    tier: 1,
    installedVersion: "2.1.263",
    verifiedAt: "2026-11-19",
    capabilities: {
      ...all("SUPPORTED"),
      autoResumeAfterExit: "NOT VERIFIED",
      autoResumeWhileTuiOpen: "LIMITED",
      multiWindowRecovery: "NOT VERIFIED",
      quotaDetection: "LIMITED",
    },
    limitations: [
      "Exact `--resume <session-id>` argv shape and the stream-json result schema are verified against 2.1.263; a live post-quota account-level continuation was not run (credentials/quota authorization).",
      "Claude emits session ids in stream-json; interactive TUI identity capture depends on that stream and is not injected into while the TUI stays open.",
    ],
    evidence: [
      "Live `--resume` flag/schema probe with a nonexistent id (rejected before any API turn).",
      "Adapter contract tests cover launch, resume, structured session_id capture, result/usage-limit classification and argument preservation.",
      "Help surface re-checked on 2.1.263 (2026-12-24): `-p/--print`, `--resume <session-id>`, `--session-id <uuid>` and `--output-format` are unchanged.",
    ],
    docsUrl: "https://code.claude.com/docs/en/cli-reference",
  },
  gemini: {
    id: "gemini",
    displayName: "Google Gemini CLI",
    tier: 1,
    installedVersion: "0.70.0",
    verifiedAt: "2026-11-21",
    capabilities: {
      ...all("LIMITED"),
      exactSessionResume: "LIMITED",
      exactSessionId: "SUPPORTED",
      quotaDetection: "SUPPORTED",
      resetTimeDetection: "SUPPORTED",
      autoResumeWhileTuiOpen: "UNAVAILABLE",
      multiWindowRecovery: "SUPPORTED",
      interactiveLaunch: "SUPPORTED",
      headlessLaunch: "SUPPORTED",
      backgroundExecution: "SUPPORTED",
      argumentPreservation: "SUPPORTED",
    },
    limitations: [
      "`--resume` accepts an exact list index, not a UUID; the supervisor resolves the injected UUID to a unique index and refuses `latest`.",
      "A completed resume can remove/rename the session in `--list-sessions`, so a later automatic resume parks instead of guessing.",
      "`--session-file` exists in 0.53.1 and 0.70.0 but its file contract is undocumented and was not adopted.",
    ],
    evidence: [
      "Live post-reset daemon proof: wake -> exact-index resume -> COMPLETED with one confirmed resume operation.",
      "Real installed 0.53.1 session listing parsed by uuid; exact index required. 0.70.0 documents the same flags, but exact-index live recovery was not re-proven on 0.70.0.",
      "0.70.0 re-checked (2026-12-24): `--session-id`, `--list-sessions` and `-r <index>` are present, and a real `--list-sessions` run in a clean folder exited 0.",
    ],
    docsUrl: "https://geminicli.com/docs/cli/tutorials/session-management/",
  },
  opencode: {
    id: "opencode",
    displayName: "OpenCode",
    tier: 1,
    installedVersion: "2.4.5",
    verifiedAt: "2026-11-19",
    capabilities: {
      ...all("LIMITED"),
      headlessLaunch: "SUPPORTED",
      exactSessionId: "SUPPORTED",
      exactSessionResume: "LIMITED",
      interactiveLaunch: "SUPPORTED",
      autoResumeWhileTuiOpen: "UNAVAILABLE",
      backgroundExecution: "SUPPORTED",
      argumentPreservation: "SUPPORTED",
      completionDetection: "SUPPORTED",
    },
    limitations: [
      "`opencode run --format json` emits the exact session id on every event; the TUI does not, so a fresh interactive session has no id until it is exported/listed (never guessed).",
      "Exact resume uses `opencode run --session <ses_…>`; the argv and real session listing are verified, but no live post-quota continuation was run (would spend provider quota).",
      "Quota/reset classification relies on shared textual rules plus structured `error` events; no natural quota event was observed.",
      "OpenCode 2.x `--session <id>` creates the session when the id is unknown, so a stale id can start a new conversation instead of failing; confirm identity with a session listing before trusting a continuation.",
    ],
    evidence: [
      "Installed OpenCode 1.19.6: `run --format json`, `--session`, `session list --format json` confirmed from help; real session listing returned exact `ses_…` ids.",
      "Contract tests cover launch/resume argv, session-id capture from JSONL, error classification, and argument forwarding.",
      "OpenCode 2.4.5 re-checked (2026-12-24): the same flags are present, `session list --format json` still returns exact `ses_…` ids, and the TUI still accepts `--session`/`--prompt`; upstream documents the same JSONL envelope as 1.x. No live post-quota continuation was run.",
    ],
    docsUrl: "https://opencode.ai/docs/cli/commands/",
  },
  freebuff: {
    id: "freebuff",
    displayName: "Freebuff",
    tier: 1,
    installedVersion: "0.2.39",
    verifiedAt: "2026-12-25",
    capabilities: {
      ...all("LIMITED"),
      interactiveLaunch: "SUPPORTED",
      headlessLaunch: "UNAVAILABLE",
      exactSessionResume: "LIMITED",
      autoResumeAfterExit: "UNAVAILABLE",
      autoResumeWhileTuiOpen: "LIMITED",
      multiWindowRecovery: "NOT VERIFIED",
      backgroundExecution: "UNAVAILABLE",
      argumentPreservation: "SUPPORTED",
      completionDetection: "LIMITED",
    },
    limitations: [
      "Freebuff has no headless mode and no launch-prompt argument. Automatic continuation only happens inside the open TUI (explicit `resume.allowPtyInjection` opt-in types the continuation after the free session ends); a closed window must be reopened manually.",
      "Chat identity is the local chat directory name under ~/.config/manicode/projects/<workspace>/chats/. The adapter binds a launch to the one new directory and never picks the newest chat; zero or several new directories leave the id unknown.",
      "Upstream `--continue <unknown id>` silently falls back to the most recent chat, so the adapter refuses an id whose chat directory does not exist.",
      "Quota/reset classification is textual only (no structured event stream); no live post-session continuation was exercised here.",
    ],
    evidence: [
      "Installed Freebuff 0.2.39 help checked (2026-12-25): `--continue [conversation-id]`, `--cwd`, `--trust-agents`; no print/headless flag exists.",
      "Local chat store inspected read-only: each saved chat is a directory named by its chat id, and the CLI log records `chatId` plus run-state/chat-messages paths.",
      "Upstream messages confirm the continuation model: after a free session ends the agent says to send a new message to start a new session and continue.",
      "Contract tests cover interactive launch argv, the `--continue` parser, chat-id discovery and refusal of an unknown chat id. No live turn was spent.",
    ],
    docsUrl: "https://freebuff.com",
  },
  cursor: {
    id: "cursor",
    displayName: "Cursor CLI",
    tier: 1,
    verifiedAt: "2026-11-19",
    capabilities: {
      ...all("NOT VERIFIED"),
      autoResumeWhileTuiOpen: "UNAVAILABLE",
    },
    limitations: [
      "The Cursor Agent CLI (`cursor-agent`, formerly `agent`) is not installed in this environment. The adapter is built from current official docs (`-p`, `--output-format stream-json`, `--resume <chat-id>`) and is marked NOT VERIFIED until a real session is exercised.",
      "GUI automation of the Cursor editor is out of scope.",
    ],
    evidence: [
      "Official docs: https://cursor.com/docs/cli/reference/parameters and /reference/output-format (system init carries session_id; result event is terminal).",
    ],
    docsUrl: "https://cursor.com/docs/cli/overview",
  },
  copilot: {
    id: "copilot",
    displayName: "GitHub Copilot CLI",
    tier: 1,
    verifiedAt: "2026-11-19",
    capabilities: {
      ...all("NOT VERIFIED"),
      autoResumeWhileTuiOpen: "UNAVAILABLE",
    },
    limitations: [
      "Copilot CLI is not installed here. The adapter uses documented `-p`, `--session-id <uuid>`, `--resume <session-id>` and plain-text output; live identity/continuation is NOT VERIFIED.",
      "A `copilot` found on PATH that does not answer `--version` (for example the VS Code shim) is reported as not installed, not as a working CLI.",
      "JSON output exists, but its event schema is not documented as a stable contract for supervisor identity; the adapter does not depend on it.",
    ],
    evidence: [
      "Official docs: programmatic reference and command reference (--session-id creates a UUID session; --resume=SESSION-ID restores it).",
    ],
    docsUrl: "https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference",
  },
  aider: {
    id: "aider",
    displayName: "Aider",
    tier: 2,
    verifiedAt: "2026-11-19",
    capabilities: {
      ...all("UNAVAILABLE"),
      interactiveLaunch: "LIMITED",
      headlessLaunch: "LIMITED",
      argumentPreservation: "SUPPORTED",
      completionDetection: "SUPPORTED",
    },
    limitations: [
      "Aider has no stable exact provider-session id. `--restore-chat-history` can restore files/history, but the supervisor cannot prove it restored the user's exact conversation, so automatic continuation is not advertised.",
    ],
    evidence: ["Official docs: conversation history/restore is file-based, no provider session identity."],
    docsUrl: "https://aider.chat/docs/",
  },
  goose: {
    id: "goose",
    displayName: "Goose",
    tier: 2,
    verifiedAt: "2026-11-19",
    capabilities: {
      ...all("UNAVAILABLE"),
      argumentPreservation: "SUPPORTED",
    },
    limitations: [
      "Goose is not installed and no stable documented exact-session resume contract was verified; no adapter is advertised.",
    ],
    evidence: ["No local installation; no verified exact-session interface."],
    docsUrl: "https://block.github.io/goose/",
  },
};

export function capabilityMatrixFor(id: string): ProviderMatrixEntry | undefined {
  return PROVIDER_MATRIX[id];
}

/** Compact form for CLI/UI diagnostics. */
export function capabilitySummary(id: string): Record<string, CapabilityStatus> | undefined {
  const m = PROVIDER_MATRIX[id];
  return m ? { ...m.capabilities } : undefined;
}
