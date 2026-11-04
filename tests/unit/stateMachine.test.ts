import { describe, it, expect } from "vitest";
import { transition, isTerminal, type SessionState } from "../../src/core/stateMachine.ts";

describe("finite-state machine", () => {
  it("start moves INITIALIZING to RUNNING", () => {
    expect(transition("INITIALIZING", { type: "start" })).toEqual({ state: "RUNNING", reason: "supervisor started" });
  });

  it("quota-limited from RUNNING", () => {
    expect(transition("RUNNING", { type: "quota-limited" })?.state).toBe("RATE_LIMITED");
  });

  it("wait-scheduled only from RATE_LIMITED", () => {
    expect(transition("RATE_LIMITED", { type: "wait-scheduled" })?.state).toBe("WAITING_FOR_RESET");
    expect(transition("RUNNING", { type: "wait-scheduled" })).toBeNull();
  });

  it("wake-check → CHECKING_AVAILABILITY only from WAITING_FOR_RESET/PAUSED", () => {
    expect(transition("WAITING_FOR_RESET", { type: "wake-check" })?.state).toBe("CHECKING_AVAILABILITY");
    expect(transition("RUNNING", { type: "wake-check" })).toBeNull();
  });

  it("terminal states transition to nothing", () => {
    for (const t of ["COMPLETED", "FAILED", "CANCELLED"] as SessionState[]) {
      expect(isTerminal(t)).toBe(true);
      expect(transition(t, { type: "cancel" })).toBeNull();
    }
  });

  it("cancel stops everything in progress", () => {
    expect(transition("RUNNING", { type: "cancel" })?.state).toBe("CANCELLED");
    expect(transition("WAITING_FOR_RESET", { type: "cancel" })?.state).toBe("CANCELLED");
  });

  it("needs-user from running workflows", () => {
    expect(transition("RUNNING", { type: "needs-user", reason: "approval" })?.state).toBe("WAITING_FOR_USER");
  });

  it("budget-expired pauses a waiting session", () => {
    expect(transition("WAITING_FOR_RESET", { type: "budget-expired" })?.state).toBe("PAUSED");
    // Crash recovery can reach the budget gate while the record still says RUNNING.
    expect(transition("RUNNING", { type: "budget-expired" })?.state).toBe("PAUSED");
  });
});
