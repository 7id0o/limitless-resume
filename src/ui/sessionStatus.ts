/**
 * Session status presentation for the UI.
 *
 * "A process is running" and "automatic recovery is armed" are NOT the same
 * thing, and neither is "the task is progressing". The UI renders exactly what
 * this module derives from persisted state + live config, so a session that
 * cannot actually auto-resume can never look armed.
 */

import { assessUnattendedBudget, type BudgetCoverage } from "../core/unattended.ts";

export type InterventionKind =
  | "quota-time"
  | "live-child"
  | "identity"
  | "auth"
  | "approval"
  | "billing"
  | "workspace"
  | "budget"
  | "other";

export interface SessionStatusInput {
  state: string;
  sessionRef?: string;
  detachPid?: number;
  resetAtMs?: number;
  resetBasis?: string;
  nextWakeAtMs?: number;
  budgetExpiresAtMs?: number;
  stateReason?: string;
  provider: string;
  archivedAtMs?: number;
}

export interface SupervisionPolicy {
  autoResume: boolean;
  manualOnly: boolean;
  dryRun: boolean;
  /** Authorized bounded checking when a verified quota has no reset timestamp. */
  noResetAutomatic?: boolean;
  /** Explicit opt-in idle quota-blocked TUI handoff/reopen. */
  handoffOpenTui?: boolean;
  /** Local recovery window after the provider-safe wake (not a provider deadline). */
  recoveryWindowMs?: number;
}

export interface SessionStatus {
  /** A live agent child process exists right now (verified pid liveness only). */
  agentRunning: boolean;
  childPid?: number;
  /** Automatic continuation is possible with the current policy. */
  recoveryArmed: boolean;
  /** Honest readiness label; never collapse a live TUI into generic "Needs you". */
  readiness?: "armed" | "waiting-original-tui" | "agent-running" | "quota-wait" | "needs-action" | "terminal";
  /** Why it is (not) armed — always populated for waiting sessions. */
  recoveryNote: string;
  /** A human must act before this session can progress. */
  needsUser: boolean;
  /** Machine-readable reason for the exact intervention UI. */
  needsKind?: InterventionKind;
  /** The next wake is our conservative estimate, not a provider timestamp. */
  estimatedNextCheck?: boolean;
  /** The provider (or user) supplied an explicit deadline. */
  nextWakeConfirmed?: boolean;
  archived?: boolean;
  /** Provider quota deadline, shown separately from the local supervision cap. */
  providerResetAtMs?: number;
  /** Provider reset + safety margin + post-reset delay: when auto-resume may wake. */
  providerSafeWakeAtMs?: number;
  /** Local unattended cap: a supervision deadline, NOT a provider quota deadline. */
  localBudgetDeadlineMs?: number;
  /** Local deadline required to cover the wake plus the configured recovery window. */
  requiredBudgetDeadlineMs?: number;
  budgetShortfallMs?: number;
  budgetCoverage?: BudgetCoverage;
}

const RUNNING_STATES = new Set(["RUNNING", "RESUMING", "CHECKING_AVAILABILITY"]);
const WAITING_STATES = new Set(["WAITING_FOR_RESET", "RATE_LIMITED"]);

export function classifyIntervention(reason?: string): InterventionKind {
  const r = reason ?? "";
  if (/STILL alive|original agent process|close the interactive/i.test(r)) return "live-child";
  if (/conversation id|session identity|identity (?:missing|unverified)|no exact provider/i.test(r)) return "identity";
  if (/quota.*(?:reset|time|timestamp)|limit-related message|no provider reset|no reset time/i.test(r)) return "quota-time";
  if (/auth|log ?in|sign ?in|credential|token/i.test(r)) return "auth";
  if (/approval|permission|approve|\[y\/n\]/i.test(r)) return "approval";
  if (/billing|payment|credit|insufficient funds/i.test(r)) return "billing";
  if (/workspace changed|continuity/i.test(r)) return "workspace";
  if (/budget exhausted|retry budget|unattended budget/i.test(r)) return "budget";
  return "other";
}

