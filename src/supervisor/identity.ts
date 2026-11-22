import type { Logger } from "../core/types.ts";
import type { Store } from "../persist/store.ts";
import type { ProviderAdapter } from "../providers/types.ts";

export interface PrecreateIdentityOptions {
  adapter: ProviderAdapter;
  store: Store;
  sessionId: string;
  workspace: string;
  adapterArgs?: string[];
  binOverride?: string;
  log: Logger;
}

/**
 * Obtain an exact provider conversation id before an interactive TUI starts,
 * then persist it on the session. Failure is non-fatal: the launch proceeds
 * without an exact id and the failure is audited.
 */
export async function precreateSessionRef(opts: PrecreateIdentityOptions): Promise<string | undefined> {
  if (!opts.adapter.prepareSessionRef) return undefined;
  let lastError = "provider returned no session id";
  // One retry for a transient app-server start failure (AV/cold start/load).
  // Without an exact id a parked interactive session can only be refused later.
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const prepared = await opts.adapter.prepareSessionRef({
        workspace: opts.workspace,
        adapterArgs: opts.adapterArgs,
        binOverride: opts.binOverride,
        sessionId: opts.sessionId,
      });
      if (prepared) {
        opts.store.updateSession(opts.sessionId, { sessionRef: prepared });
        return prepared;
      }
      break;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      opts.log.warn("provider session precreation attempt failed", {
        sessionId: opts.sessionId,
        provider: opts.adapter.id,
        attempt,
        error: lastError,
      });
      if (attempt < 2) await new Promise(r => setTimeout(r, 750));
    }
  }
  opts.log.warn("provider session precreation failed; launching without an exact session id", {
    sessionId: opts.sessionId,
    provider: opts.adapter.id,
    error: lastError,
  });
  opts.store.audit("identity-precreate-failed", `session=${opts.sessionId} provider=${opts.adapter.id} ${lastError.slice(0, 500)}`);
  return undefined;
}
