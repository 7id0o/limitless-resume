/**
 * Quota-timing release requirements (spec Part 2):
 *  - postResetExtraDelayMs (default 60s) is added EXACTLY ONCE per interruption
 *    to (provider reset time + existing safety margin);
 *  - the effective eligibility deadline is PERSISTED in SQLite;
 *  - no stale timer can fire a continuation before the deadline (the wake gate);
 *  - an explicit manual wake bypasses the deadline (never for automatic wakes);
 *  - when the provider STILL reports exhaustion after a wake, no immediate
 *    retry happens: ONE updated wait with the same single-delay math
 *    (quota-persistent scenario, real mock-agent child).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigSchema } from "../../src/config/config.ts";
import { Store } from "../../src/persist/store.ts";
import { SessionManager } from "../../src/supervisor/manager.ts";
import { SessionSupervisor } from "../../src/supervisor/sessionSupervisor.ts";
import { FakeClock } from "../../src/core/clock.ts";
import { StructuredLogger } from "../../src/logging/logger.ts";
import { getAdapter } from "../../src/providers/registry.ts";
import { writeMockLauncher, testConfig, waitFor, rmRfRetry, killFixtureProcs } from "../e2e/helpers.ts";
import type { SessionRecord } from "../../src/core/types.ts";
import type { ProviderId } from "../../src/detect/rules.ts";

const MARGIN = 100; // testConfig.resumeSafetyMarginMs
const EXTRA = 60_000; // required default post-reset delay

let root: string;
let store: Store;
let clock: FakeClock;
const log = new StructuredLogger({ level: "error", quiet: true, timestamps: false });
const sups: SessionSupervisor[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "limitless-quota-timing-"));
  clock = new FakeClock();
  clock.setEpoch(Date.now());
  store = new Store(join(root, "state.db"));
  // The mock reads the reset distance from the real env (inherited by children).
  process.env.LIMITLESS_MOCK_RESET_SECONDS = "2";
});

afterEach(async () => {
  delete process.env.LIMITLESS_MOCK_RESET_SECONDS;
  for (const s of sups) { try { await s.stop(); } catch { /* noop */ } }
  sups.length = 0;
  store.close();
  try { killFixtureProcs(root); } catch { /* best-effort */ }
  await rmRfRetry(root);
});

interface RunSup { session: SessionRecord; sup: SessionSupervisor; mgr: SessionManager; ws: string }
async function startSup(provider: ProviderId, scenario: string, overrides?: { marginMs?: number; extraMs?: number; maxUnattendedMs?: number; extendedMaxMs?: number; recoveryWindowMs?: number }): Promise<RunSup> {
  const ws = mkdtempSync(join(root, "ws-"));
  const bin = writeMockLauncher(ws, provider, scenario);
  const cfg = testConfig(root, provider, bin); // autoResume: true, margin 100, extra: default 60s
  if (overrides?.marginMs !== undefined) cfg.resumeSafetyMarginMs = overrides.marginMs;
  if (overrides?.extraMs !== undefined) cfg.postResetExtraDelayMs = overrides.extraMs;
  if (overrides?.maxUnattendedMs !== undefined) cfg.maxUnattendedMs = overrides.maxUnattendedMs;
  if (overrides?.extendedMaxMs !== undefined) cfg.unattendedExtendedMaxMs = overrides.extendedMaxMs;
  if (overrides?.recoveryWindowMs !== undefined) cfg.unattendedRecoveryWindowMs = overrides.recoveryWindowMs;
  const mgr = new SessionManager(cfg, store, clock, log);
  const session = store.createSession({
    provider, providerVersion: "mock 1.0.0", displayName: getAdapter(provider).displayName,
    workspace: ws, taskPrompt: "timing task",
  });
  const sup = new SessionSupervisor(mgr.ctxFor(provider, false), session);
  sup.taskPrompt = "timing task";
  sups.push(sup);
  await sup.start();
  return { session: store.getSession(session.id)!, sup, mgr, ws };
}

async function waitForState(id: string, target: string, timeoutMs = 20_000): Promise<SessionRecord> {
  await waitFor(() => store.getSession(id)!.state === target, timeoutMs);
  return store.getSession(id)!;
}

