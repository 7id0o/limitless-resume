import type { ProviderCapabilities } from "../core/types.ts";

/**
 * Tier 2 integrations (spec §2). These are *capability declarations*, not
 * working adapters. Each entry states honestly what is supported at this
 * milestone. An integration only becomes Tier 1 when monitoring AND session
 * resumption are verified against an installed CLI version.
 */
export interface Tier2Declaration {
  id: string;
  displayName: string;
  status: "unsupported" | "experimental" | "limited";
  reason: string;
  capabilities: ProviderCapabilities;
  /** Documented automation surface to investigate for a future milestone. */
  researchNotes: string[];
}

export const TIER2_DECLARATIONS: Tier2Declaration[] = [
  {
    id: "opencode",
    displayName: "OpenCode",
    status: "experimental",
    reason: "Session model and automation CLI documented upstream, but monitoring + resume unverified in this environment.",
    capabilities: {
      nonInteractive: false, interactivePty: false, structuredEvents: false,
      resumeById: "none", resumeByLatest: false, queueSync: false, ptyInjection: false,
      sessionAccessibilityProbe: "none",
    },
    researchNotes: ["opencode run / opencode serve HTTP API", "session export paths on disk"],
  },
  {
    id: "aider",
    displayName: "Aider",
    status: "limited",
    reason: "Aider is a single-run process per conversation; no stable session id/resume interface to attach to.",
    capabilities: {
      nonInteractive: true, interactivePty: true, structuredEvents: false,
      resumeById: "none", resumeByLatest: false, queueSync: false, ptyInjection: false,
      sessionAccessibilityProbe: "none",
    },
    researchNotes: ["/clear + --restore-chat-history", "chat history files in .aider.*"],
  },
  {
    id: "copilot-cli",
    displayName: "GitHub Copilot CLI",
    status: "unsupported",
    reason: "No documented session id or resume command exposed by the agent CLI at time of writing.",
    capabilities: {
      nonInteractive: false, interactivePty: false, structuredEvents: false,
      resumeById: "none", resumeByLatest: false, queueSync: false, ptyInjection: false,
      sessionAccessibilityProbe: "none",
    },
    researchNotes: ["copilot --prompt", "agent mode transcripts location"],
  },
  {
    id: "cursor",
    displayName: "Cursor",
    status: "unsupported",
    reason: "GUI application; injection into its windows is explicitly out of scope (no documented automation interface).",
    capabilities: {
      nonInteractive: false, interactivePty: false, structuredEvents: false,
      resumeById: "none", resumeByLatest: false, queueSync: false, ptyInjection: false,
      sessionAccessibilityProbe: "none",
    },
    researchNotes: ["cursor-agent CLI if installed separately"],
  },
  {
    id: "windsurf",
    displayName: "Windsurf",
    status: "unsupported",
    reason: "GUI application without a stable headless automation interface at this time.",
    capabilities: {
      nonInteractive: false, interactivePty: false, structuredEvents: false,
      resumeById: "none", resumeByLatest: false, queueSync: false, ptyInjection: false,
      sessionAccessibilityProbe: "none",
    },
    researchNotes: ["windsurf CLI extensions"],
  },
];
