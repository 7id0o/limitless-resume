import type { SessionRecord } from "../core/types.ts";
import { isPidAlive, type Store } from "../persist/store.ts";
import { isTerminal } from "../core/stateMachine.ts";

/**
 * Safe historical reconciliation.
 *
 * READ-ONLY by design: it examines persisted facts and returns a recommendation.
 * It never launches, resumes, kills, or rewrites a session. Restarting old work
 * requires an explicit `limitless resume <id>` (the user's authorization).
 */
export type ReconcileVerdict =
  | "archived"
  | "historical"
  | "live-agent-untouched"
  | "waiting-original-child"
  | "scheduled"
  | "rearmable-exact"
  | "needs-identity"
  | "needs-human";

export interface ReconcileItem {
  id: string;
  provider: string;
  state: string;
  verdict: ReconcileVerdict;
  reason: string;
  livePid?: number;
  sessionRef?: string;
  resetAtMs?: number;
  nextWakeAtMs?: number;
  retryCount: number;
  usageWindow: number;
  hasPlan: boolean;
  /** The explicit command a human may choose to authorize. Never run here. */
  suggestedAction?: string;
}

export function reconcileSession(rec: SessionRecord, childAlive: boolean, now = Date.now()): ReconcileItem {
  const base = {
    id: rec.id,
    provider: rec.provider,
    state: rec.state,
    sessionRef: rec.sessionRef,
    resetAtMs: rec.resetAtMs,
    nextWakeAtMs: rec.nextWakeAtMs,
    retryCount: rec.retryCount,
    usageWindow: rec.usageWindow,
    livePid: rec.detachPid && childAlive ? rec.detachPid : undefined,
    hasPlan: rec.nextWakeAtMs !== undefined && rec.nextWakeAtMs > now,
  };
  if (rec.archivedAtMs) {
    return { ...base, verdict: "archived", reason: "archived history; no process or provider conversation was deleted" };
  }
  if (isTerminal(rec.state)) {
    return { ...base, verdict: "historical", reason: `terminal state ${rec.state}; nothing to recover` };
  }
  if (rec.detachPid && childAlive) {
    return {
      ...base,
      verdict: rec.resumeAfterChildExit ? "waiting-original-child" : "live-agent-untouched",
      reason: rec.resumeAfterChildExit
        ? `original agent pid ${rec.detachPid} is still alive; no duplicate may run. The exact-session plan re-arms after it exits.`
        : `agent pid ${rec.detachPid} is alive; leave it untouched.`,
      suggestedAction: rec.resumeAfterChildExit
        ? "Close the original TUI when safe; the supervisor will resume the exact conversation. Manual alternative: limitless resume <id>."
        : "Inspect the live agent; do not start a second agent on the same conversation.",
    };
  }
  if (rec.state === "WAITING_FOR_RESET") {
    return {
      ...base,
      verdict: "scheduled",
      reason: rec.nextWakeAtMs
        ? `recovery already scheduled at ${new Date(rec.nextWakeAtMs).toISOString()} (${rec.resetBasis ?? "unknown basis"})`
        : "waiting-for-reset state has no wake timestamp; needs review",
      suggestedAction: rec.nextWakeAtMs ? undefined : "Enter a verified reset time or resume manually.",
    };
  }
  if (rec.state === "WAITING_FOR_USER") {
    if (!rec.sessionRef) {
      return { ...base, verdict: "needs-identity", reason: "no exact provider conversation id; automatic continuation would risk an unrelated thread" };
    }
    const human = /auth|log ?in|billing|payment|approval|permission|workspace changed|context/i.test(rec.stateReason ?? "");
    if (human) {
      return { ...base, verdict: "needs-human", reason: rec.stateReason ?? "human action required" };
    }
    return {
      ...base,
      verdict: "rearmable-exact",
      reason: `exact conversation ${rec.sessionRef} is persisted; no live agent owns it. It can be re-armed safely only with your explicit authorization.`,
      suggestedAction: `Verify the workspace, then run: limitless resume ${rec.id}`,
    };
  }
  if (["RUNNING", "RESUMING", "CHECKING_AVAILABILITY", "RATE_LIMITED", "INITIALIZING"].includes(rec.state)) {
    return { ...base, verdict: "needs-human", reason: `stale ${rec.state} row without a live child; supervisor reconciliation must decide from persisted evidence` };
  }
  return { ...base, verdict: "needs-human", reason: rec.stateReason ?? `unrecognized state ${rec.state}` };
}

export function reconcileAll(store: Store, now = Date.now()): ReconcileItem[] {
  return store.findSessions({ includeArchived: true }).map(rec =>
    reconcileSession(rec, rec.detachPid ? isPidAlive(rec.detachPid) : false, now)
  );
}
