/**
 * Local supervision-budget policy.
 *
 * A provider quota reset and the local unattended budget are DIFFERENT clocks.
 * The provider deadline is authoritative for when a continuation may be
 * eligible; the local budget is a hard cap on how long this process may keep
 * supervising unattended. A plan is only truly recoverable when the local
 * budget also covers the provider-safe wake plus a bounded recovery window.
 */

const HOUR_MS = 3_600_000;

/** Standard default: long enough for common multi-day provider windows. */
export const DEFAULT_UNATTENDED_MAX_MS = 72 * HOUR_MS;
/** Time beyond the provider-safe wake reserved for one governed recovery. */
export const DEFAULT_UNATTENDED_RECOVERY_WINDOW_MS = 6 * HOUR_MS;
/** Preserve the old 24h floor for short quota windows, without hiding multi-day ones. */
export const MIN_INITIAL_UNATTENDED_MS = 24 * HOUR_MS;
/** Absolute upper bound for any configured or explicitly extended cap. */
export const MAX_UNATTENDED_MS = 30 * 24 * HOUR_MS;
/** Explicit opt-in cap when long-running supervision is enabled. */
export const DEFAULT_EXTENDED_UNATTENDED_MS = 7 * 24 * HOUR_MS;

export interface UnattendedPolicyConfig {
  maxUnattendedMs: number;
  unattendedExtendedMaxMs?: number;
  unattendedRecoveryWindowMs: number;
}

export type BudgetCoverage =
  | "no-wake"
  | "no-budget"
  | "expires-before-wake"
  | "short-recovery-window"
  | "covered";

export interface BudgetAssessment {
  providerResetAtMs?: number;
  providerSafeWakeAtMs?: number;
  localBudgetDeadlineMs?: number;
  requiredBudgetDeadlineMs?: number;
  recoveryWindowMs: number;
  shortfallMs: number;
  coverage: BudgetCoverage;
  /** The local cap would also expire before the provider's own reset instant. */
  expiresBeforeProviderReset: boolean;
}

export function effectiveUnattendedCapMs(cfg: UnattendedPolicyConfig): number {
  const standard = Math.max(0, cfg.maxUnattendedMs);
  const extended = Math.max(0, cfg.unattendedExtendedMaxMs ?? 0);
  return Math.min(MAX_UNATTENDED_MS, extended > 0 ? Math.max(standard, extended) : standard);
}

export function requiredBudgetDeadlineMs(wakeAtMs: number, recoveryWindowMs: number): number {
  return wakeAtMs + Math.max(0, recoveryWindowMs);
}

/**
 * Initialize the cap at the first quota wait. It covers the provider-safe wake
 * and recovery window when the configured ceiling permits, but never exceeds
 * that ceiling and never exceeds the explicitly configured extension policy.
 */
export function initialUnattendedBudgetDeadline(
  startedAtMs: number,
  wakeAtMs: number,
  capMs: number,
  recoveryWindowMs: number,
): number | undefined {
  if (!Number.isFinite(capMs) || capMs <= 0) return undefined;
  const capDeadline = startedAtMs + Math.min(capMs, MAX_UNATTENDED_MS);
  const minimumDeadline = startedAtMs + Math.min(MIN_INITIAL_UNATTENDED_MS, capMs);
  const coverageDeadline = requiredBudgetDeadlineMs(wakeAtMs, recoveryWindowMs);
  return Math.min(capDeadline, Math.max(minimumDeadline, coverageDeadline));
}

export function assessUnattendedBudget(input: {
  nowMs: number;
  budgetExpiresAtMs?: number;
  resetAtMs?: number;
  wakeAtMs?: number;
  recoveryWindowMs: number;
}): BudgetAssessment {
  const recoveryWindowMs = Math.max(0, input.recoveryWindowMs);
  const providerSafeWakeAtMs = input.wakeAtMs;
  const localBudgetDeadlineMs = input.budgetExpiresAtMs;
  const base = {
    providerResetAtMs: input.resetAtMs,
    providerSafeWakeAtMs,
    localBudgetDeadlineMs,
    recoveryWindowMs,
  };

  if (providerSafeWakeAtMs === undefined) {
    return { ...base, shortfallMs: 0, coverage: "no-wake", expiresBeforeProviderReset: false };
  }

  const required = requiredBudgetDeadlineMs(providerSafeWakeAtMs, recoveryWindowMs);
  if (localBudgetDeadlineMs === undefined) {
    return {
      ...base,
      requiredBudgetDeadlineMs: required,
      shortfallMs: 0,
      coverage: "no-budget",
      expiresBeforeProviderReset: false,
    };
  }

  const shortfallMs = Math.max(0, required - localBudgetDeadlineMs);
  const coverage: BudgetCoverage = localBudgetDeadlineMs <= providerSafeWakeAtMs
    ? "expires-before-wake"
    : shortfallMs > 0
      ? "short-recovery-window"
      : "covered";
  return {
    ...base,
    requiredBudgetDeadlineMs: required,
    shortfallMs,
    coverage,
    expiresBeforeProviderReset: input.resetAtMs !== undefined && localBudgetDeadlineMs <= input.resetAtMs,
  };
}
