import type { SessionState } from "./types.ts";

/**
 * Explicit transition table for the resume FSM (spec §7).
 * Commands come from either the user (pause/cancel/resume) or the supervisor engine.
 */
export type FsmCommand =
  | { type: "start" }
  | { type: "agent-active" }
  | { type: "quota-limited" }              // classified A (event QUOTA_EXHAUSTED) recorded, awaiting wake plan
  | { type: "wait-scheduled" }
  | { type: "wake-check" }
  | { type: "availability-ok" }
  | { type: "availability-failed"; reason: string }
  | { type: "resume-committed" }
  | { type: "resume-delivered" }
  | { type: "resume-confirmed" }
  | { type: "resume-failed"; reason: string }
  | { type: "completed" }
  | { type: "needs-user"; reason: string }
  | { type: "user-resolved" }
  | { type: "pause" }
  | { type: "unpause" }
  | { type: "cancel" }
  | { type: "budget-expired" }
  | { type: "fail"; reason: string };

export type FsmResult = { state: SessionState; reason?: string } | null;

const TERMINAL: readonly SessionState[] = ["COMPLETED", "FAILED", "CANCELLED"];
export function isTerminal(state: SessionState): boolean { return TERMINAL.includes(state); }

/**
 * Allowed transitions; anything not listed is rejected (no implicit transitions).
 * Reference table only: runtime enforcement lives in SessionSupervisor.apply(),
 * which also permits same-state field patches and engine-specific recovery edges.
 * Keep this table aligned when apply()'s transition table changes.
 */
export function transition(state: SessionState, cmd: FsmCommand): FsmResult {
  switch (cmd.type) {
    case "start": {
      if (state === "INITIALIZING") return { state: "RUNNING", reason: "supervisor started" };
      return null;
    }
    case "agent-active":
      return state === "INITIALIZING" || state === "RESUMING" ? { state: "RUNNING" } : null;
    case "quota-limited":
      return (state === "RUNNING" || state === "RESUMING") ? { state: "RATE_LIMITED" } : null;
    case "wait-scheduled":
      return state === "RATE_LIMITED" ? { state: "WAITING_FOR_RESET" } : null;
    case "wake-check":
      return state === "WAITING_FOR_RESET" || state === "PAUSED"
        ? { state: "CHECKING_AVAILABILITY" } : null;
    case "availability-ok":
      return state === "CHECKING_AVAILABILITY" ? { state: "RESUMING" } : null;
    case "availability-failed":
      return state === "CHECKING_AVAILABILITY"
        ? { state: "WAITING_FOR_USER", reason: cmd.reason } : null;
    case "resume-committed":
    case "resume-delivered":
      return state === "RESUMING" ? { state: "RESUMING" } : null;
    case "resume-confirmed":
      return state === "RESUMING" ? { state: "RUNNING" } : null;
    case "resume-failed":
      return state === "RESUMING" || state === "CHECKING_AVAILABILITY"
        ? { state: "WAITING_FOR_USER", reason: cmd.reason } : null;
    case "completed":
      return state === "RUNNING" || state === "RESUMING" || state === "INITIALIZING"
        ? { state: "COMPLETED" } : null;
    case "needs-user":
      if (state === "INITIALIZING" || state === "RUNNING" || state === "RESUMING" ||
          state === "CHECKING_AVAILABILITY" || state === "RATE_LIMITED") {
        return { state: "WAITING_FOR_USER", reason: cmd.reason };
      }
      return null;
    case "user-resolved":
      return state === "WAITING_FOR_USER" ? { state: "RUNNING" } : null;
    case "pause":
      return state === "RUNNING" || state === "WAITING_FOR_RESET" || state === "RATE_LIMITED" || state === "RESUMING"
        ? { state: "PAUSED", reason: "user paused supervision" } : null;
    case "unpause":
      return state === "PAUSED" ? { state: "WAITING_FOR_RESET", reason: "user resumed supervision" } : null;
    case "cancel":
      return isTerminal(state) ? null : { state: "CANCELLED", reason: "user cancelled" };
    case "budget-expired":
      // RUNNING is included for crash recovery, which can hit the budget gate
      // before it has a chance to classify a quota event.
      if (state === "RUNNING" || state === "WAITING_FOR_RESET" || state === "RATE_LIMITED" || state === "CHECKING_AVAILABILITY") {
        return { state: "PAUSED", reason: "unattended budget exhausted" };
      }
      return null;
    case "fail":
      return !isTerminal(state) ? { state: "FAILED", reason: cmd.reason } : null;
  }
}
