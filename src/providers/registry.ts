import { CodexAdapter } from "./codex.ts";
import { ClaudeAdapter } from "./claude.ts";
import { GeminiAdapter } from "./gemini.ts";
import { OpenCodeAdapter } from "./opencode.ts";
import { CursorAdapter } from "./cursor.ts";
import { CopilotAdapter } from "./copilot.ts";
import { FreebuffAdapter } from "./freebuff.ts";
import { TIER2_DECLARATIONS } from "./tier2.ts";
import type { ProviderAdapter } from "./types.ts";
import type { ProviderId } from "../detect/rules.ts";

/**
 * Installed-first registry. Cursor/Copilot adapters are real argv builders but
 * remain NOT VERIFIED in the capability matrix until their CLIs are installed
 * and a live exact-session recovery is exercised here.
 */
const adapters: Record<ProviderId, ProviderAdapter> = {
  codex: new CodexAdapter(),
  claude: new ClaudeAdapter(),
  gemini: new GeminiAdapter(),
  opencode: new OpenCodeAdapter(),
  cursor: new CursorAdapter(),
  copilot: new CopilotAdapter(),
  freebuff: new FreebuffAdapter(),
};

export function getAdapter(id: ProviderId): ProviderAdapter {
  const a = adapters[id];
  if (!a) throw new Error(`Unknown provider: ${id}. Run \`limitless providers\` to see supported integrations.`);
  return a;
}

export function listAdapters(): ProviderAdapter[] {
  return Object.values(adapters);
}

export function listTier2() { return TIER2_DECLARATIONS; }
