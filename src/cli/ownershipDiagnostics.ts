import { isTerminal } from "../core/stateMachine.ts";
import type { SessionState } from "../core/types.ts";
import type { OwnershipVerdict } from "../persist/store.ts";

export interface OwnershipDiagnosticRow {
  sessionId: string;
  verdict: OwnershipVerdict;
  pid: number;
  host: string;
  heartbeatAtMs: number;
}

export interface OwnershipDiagnosticSplit<T extends OwnershipDiagnosticRow> {
  /** Dead owners on sessions a recovery process could still act on. */
  actionableDead: T[];
  /** Dead owners left on terminal (completed/failed/cancelled) sessions: historical, harmless. */
  historicalDead: T[];
  /** Live-but-stale owners on sessions a recovery process could still act on. */
  actionableLive: T[];
  /** Live-but-stale owners on terminal (completed/failed/cancelled) sessions: historical, harmless. */
  historicalLive: T[];
}

/**
 * Doctor's ownership diagnostics are about sessions that still need recovery.
 * An ownership row on a terminal (completed/failed/cancelled) session is
 * operational residue, not a hung supervisor: recovery will never resume that
 * session again. Keep the row (it
 * is evidence of the last owner) but do not turn it into a release-blocking
 * warning. Unknown sessions stay actionable so missing state never hides a
 * real orphan.
 */
export function splitOwnershipDiagnostics<T extends OwnershipDiagnosticRow>(
  rows: readonly T[],
  stateById: ReadonlyMap<string, SessionState>
): OwnershipDiagnosticSplit<T> {
  const split: OwnershipDiagnosticSplit<T> = {
    actionableDead: [],
    historicalDead: [],
    actionableLive: [],
    historicalLive: [],
  };
  for (const row of rows) {
    const state = stateById.get(row.sessionId);
    const terminal = state !== undefined && isTerminal(state);
    if (row.verdict === "owner-dead" || row.verdict === "owner-dead-same-pid") {
      (terminal ? split.historicalDead : split.actionableDead).push(row);
    } else if (row.verdict === "owner-alive-stale") {
      (terminal ? split.historicalLive : split.actionableLive).push(row);
    }
  }
  return split;
}
