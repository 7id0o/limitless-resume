import { Store, isPidAlive } from "../persist/store.ts";
import { resolveHome } from "../config/config.ts";
import os from "node:os";

export function loadOrCreateStore(stateFile: string, readOnly = false): Store {
  const path = resolveHome(stateFile);
  // Recovery of stale ownership happens lazily in SessionManager.recoverOrphans().
  void isPidAlive;
  return new Store(path, { readOnly });
}