export function deriveSessionStatus(
  rec: SessionStatusInput,
  policy: SupervisionPolicy,
  childAlive: boolean
): SessionStatus {
  // Only a verified live child counts as running. A stale RUNNING state with no
  // process is surfaced as an anomaly, never added to the dashboard's running
  // counter (the screenshot's "23 Active" included 20 parked sessions).
  const agentRunning = childAlive;
  const childPid = rec.detachPid && childAlive ? rec.detachPid : undefined;
  const now = Date.now();
  const estimatedNextCheck = rec.resetBasis === "conservative-policy";
  const nextWakeConfirmed = rec.nextWakeAtMs !== undefined
    && rec.resetAtMs !== undefined
    && rec.resetBasis !== "conservative-policy";
  const budget = assessUnattendedBudget({
    nowMs: now,
    budgetExpiresAtMs: rec.budgetExpiresAtMs,
    resetAtMs: rec.resetAtMs,
    wakeAtMs: rec.nextWakeAtMs,
    recoveryWindowMs: policy.recoveryWindowMs ?? 0,
  });
  const budgetFields = {
    providerResetAtMs: budget.providerResetAtMs,
    providerSafeWakeAtMs: budget.providerSafeWakeAtMs,
    localBudgetDeadlineMs: budget.localBudgetDeadlineMs,
    requiredBudgetDeadlineMs: budget.requiredBudgetDeadlineMs,
    budgetShortfallMs: budget.shortfallMs,
    budgetCoverage: budget.coverage,
  };

  if (rec.archivedAtMs) {
    return {
      ...budgetFields,
      agentRunning: false,
      recoveryArmed: false,
      recoveryNote: "Archived history — no recovery is scheduled. Archiving does not delete the provider conversation.",
      needsUser: false,
      archived: true,
    };
  }

  if (rec.state === "WAITING_FOR_USER" || rec.state === "PAUSED") {
    const classified = classifyIntervention(rec.stateReason);
    // A verified live child is the stronger blocker: even if the reason text is
    // about a missing quota timestamp, no recovery may run until it closes.
    const expiredBudget = budget.localBudgetDeadlineMs !== undefined && budget.localBudgetDeadlineMs <= now;
    const kind: InterventionKind = childAlive ? "live-child" : expiredBudget ? "budget" : classified;
    let note: string;
    switch (kind) {
      case "live-child":
        note = rec.provider === "freebuff"
          ? "Not armed: the Freebuff window is still open and Freebuff has no headless resume. Send a message there, or enable continuation typing (resume.allowPtyInjection) so it is typed automatically after the session boundary."
          : "Not armed: the original interactive agent is still running. No duplicate agent will start. Close it (the original TUI) and the saved exact-session plan resumes automatically, or resume manually.";
        break;
      case "quota-time":
        note = "Not armed: a quota interruption was verified but no reset time is available. Enable conservative estimated checks, enter a verified reset time, or resume manually.";
        break;
      case "identity":
        note = "Not armed: the exact provider conversation id is missing, so a continuation could target the wrong thread. Resume manually or restore the exact id.";
        break;
      case "auth":
        note = "Not armed: provider authentication is required. Sign in, then resume this exact conversation.";
        break;
      case "approval":
        note = "Not armed: the agent is waiting for an approval decision. Open the original terminal and decide there — approvals are never bypassed.";
        break;
      case "billing":
        note = "Not armed: the provider reports a billing/credit problem. Resolve it with the provider, then resume.";
        break;
      case "workspace":
        note = "Not armed: the workspace changed while this conversation was paused, so continuity cannot be guaranteed. Review it and resume manually.";
        break;
      case "budget":
        note = budget.localBudgetDeadlineMs !== undefined
          ? `Not armed: the local supervision budget expired ${new Date(budget.localBudgetDeadlineMs).toLocaleString()}${budget.providerResetAtMs !== undefined ? `; the provider quota reset is ${new Date(budget.providerResetAtMs).toLocaleString()}` : ""}. These are separate deadlines. Extend the local budget explicitly or resume manually.`
          : "Not armed: the local supervision budget is exhausted. This is separate from the provider quota deadline. Extend it explicitly or resume manually.";
        break;
      default:
        note = rec.state === "PAUSED"
          ? "Not armed: supervision is paused. Use Resume now for one authorized attempt."
          : `Not armed: manual action required${rec.stateReason ? ` — ${rec.stateReason}` : ""}.`;
    }
    return {
      ...budgetFields,
      agentRunning,
      childPid,
      recoveryArmed: false,
      readiness: "needs-action",
      recoveryNote: note,
      needsUser: true,
      needsKind: kind,
      estimatedNextCheck,
      nextWakeConfirmed,
    };
  }

  if (WAITING_STATES.has(rec.state)) {
    const base = { ...budgetFields, agentRunning, childPid, needsUser: false, estimatedNextCheck, nextWakeConfirmed };
    if (rec.state === "RATE_LIMITED") {
      return { ...base, recoveryArmed: false, recoveryNote: "Quota wait is being planned; no continuation is eligible yet." };
    }
    if (!rec.nextWakeAtMs) {
      return { ...base, recoveryArmed: false, recoveryNote: "Not armed: no wake time is scheduled for this session." };
    }
    // Freebuff types the continuation into its still-open window, which does
    // not target an id; a closed window has no headless path, so it still parks.
    const inWindowNoId = rec.provider === "freebuff" && childAlive;
    if (!rec.sessionRef && !inWindowNoId) {
      return {
        ...base,
        recoveryArmed: false,
        recoveryNote: rec.provider === "freebuff"
          ? "Not armed: Freebuff has no headless resume and its window is closed. Reopen the exact chat with `freebuff --continue <chat-id>`."
          : "Not armed: no provider conversation id was captured, so a continuation would target an unknown conversation. Resume manually after review.",
        needsUser: true,
        needsKind: "identity",
      };
    }
    // A wake after the runtime cap is not an eligible continuation: the
    // supervisor will pause instead of delivering. Surface that BEFORE the
    // wake so the UI never calls a doomed plan "armed".
    if (budget.coverage === "expires-before-wake") {
      const local = budget.localBudgetDeadlineMs!;
      const wake = budget.providerSafeWakeAtMs!;
      const reset = budget.providerResetAtMs;
      return {
        ...base,
        recoveryArmed: false,
        readiness: "needs-action",
        needsUser: true,
        needsKind: "budget",
        recoveryNote: `Not armed: the local supervision budget expires ${new Date(local).toLocaleString()}, before the provider-safe wake ${new Date(wake).toLocaleString()}${reset !== undefined ? ` (provider quota reset ${new Date(reset).toLocaleString()})` : ""}. This is a LOCAL budget deadline, not the provider quota deadline. The wake will pause rather than resume; extend this session's budget explicitly (CLI: limitless budget <id> --cover-reset) or resume manually.`,
      };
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
    if (estimatedNextCheck && policy.noResetAutomatic === false) {
      return {
        ...base,
        recoveryArmed: false,
        recoveryNote: "Not armed: this is an estimated check, but conservative no-reset retries are disabled. Enable them or enter a verified reset time.",
      };
    }
    if (childAlive) {
      if (rec.provider === "freebuff") {
        return {
          ...base,
          recoveryArmed: true,
          readiness: "waiting-original-tui",
          needsUser: false,
          recoveryNote: "The Freebuff window is still open. After its free session boundary the continuation is typed into that window to start the next session (explicit typing opt-in); keep the window open.",
        };
      }
      return {
        ...base,
        recoveryArmed: true,
        readiness: "waiting-original-tui",
        needsUser: policy.handoffOpenTui !== true,
        needsKind: policy.handoffOpenTui === true ? undefined : "live-child",
        recoveryNote: policy.handoffOpenTui === true
          ? "Quota plan is scheduled. The original TUI is still running; because verified idle handoff is explicitly enabled, the supervisor may replace that one quota-blocked process after a quiet period and reopen the exact conversation. It will not act while the agent is producing output."
          : "Quota plan is scheduled, but the original TUI is still running. No duplicate agent will start. Close that TUI when safe for automatic resume; enable the explicit idle handoff option if you want the supervisor to replace a verified quota-blocked TUI.",
      };
    }
    const budgetWarning = budget.coverage === "short-recovery-window"
      ? ` The local supervision budget expires ${new Date(budget.localBudgetDeadlineMs!).toLocaleString()}, before the full recovery window after the provider-safe wake. This local cap is separate from the provider quota deadline; extend it explicitly if the continuation may need more time after waking.`
      : "";
    return {
      ...base,
      recoveryArmed: true,
      readiness: "armed",
      needsUser: budget.coverage === "short-recovery-window",
      needsKind: budget.coverage === "short-recovery-window" ? "budget" : undefined,
      recoveryNote: (estimatedNextCheck
        ? "Armed with an ESTIMATED next check: the provider did not state a reset time. This is conservative, bounded, and will be replaced by any authoritative reset discovered later."
        : rec.resetBasis === "user-provided"
          ? "Armed at the reset time you entered. This is user-provided, not provider-confirmed."
          : rec.provider === "gemini"
            ? "Armed: continuation is scheduled, but Gemini requires the session to be exactly listable at wake time; otherwise it parks instead of guessing."
            : "Armed: the exact provider conversation will be resumed at the scheduled time.") + budgetWarning,
    };
  }

  if (RUNNING_STATES.has(rec.state)) {
    return {
      ...budgetFields,
      agentRunning,
      childPid,
      recoveryArmed: false,
      readiness: "agent-running",
      recoveryNote: agentRunning
        ? "Agent process is running. If it reports a quota limit, a recovery plan is scheduled automatically."
        : "State says running, but no verified agent process is attached. Recovery will re-check this session.",
      needsUser: false,
      estimatedNextCheck,
      nextWakeConfirmed,
    };
  }

  return {
    agentRunning: false,
    childPid: undefined,
    recoveryArmed: false,
    readiness: "terminal",
    recoveryNote: "Task reached a terminal state; nothing is scheduled.",
    needsUser: false,
    estimatedNextCheck,
    nextWakeConfirmed,
  };
}
