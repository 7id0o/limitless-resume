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
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    opts.log.warn("provider session precreation failed; launching without an exact session id", {
      sessionId: opts.sessionId,
      provider: opts.adapter.id,
      error: detail,
    });
    opts.store.audit("identity-precreate-failed", `session=${opts.sessionId} provider=${opts.adapter.id} ${detail.slice(0, 500)}`);
  }
  return undefined;
}
