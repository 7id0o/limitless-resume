import type { SessionRecord } from "./api";
import { fmtDuration, fmtTime } from "./api";

export type DashboardFilter = "all" | "running" | "waiting" | "needs" | "history";
export const TERMINAL = new Set(["COMPLETED", "FAILED", "CANCELLED"]);

export function isHistory(s: SessionRecord): boolean {
  return TERMINAL.has(s.state) || !!s.archivedAtMs || s.status?.archived === true;
}

export function isRunning(s: SessionRecord): boolean {
  return s.status?.agentRunning === true;
}

export function isWaiting(s: SessionRecord): boolean {
  return s.state === "WAITING_FOR_RESET" || s.state === "RATE_LIMITED" || s.status?.recoveryArmed === true;
}

export function filterSessions(sessions: SessionRecord[], filter: DashboardFilter, query: string): SessionRecord[] {
  const needle = query.trim().toLowerCase();
  const visible = sessions.filter(s => {
    if (filter === "history") {
      if (!isHistory(s)) return false;
    } else {
      if (isHistory(s)) return false;
      if (s.archivedAtMs || s.status?.archived) return false;
      if (filter === "running" && !isRunning(s)) return false;
      if (filter === "waiting" && (isRunning(s) || !isWaiting(s))) return false;
      if (filter === "needs" && s.status?.needsUser !== true) return false;
    }
    if (!needle) return true;
    return [s.displayName, s.provider, s.workspace, s.id, s.sessionRef, s.stateReason]
      .some(value => value?.toLowerCase().includes(needle));
  });

  const rank = (s: SessionRecord): number => {
    if (isRunning(s)) return 0;
    if (s.status?.needsUser) return 1;
    if (s.state === "WAITING_FOR_RESET") return 2;
    if (isHistory(s)) return 4;
    return 3;
  };
  return visible.sort((a, b) => {
    const byRank = rank(a) - rank(b);
    if (byRank !== 0) return byRank;
    const aNext = a.nextWakeAtMs ?? Number.POSITIVE_INFINITY;
    const bNext = b.nextWakeAtMs ?? Number.POSITIVE_INFINITY;
    if (aNext !== bNext) return aNext - bNext;
    return b.updatedAtMs - a.updatedAtMs;
  });
}

export function nextActionText(s: SessionRecord, now: number): string {
  if (s.status?.readiness === "waiting-original-tui") return s.status.recoveryNote;
  if (s.state === "WAITING_FOR_RESET" && s.nextWakeAtMs) {
    if (s.status && !s.status.recoveryArmed) return s.status.recoveryNote;
    const left = s.nextWakeAtMs - now;
    if (left > 0) {
      const estimated = s.resetBasis === "conservative-policy" || s.status?.estimatedNextCheck;
      return `${estimated ? "Estimated check" : "Continuation"} in ${fmtDuration(left)} · ${fmtTime(s.nextWakeAtMs)}`;
    }
    return "Continuation becoming eligible";
  }
  if (s.state === "RUNNING" || s.state === "RESUMING" || s.state === "CHECKING_AVAILABILITY") return "Monitoring the agent process";
  if (s.state === "PAUSED") return "Supervision stopped — safe to resume";
  if (s.state === "WAITING_FOR_USER") return s.status?.recoveryNote ?? s.stateReason ?? "Waiting for your input";
  if (s.state === "COMPLETED") return "Task completed";
  if (s.state === "CANCELLED") return "Explicitly cancelled";
  if (s.state === "FAILED") return s.stateReason ?? "Agent failed";
  return s.stateReason ?? "No next action recorded";
}
