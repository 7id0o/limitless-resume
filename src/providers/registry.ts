import { CodexAdapter } from "./codex.ts";
import { ClaudeAdapter } from "./claude.ts";
import { GeminiAdapter } from "./gemini.ts";
import { TIER2_DECLARATIONS } from "./tier2.ts";
import type { ProviderAdapter } from "./types.ts";
import type { ProviderId } from "../detect/rules.ts";

const adapters: Record<ProviderId, ProviderAdapter> = {
  codex: new CodexAdapter(),
  claude: new ClaudeAdapter(),
  gemini: new GeminiAdapter(),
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
