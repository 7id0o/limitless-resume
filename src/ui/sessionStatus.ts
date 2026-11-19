/**
 * Honest session presentation (release hardening Phase 7).
 *
 * "A process is running" and "automatic recovery is armed" are NOT the same
 * thing, and neither is "the task is progressing". The UI renders exactly what
 * this module derives from persisted state + live config, so a session that
 * cannot actually auto-resume can never look armed.
 */

export interface SessionStatusInput {
  state: string;
  sessionRef?: string;
  detachPid?: number;
  nextWakeAtMs?: number;
  stateReason?: string;
  provider: string;
}

export interface SupervisionPolicy {
  autoResume: boolean;
  manualOnly: boolean;
  dryRun: boolean;
}

export interface SessionStatus {
  /** A live agent child process exists right now (verified pid liveness). */
  agentRunning: boolean;
  childPid?: number;
  /** Automatic continuation is genuinely possible with the current policy. */
  recoveryArmed: boolean;
  /** Why it is (not) armed — always populated for waiting sessions. */
  recoveryNote: string;
  /** A human must act before this session can progress. */
  needsUser: boolean;
}

const RUNNING_STATES = new Set(["RUNNING", "RESUMING", "CHECKING_AVAILABILITY"]);
const WAITING_STATES = new Set(["WAITING_FOR_RESET", "RATE_LIMITED"]);

export function deriveSessionStatus(
  rec: SessionStatusInput,
  policy: SupervisionPolicy,
  childAlive: boolean
): SessionStatus {
  const agentRunning = RUNNING_STATES.has(rec.state) || (rec.state === "WAITING_FOR_RESET" && childAlive);
  const childPid = rec.detachPid && childAlive ? rec.detachPid : undefined;

  if (rec.state === "WAITING_FOR_USER" || rec.state === "PAUSED") {
    const stillRunning = /STILL alive/i.test(rec.stateReason ?? "");
    return {
      agentRunning: childAlive,
      childPid,
      recoveryArmed: false,
      recoveryNote: stillRunning
        ? "Not armed: the original agent process is still running. Close it and the recorded wake plan continues this exact conversation automatically — or resume manually."
        : rec.state === "PAUSED"
          ? "Not armed: supervision is paused. Use Resume now for one authorized attempt."
          : `Not armed: manual action required${rec.stateReason ? ` — ${rec.stateReason}` : ""}.`,
      needsUser: true,
    };
  }

  if (WAITING_STATES.has(rec.state)) {
    const base = { agentRunning, childPid, needsUser: false };
    if (rec.state === "RATE_LIMITED") {
      return { ...base, recoveryArmed: false, recoveryNote: "Quota wait is being planned; no continuation is eligible yet." };
    }
    if (!rec.nextWakeAtMs) {
      return { ...base, recoveryArmed: false, recoveryNote: "Not armed: no wake time is scheduled for this session." };
    }
    if (!rec.sessionRef) {
      return { ...base, recoveryArmed: false, recoveryNote: "Not armed: no provider conversation id was captured, so a continuation would target an unknown conversation. Resume manually after review." };
    }
    if (policy.dryRun) {
      return { ...base, recoveryArmed: false, recoveryNote: "Not armed: dry-run mode. The plan will be verified but nothing is delivered." };
    }
    if (policy.manualOnly) {
      return { ...base, recoveryArmed: false, recoveryNote: "Not armed: manual-only mode. Use Resume now for one authorized attempt." };
    }
    if (!policy.autoResume) {
      return { ...base, recoveryArmed: false, recoveryNote: "Not armed: automatic resumption is disabled in Settings. Use Resume now for one authorized attempt." };
    }
    return {
      ...base,
      recoveryArmed: true,
      recoveryNote: rec.provider === "gemini"
        ? "Armed: continuation is scheduled, but Gemini requires the session to be exactly listable at wake time; otherwise it parks instead of guessing."
        : "Armed: the exact provider conversation will be resumed at the scheduled time.",
    };
  }

  if (RUNNING_STATES.has(rec.state)) {
    return {
      agentRunning,
      childPid,
      recoveryArmed: false,
      recoveryNote: agentRunning
        ? "Agent process is running. If it reports a quota limit, a recovery plan is scheduled automatically."
        : "No verified agent process is attached while the state says running — recovery will re-check this session.",
      needsUser: false,
    };
  }

  return {
    agentRunning: false,
    childPid: undefined,
    recoveryArmed: false,
    recoveryNote: "Task reached a terminal state; nothing is scheduled.",
    needsUser: false,
  };
}
