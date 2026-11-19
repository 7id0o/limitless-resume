import { describe, it, expect } from "vitest";
import { summarizeSessions } from "../../src/ui/sessionCounts.ts";
import { deriveSessionStatus } from "../../src/ui/sessionStatus.ts";

const policy = { autoResume: true, manualOnly: false, dryRun: false, noResetAutomatic: true };

describe("TEST 7 — dashboard accuracy", () => {
  it("20 parked + 3 scheduled + 2 verified running are not collapsed into 23 'Active'", () => {
    const sessions = [
      ...Array.from({ length: 20 }, (_, i) => ({
        state: "WAITING_FOR_USER",
        status: { agentRunning: false, recoveryArmed: false, needsUser: true },
        id: `parked-${i}`,
      })),
      ...Array.from({ length: 3 }, (_, i) => ({
        state: "WAITING_FOR_RESET",
        status: { agentRunning: false, recoveryArmed: true, needsUser: false },
        id: `scheduled-${i}`,
      })),
      { state: "RUNNING", status: { agentRunning: true, recoveryArmed: false, needsUser: false }, id: "live-1" },
      { state: "RUNNING", status: { agentRunning: true, recoveryArmed: false, needsUser: false }, id: "live-2" },
      { state: "COMPLETED", status: { agentRunning: false, recoveryArmed: false, needsUser: false }, id: "done" },
      { state: "CANCELLED", status: { agentRunning: false, recoveryArmed: false, needsUser: false }, id: "cancelled" },
      { state: "FAILED", status: { agentRunning: false, recoveryArmed: false, needsUser: false }, id: "failed" },
      { state: "WAITING_FOR_USER", status: { agentRunning: false, archived: true }, archivedAtMs: 123, id: "archived" },
    ];
    const c = summarizeSessions(sessions);
    expect(c.running).toBe(2);       // verified live pids only
    expect(c.scheduled).toBe(3);
    expect(c.needsUser).toBe(20);    // archived parked row excluded
    expect(c.completed).toBe(1);
    expect(c.failed).toBe(2);
    expect(c.history).toBe(4);       // completed + cancelled + failed + archived
  });

  it("a stale RUNNING row with no verified child is not counted as running", () => {
    const c = summarizeSessions([{ state: "RUNNING", status: { agentRunning: false } }]);
    expect(c.running).toBe(0);
  });
});

describe("intervention status distinguishes real blockers", () => {
  it("quota-time is explicit but armed estimate is labeled conservative", () => {
    const parked = deriveSessionStatus({
      state: "WAITING_FOR_USER",
      provider: "codex",
      sessionRef: "01a1",
      detachPid: 25348,
      stateReason: "limit-related message without a resolvable reset time; manual handling (quota exhausted (interactive multiline))",
    }, policy, false);
    expect(parked.needsUser).toBe(true);
    expect(parked.needsKind).toBe("quota-time");
    expect(parked.recoveryNote).toMatch(/conservative estimated checks|verified reset/i);

    const estimated = deriveSessionStatus({
      state: "WAITING_FOR_RESET",
      provider: "codex",
      sessionRef: "01a1",
      resetBasis: "conservative-policy",
      nextWakeAtMs: Date.now() + 30 * 60_000,
    }, policy, false);
    expect(estimated.recoveryArmed).toBe(true);
    expect(estimated.estimatedNextCheck).toBe(true);
    expect(estimated.nextWakeConfirmed).toBe(false);
    expect(estimated.recoveryNote).toMatch(/ESTIMATED/);
  });

  it("live child and identity blockers do not claim recovery is armed", () => {
    const live = deriveSessionStatus({
      state: "WAITING_FOR_USER",
      provider: "codex",
      sessionRef: "01a1",
      detachPid: 34080,
      stateReason: "original agent process (pid 34080) is STILL alive — refusing to start a second agent",
    }, policy, true);
    expect(live.needsKind).toBe("live-child");
    expect(live.agentRunning).toBe(true);
    expect(live.recoveryArmed).toBe(false);

    const identity = deriveSessionStatus({
      state: "WAITING_FOR_USER",
      provider: "codex",
      stateReason: "supervisor crashed; no persisted task prompt and no provider conversation id",
    }, policy, false);
    expect(identity.needsKind).toBe("identity");
    expect(identity.recoveryArmed).toBe(false);
  });

  it("user-provided reset is never described as provider-confirmed", () => {
    const s = deriveSessionStatus({
      state: "WAITING_FOR_RESET",
      provider: "codex",
      sessionRef: "01a1",
      resetAtMs: Date.now() + 60_000,
      resetBasis: "user-provided",
      nextWakeAtMs: Date.now() + 120_000,
    }, policy, false);
    expect(s.recoveryNote).toMatch(/user-provided, not provider-confirmed/i);
  });
});
