/** Dashboard aggregation: only verified processes count as running. */
export interface CountableSession {
  state: string;
  archivedAtMs?: number;
  status?: {
    agentRunning?: boolean;
    recoveryArmed?: boolean;
    needsUser?: boolean;
    archived?: boolean;
  };
}

export interface DashboardCounts {
  running: number;
  scheduled: number;
  needsUser: number;
  completed: number;
  failed: number;
  history: number;
}

const TERMINAL = new Set(["COMPLETED", "FAILED", "CANCELLED"]);

export function summarizeSessions(sessions: CountableSession[]): DashboardCounts {
  const live = sessions.filter(s => !s.archivedAtMs && !s.status?.archived);
  return {
    running: live.filter(s => s.status?.agentRunning === true).length,
    scheduled: live.filter(s => s.status?.recoveryArmed === true).length,
    needsUser: live.filter(s => s.status?.needsUser === true).length,
    completed: live.filter(s => s.state === "COMPLETED").length,
    failed: live.filter(s => s.state === "FAILED" || s.state === "CANCELLED").length,
    history: sessions.filter(s => s.archivedAtMs !== undefined || s.status?.archived === true || TERMINAL.has(s.state)).length,
  };
}
