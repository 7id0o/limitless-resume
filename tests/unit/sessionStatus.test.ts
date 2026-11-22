import { describe, it, expect } from "vitest";
import { deriveSessionStatus, type SupervisionPolicy, type SessionStatusInput } from "../../src/ui/sessionStatus.ts";

const ON: SupervisionPolicy = { autoResume: true, manualOnly: false, dryRun: false };
const base: SessionStatusInput = {
  state: "WAITING_FOR_RESET", provider: "codex", sessionRef: "01a1-thread",
  nextWakeAtMs: Date.now() + 60_000, detachPid: undefined,
};

describe("honest session status (Phase 7)", () => {
  it("marks a waiting session ARMED only when policy + conversation id + wake all allow it", () => {
    const s = deriveSessionStatus(base, ON, false);
    expect(s.recoveryArmed).toBe(true);
    expect(s.agentRunning).toBe(false);
    expect(s.needsUser).toBe(false);
  });

  it("is NOT armed without a captured conversation id (would target an unknown chat)", () => {
    const s = deriveSessionStatus({ ...base, sessionRef: undefined }, ON, false);
    expect(s.recoveryArmed).toBe(false);
    expect(s.recoveryNote).toMatch(/conversation id/i);
  });

  it("is NOT armed when auto-resume is off, manual-only, or dry-run", () => {
    expect(deriveSessionStatus(base, { ...ON, autoResume: false }, false).recoveryArmed).toBe(false);
    expect(deriveSessionStatus(base, { ...ON, manualOnly: true }, false).recoveryNote).toMatch(/manual-only/i);
    expect(deriveSessionStatus(base, { ...ON, dryRun: true }, false).recoveryNote).toMatch(/dry-run/i);
  });

  it("is NOT armed without a scheduled wake", () => {
    const s = deriveSessionStatus({ ...base, nextWakeAtMs: undefined }, ON, false);
    expect(s.recoveryArmed).toBe(false);
    expect(s.recoveryNote).toMatch(/no wake time/i);
  });

  it("is NOT armed when the unattended budget expires before the scheduled wake", () => {
    const wake = Date.now() + 48 * 3_600_000;
    const s = deriveSessionStatus({ ...base, nextWakeAtMs: wake, budgetExpiresAtMs: wake - 60_000 }, ON, false);
    expect(s.recoveryArmed).toBe(false);
    expect(s.readiness).toBe("needs-action");
    expect(s.needsUser).toBe(true);
    expect(s.needsKind).toBe("budget");
    expect(s.recoveryNote).toMatch(/budget expires/i);
    expect(s.recoveryNote).toMatch(/pause/i);
  });

  it("is armed again after the budget is explicitly extended beyond the wake", () => {
    const wake = Date.now() + 48 * 3_600_000;
    const s = deriveSessionStatus({ ...base, nextWakeAtMs: wake, budgetExpiresAtMs: wake + 60_000 }, ON, false);
    expect(s.recoveryArmed).toBe(true);
    expect(s.needsUser).toBe(false);
  });

  it("explains a multi-day plan blocked by the LOCAL budget, not a provider deadline", () => {
    const now = Date.now();
    const reset = now + 50 * 3_600_000;
    const wake = reset + 3 * 60_000;
    const s = deriveSessionStatus({
      ...base, nextWakeAtMs: wake, resetAtMs: reset, budgetExpiresAtMs: now + 24 * 3_600_000,
    }, { ...ON, recoveryWindowMs: 6 * 3_600_000 }, false);
    expect(s.recoveryArmed).toBe(false);
    expect(s.needsKind).toBe("budget");
    expect(s.budgetCoverage).toBe("expires-before-wake");
    expect(s.providerResetAtMs).toBe(reset);
    expect(s.providerSafeWakeAtMs).toBe(wake);
    expect(s.localBudgetDeadlineMs).toBe(now + 24 * 3_600_000);
    expect(s.requiredBudgetDeadlineMs).toBe(wake + 6 * 3_600_000);
    expect(s.recoveryNote).toMatch(/LOCAL budget deadline/i);
    expect(s.recoveryNote).toMatch(/provider quota reset/i);
    expect(s.recoveryNote).toMatch(/cover-reset/i);
  });

  it("keeps a plan armed when it covers the wake but warns about a short recovery window", () => {
    const now = Date.now();
    const reset = now + 40 * 3_600_000;
    const wake = reset + 3 * 60_000;
    const s = deriveSessionStatus({
      ...base, nextWakeAtMs: wake, resetAtMs: reset, budgetExpiresAtMs: wake + 3_600_000,
    }, { ...ON, recoveryWindowMs: 6 * 3_600_000 }, false);
    expect(s.recoveryArmed).toBe(true);
    expect(s.budgetCoverage).toBe("short-recovery-window");
    expect(s.needsUser).toBe(true);
    expect(s.needsKind).toBe("budget");
    expect(s.recoveryNote).toMatch(/recovery window/i);
    expect(s.recoveryNote).toMatch(/not.*provider quota|separate.*provider/i);
  });

  it("explains an expired LOCAL budget on a paused session", () => {
    const now = Date.now();
    const reset = now + 50 * 3_600_000;
    const s = deriveSessionStatus({
      state: "PAUSED", provider: "codex", sessionRef: "01a1-thread", resetAtMs: reset,
      nextWakeAtMs: reset + 3 * 60_000, budgetExpiresAtMs: now - 1,
      stateReason: "unattended budget exhausted",
    }, { ...ON, recoveryWindowMs: 6 * 3_600_000 }, false);
    expect(s.recoveryArmed).toBe(false);
    expect(s.needsKind).toBe("budget");
    expect(s.recoveryNote).toMatch(/local supervision budget expired/i);
    expect(s.recoveryNote).toMatch(/separate deadlines/i);
  });

  it("distinguishes a still-running interactive TUI from armed recovery", () => {
    const s = deriveSessionStatus({
      state: "WAITING_FOR_USER", provider: "codex", sessionRef: "01a1-thread",
      detachPid: 999, stateReason: "original agent process (pid 999) is STILL alive — refusing to start a second agent",
    }, ON, true);
    expect(s.recoveryArmed).toBe(false);
    expect(s.needsUser).toBe(true);
    expect(s.agentRunning).toBe(true);
    expect(s.childPid).toBe(999);
    expect(s.recoveryNote).toMatch(/close it/i);
  });

  it("labels an armed quota wait whose original TUI is still open as waiting for that TUI, never generic needs-you", () => {
    const s = deriveSessionStatus({
      state: "WAITING_FOR_RESET", provider: "codex", sessionRef: "01a1-thread",
      detachPid: 999, nextWakeAtMs: Date.now() + 60_000, resetAtMs: Date.now() + 30_000,
    }, ON, true);
    expect(s.recoveryArmed).toBe(true);
    expect(s.readiness).toBe("waiting-original-tui");
    expect(s.needsUser).toBe(true);
    expect(s.needsKind).toBe("live-child");
    expect(s.recoveryNote).toMatch(/original TUI/i);
  });

  it("marks the same wait as an explicit safe-handoff candidate, with no manual close required, when authorized", () => {
    const s = deriveSessionStatus({
      state: "WAITING_FOR_RESET", provider: "codex", sessionRef: "01a1-thread",
      detachPid: 999, nextWakeAtMs: Date.now() + 60_000, resetAtMs: Date.now() + 30_000,
    }, { ...ON, handoffOpenTui: true }, true);
    expect(s.readiness).toBe("waiting-original-tui");
    expect(s.needsUser).toBe(false);
    expect(s.recoveryNote).toMatch(/idle handoff|replace/i);
  });

  it("reports a running process without pretending recovery is armed", () => {
    const s = deriveSessionStatus({ state: "RUNNING", provider: "codex", detachPid: 1234, sessionRef: "x" }, ON, true);
    expect(s.agentRunning).toBe(true);
    expect(s.recoveryArmed).toBe(false);
  });

  it("does not claim a running process for a terminal session", () => {
    const s = deriveSessionStatus({ state: "COMPLETED", provider: "codex", detachPid: 1234 }, ON, true);
    expect(s.agentRunning).toBe(false);
    expect(s.recoveryArmed).toBe(false);
  });

  it("adds the Gemini exact-listing caveat to an armed session", () => {
    const s = deriveSessionStatus({ ...base, provider: "gemini" }, ON, false);
    expect(s.recoveryArmed).toBe(true);
    expect(s.recoveryNote).toMatch(/listable/i);
  });
});
