import type { ProviderCapabilities } from "../core/types.ts";

/**
 * Tier 2 integrations: agents that are monitored/launched only where a stable
 * documented interface exists, but that expose no reliable exact-conversation
 * restore. They are capability declarations, not working recovery adapters —
 * OpenCode, Cursor CLI and Copilot CLI have moved to real adapters under
 * `src/providers/` (their verified status lives in capabilities.ts).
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
    id: "aider",
    displayName: "Aider",
    status: "limited",
    reason: "Aider is a single-run process per conversation; no stable provider session id/resume interface to attach to.",
    capabilities: {
      nonInteractive: true, interactivePty: true, structuredEvents: false,
      resumeById: "none", resumeByLatest: false, queueSync: false, ptyInjection: false,
      sessionAccessibilityProbe: "none",
    },
    researchNotes: ["--restore-chat-history restores files/history but not a verifiable provider conversation", "chat history files in .aider.*"],
  },
  {
    id: "goose",
    displayName: "Goose",
    status: "unsupported",
    reason: "No stable documented exact-session resume contract verified in this environment; nothing is advertised as automatic recovery.",
    capabilities: {
      nonInteractive: false, interactivePty: false, structuredEvents: false,
      resumeById: "none", resumeByLatest: false, queueSync: false, ptyInjection: false,
      sessionAccessibilityProbe: "none",
    },
    researchNotes: ["Goose session storage and any documented resume command"],
  },
];
