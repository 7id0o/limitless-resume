import { describe, it, expect } from "vitest";
import { ConfigSchema } from "../../src/config/config.ts";
import {
  DEFAULT_UNATTENDED_MAX_MS,
  DEFAULT_UNATTENDED_RECOVERY_WINDOW_MS,
  MAX_UNATTENDED_MS,
  assessUnattendedBudget,
  effectiveUnattendedCapMs,
  initialUnattendedBudgetDeadline,
} from "../../src/core/unattended.ts";

const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;

describe("unattended budget policy", () => {
  it("defaults to a bounded 72h standard cap with a 6h recovery window", () => {
    const cfg = ConfigSchema.parse({});
    expect(cfg.maxUnattendedMs).toBe(72 * HOUR);
    expect(cfg.maxUnattendedMs).toBe(DEFAULT_UNATTENDED_MAX_MS);
    expect(cfg.unattendedRecoveryWindowMs).toBe(6 * HOUR);
    expect(cfg.unattendedRecoveryWindowMs).toBe(DEFAULT_UNATTENDED_RECOVERY_WINDOW_MS);
    expect(cfg.unattendedExtendedMaxMs).toBe(0);
    expect(effectiveUnattendedCapMs(cfg)).toBe(72 * HOUR);
  });

  it("initializes a multi-day quota wait with a reset-aware local deadline", () => {
    const wake = NOW + 50 * HOUR;
    const deadline = initialUnattendedBudgetDeadline(NOW, wake, 72 * HOUR, 6 * HOUR);
    expect(deadline).toBe(wake + 6 * HOUR);
    expect(deadline).toBeGreaterThan(NOW + 24 * HOUR);
    expect(deadline).toBeLessThanOrEqual(NOW + 72 * HOUR);
  });

  it("preserves the 24h floor for a short quota window without exceeding the cap", () => {
    const wake = NOW + 2 * HOUR;
    expect(initialUnattendedBudgetDeadline(NOW, wake, 72 * HOUR, 6 * HOUR)).toBe(NOW + 24 * HOUR);
    expect(initialUnattendedBudgetDeadline(NOW, wake, 12 * HOUR, 6 * HOUR)).toBe(NOW + 12 * HOUR);
  });

  it("detects a budget expiring before the provider-safe wake and reports the exact shortfall", () => {
    const reset = NOW + 48 * HOUR;
    const wake = reset + 3 * 60_000;
    const local = NOW + 24 * HOUR;
    const a = assessUnattendedBudget({ nowMs: NOW, budgetExpiresAtMs: local, resetAtMs: reset, wakeAtMs: wake, recoveryWindowMs: 6 * HOUR });
    expect(a.coverage).toBe("expires-before-wake");
    expect(a.expiresBeforeProviderReset).toBe(true);
    expect(a.requiredBudgetDeadlineMs).toBe(wake + 6 * HOUR);
    expect(a.shortfallMs).toBe(wake + 6 * HOUR - local);
  });

  it("distinguishes a budget that covers the wake but not the recovery window", () => {
    const reset = NOW + 40 * HOUR;
    const wake = reset + 3 * 60_000;
    const local = wake + HOUR;
    const a = assessUnattendedBudget({ nowMs: NOW, budgetExpiresAtMs: local, resetAtMs: reset, wakeAtMs: wake, recoveryWindowMs: 6 * HOUR });
    expect(a.coverage).toBe("short-recovery-window");
    expect(a.shortfallMs).toBe(5 * HOUR);
  });

  it("reports covered only when the wake and full recovery window fit", () => {
    const reset = NOW + 40 * HOUR;
    const wake = reset + 3 * 60_000;
    const a = assessUnattendedBudget({ nowMs: NOW, budgetExpiresAtMs: wake + 6 * HOUR, resetAtMs: reset, wakeAtMs: wake, recoveryWindowMs: 6 * HOUR });
    expect(a.coverage).toBe("covered");
    expect(a.shortfallMs).toBe(0);
  });

  it("supports an explicit longer-running cap but still bounds it", () => {
    const cfg = ConfigSchema.parse({ unattendedExtendedMaxMs: 7 * 24 * HOUR });
    expect(effectiveUnattendedCapMs(cfg)).toBe(7 * 24 * HOUR);
    expect(effectiveUnattendedCapMs({ maxUnattendedMs: 99 * 24 * HOUR, unattendedRecoveryWindowMs: 6 * HOUR })).toBe(MAX_UNATTENDED_MS);
    expect(() => ConfigSchema.parse({ maxUnattendedMs: MAX_UNATTENDED_MS + 1 })).toThrow();
    expect(() => ConfigSchema.parse({ unattendedExtendedMaxMs: MAX_UNATTENDED_MS + 1 })).toThrow();
  });
});