describe("quota timing — postResetExtraDelayMs", () => {
  it("config defaults to one minute after the reset with no extra margin", () => {
    const cfg = ConfigSchema.parse({});
    expect(cfg.postResetExtraDelayMs).toBe(EXTRA);
    expect(cfg.resumeSafetyMarginMs).toBe(0);
  });

  it("deadline = providerReset + safetyMargin + extra, applied EXACTLY ONCE, and persisted in SQLite", async () => {
    const { session } = await startSup("codex", "quota-with-reset");
    const rec = await waitForState(session.id, "WAITING_FOR_RESET");
    expect(rec.resetAtMs).toBeDefined();
    const expected = rec.resetAtMs! + MARGIN + EXTRA;
    expect(rec.nextWakeAtMs).toBe(expected); // exact, no double-application

    // The SAME value must be readable from a *fresh* SQLite connection —
    // the deadline is durable, not just in-memory supervisor state.
    const store2 = new Store(join(root, "state.db"));
    try {
      const persisted = store2.getSession(session.id)!;
      expect(persisted.nextWakeAtMs).toBe(expected);
      expect(persisted.resetAtMs).toBe(rec.resetAtMs);
    } finally { store2.close(); }
  });

  it("production defaults arm the wake at reset + 60_000 and deliver exactly once", async () => {
    const { session, sup } = await startSup("codex", "quota-with-reset", { marginMs: 0, extraMs: 60_000 });
    const rec = await waitForState(session.id, "WAITING_FOR_RESET");
    const expected = rec.resetAtMs! + 60_000;
    expect(rec.nextWakeAtMs).toBe(expected);
    expect(expected - clock.nowMs()).toBeGreaterThan(59_000);

    await (sup as unknown as { runWakeCheck(reason: string): Promise<void> }).runWakeCheck("quota-reset");
    expect(store.getSession(session.id)!.state).toBe("WAITING_FOR_RESET");
    expect(store.countResumeOps(session.id)).toBe(0);
    expect(store.getSession(session.id)!.nextWakeAtMs).toBe(expected);

    await clock.advance(expected - clock.nowMs() + 10_000);
    await waitFor(() => store.getSession(session.id)!.state === "COMPLETED", 30_000);
    expect(store.getSession(session.id)!.resumeCount).toBe(1);
    expect(store.countResumeOps(session.id)).toBe(1);
  });

  it("a LATER authoritative reset time updates the waiting plan EXACTLY ONCE (no doubled 60s delay, no new delivery)", async () => {
    const { session, sup } = await startSup("codex", "quota-with-reset");
    const rec1 = await waitForState(session.id, "WAITING_FOR_RESET");
    const r1 = rec1.resetAtMs!;
    const opsBefore = store.countResumeOps(session.id);

    // A second repainting of the SAME interruption reports a materially later
    // reset (>60s apart so the authoritative-upgrade branch applies). Format:
    // the codex turn.failed JSONL the real CLI emits.
    const resetsAtSec = Math.floor((r1 + 90_000) / 1000);
    const line = JSON.stringify({
      type: "turn.failed",
      error: {
        message: "You've hit your usage limit. Usage will reset at 9:56PM.",
        usage_limit_reached: true,
        resets_at: resetsAtSec,
      },
    });
    (sup as unknown as { handleLine(line: string): void }).handleLine(line);

    const rec2 = store.getSession(session.id)!;
    const evReset = resetsAtSec * 1000; // structured extraction granularity
    expect(rec2.resetAtMs).toBe(evReset);
    expect(rec2.nextWakeAtMs).toBe(evReset + MARGIN + EXTRA); // margin+extra applied EXACTLY ONCE
    expect(rec2.state).toBe("WAITING_FOR_RESET");
    expect(store.countResumeOps(session.id)).toBe(opsBefore); // no new delivery spawned
    // Still wating until the new deadline — never retried before it.
    expect(rec2.nextWakeAtMs!).toBeGreaterThan(clock.nowMs());
  });

  it("a provider that STILL reports exhaustion after the real wake does NOT retry immediately: it re-waits", async () => {
    const { session, sup } = await startSup("codex", "quota-persistent");
    const rec1 = await waitForState(session.id, "WAITING_FOR_RESET");
    const wait1 = rec1.nextWakeAtMs!;
    const opsAfterFirstWait = store.countResumeOps(session.id);
    expect(opsAfterFirstWait).toBe(0); // commit happens at delivery, not at scheduling

    // When the timer fires, the resumed child reports the limit AGAIN.
    await clock.advance(wait1 - clock.nowMs() + 10_000);
    await waitFor(() => store.getSession(session.id)!.state === "WAITING_FOR_RESET", 15_000);
    // ONE resume op consumed by that wake; the re-exhaustion must NOT spawn a
    // second immediate delivery. The supervisor keeps waiting, keeps working.
    expect(store.countResumeOps(session.id)).toBe(1);
    expect(store.getSession(session.id)!.retryCount).toBe(1);
    expect(sup.session.state).not.toBe("FAILED");
  });

  it("no stale timer bypasses the effective eligibility deadline; after it passes, the wake delivers", async () => {
    const { session, sup } = await startSup("codex", "quota-with-reset");
    const rec = await waitForState(session.id, "WAITING_FOR_RESET");
    const deadline = rec.nextWakeAtMs!;
    expect(clock.nowMs()).toBeLessThan(deadline);

    // Simulate a stale timer firing EARLY (e.g. scheduled before an update):
    await (sup as unknown as { runWakeCheck(reason: string): Promise<void> }).runWakeCheck("quota-reset");
    // Deadline gate: still waiting, nothing delivered, plan intact.
    expect(store.getSession(session.id)!.state).toBe("WAITING_FOR_RESET");
    expect(store.countResumeOps(session.id)).toBe(0);
    expect(store.getSession(session.id)!.nextWakeAtMs).toBe(deadline);

    // After the deadline passes, the SAME wake path delivers the continuation.
    await clock.advance(deadline - clock.nowMs() + 10_000);
    await waitFor(() => store.getSession(session.id)!.state === "COMPLETED", 30_000);
    const after = store.getSession(session.id)!;
    // mock quota-with-reset resumes straight to completion.
    expect(after.state).toBe("COMPLETED");
    expect(after.resumeCount).toBe(1);
  });

  it("a multi-day provider reset is covered by a reset-aware local cap instead of the old 24h default", async () => {
    process.env.LIMITLESS_MOCK_RESET_SECONDS = String(50 * 3_600);
    const startedAt = clock.nowMs();
    const { session } = await startSup("codex", "quota-with-reset");
    const rec = await waitForState(session.id, "WAITING_FOR_RESET");
    expect(rec.resetAtMs! - startedAt).toBeGreaterThan(48 * 3_600_000);
    expect(rec.budgetExpiresAtMs).toBeDefined();
    expect(rec.budgetExpiresAtMs!).toBeGreaterThanOrEqual(rec.nextWakeAtMs! + 6 * 3_600_000);
    expect(rec.budgetExpiresAtMs!).toBeLessThanOrEqual(startedAt + 72 * 3_600_000);
    expect(store.tailAudit(20).some(a => a.action === "budget-initialized" && (a.detail ?? "").includes(session.id))).toBe(true);
  });

  it("a configured 24h cap is not silently extended and explicitly reports a multi-day shortfall", async () => {
    process.env.LIMITLESS_MOCK_RESET_SECONDS = String(50 * 3_600);
    const startedAt = clock.nowMs();
    const { session } = await startSup("codex", "quota-with-reset", { maxUnattendedMs: 24 * 3_600_000, recoveryWindowMs: 6 * 3_600_000 });
    const rec = await waitForState(session.id, "WAITING_FOR_RESET");
    expect(rec.budgetExpiresAtMs).toBe(startedAt + 24 * 3_600_000);
    expect(rec.budgetExpiresAtMs!).toBeLessThan(rec.nextWakeAtMs!);
    expect(store.tailAudit(20).some(a => a.action === "budget-coverage-warning" && (a.detail ?? "").includes("coverage=expires-before-wake"))).toBe(true);
    expect(store.eventsFor(session.id).some(e => /LOCAL supervision budget .* expires before/i.test(e.summary))).toBe(true);
  });

  it("never rewrites a pre-existing or historical local budget; it only reports the shortfall", async () => {
    process.env.LIMITLESS_MOCK_RESET_SECONDS = String(50 * 3_600);
    const ws = mkdtempSync(join(root, "ws-existing-budget-"));
    const bin = writeMockLauncher(ws, "codex", "quota-with-reset");
    const cfg = testConfig(root, "codex", bin);
    const startedAt = clock.nowMs();
    const existingBudget = startedAt + 30 * 3_600_000;
    const session = store.createSession({ provider: "codex", displayName: "codex", workspace: ws, taskPrompt: "existing cap" });
    store.updateSession(session.id, { budgetExpiresAtMs: existingBudget, unattendedStartedAtMs: startedAt });
    const mgr = new SessionManager(cfg, store, clock, log);
    const sup = new SessionSupervisor(mgr.ctxFor("codex", false), session);
    sup.taskPrompt = "existing cap";
    sups.push(sup);
    await sup.start();
    const rec = await waitForState(session.id, "WAITING_FOR_RESET");
    expect(rec.budgetExpiresAtMs).toBe(existingBudget);
    expect(store.tailAudit(20).some(a => a.action === "budget-coverage-warning" && (a.detail ?? "").includes(session.id))).toBe(true);
    expect(store.tailAudit(20).some(a => a.action === "budget-initialized" && (a.detail ?? "").includes(session.id))).toBe(false);
  });

  it("an explicit extended cap covers the same multi-day window without loops or auto-approval", async () => {
    process.env.LIMITLESS_MOCK_RESET_SECONDS = String(50 * 3_600);
    const startedAt = clock.nowMs();
    const { session } = await startSup("codex", "quota-with-reset", { maxUnattendedMs: 24 * 3_600_000, extendedMaxMs: 96 * 3_600_000, recoveryWindowMs: 6 * 3_600_000 });
    const rec = await waitForState(session.id, "WAITING_FOR_RESET");
    expect(rec.budgetExpiresAtMs).toBeGreaterThanOrEqual(rec.nextWakeAtMs! + 6 * 3_600_000);
    expect(rec.budgetExpiresAtMs!).toBeLessThanOrEqual(startedAt + 96 * 3_600_000);
    expect(rec.retryCount).toBe(0);
    expect(rec.usageWindow).toBe(1);
  });

  it("manual resume refuses an expired local cap before starting any agent", async () => {
    const session = store.createSession({ provider: "codex", displayName: "codex", workspace: root });
    store.updateSession(session.id, { budgetExpiresAtMs: clock.nowMs() - 1 });
    const mgr = new SessionManager(testConfig(root, "codex", "mock"), store, clock, log);
    await expect(mgr.resumeManual(session.id)).rejects.toThrow(/local supervision budget expired/i);
    expect(store.getSession(session.id)!.state).toBe("INITIALIZING");
    expect(store.countResumeOps(session.id)).toBe(0);
  });

  it("an explicit MANUAL wake bypasses the deadline gate (never blocked, exactly one authorized attempt)", async () => {
    const { session, sup } = await startSup("codex", "quota-with-reset");
    let rec = await waitForState(session.id, "WAITING_FOR_RESET");
    const futureDeadline = rec.nextWakeAtMs!; // still far away

    // The user explicitly asks to resume NOW: the one-shot manualWake intent,
    // exactly as `resumeManual` writes it (deadline = now; the flag is
    // consumed by the wake, so exactly ONE authorized attempt follows).
    store.updateSession(session.id, { manualWake: true, nextWakeAtMs: clock.nowMs() });
    await (sup as unknown as { runWakeCheck(reason: string): Promise<void> }).runWakeCheck("manual resume requested");

    await waitFor(() => store.getSession(session.id)!.state === "COMPLETED", 30_000);
    expect(store.getSession(session.id)!.state).toBe("COMPLETED");
    expect(store.countResumeOps(session.id)).toBe(1);
    // The one-shot intent is consumed after exactly one authorized attempt.
    rec = store.getSession(session.id)!;
    expect(rec.manualWake).toBe(false);
    void futureDeadline;
  });
});
