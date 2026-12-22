/**
 * Mock end-to-end suite (spec §16 + §21 acceptance).
 * Providers are in-repo mock agents; time is accelerated via FakeClock.
 * All waits are virtual: multi-hour quota waits pass in milliseconds.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../src/persist/store.ts";
import { SessionManager } from "../../src/supervisor/manager.ts";
import { FakeClock } from "../../src/core/clock.ts";
import { StructuredLogger } from "../../src/logging/logger.ts";
import { SessionSupervisor } from "../../src/supervisor/sessionSupervisor.ts";
import { getAdapter } from "../../src/providers/registry.ts";
import type { SessionRecord, SessionState } from "../../src/core/types.ts";
import type { ProviderId } from "../../src/detect/rules.ts";
import { writeMockLauncher, testConfig, waitFor, rmRfRetry, killFixtureProcs } from "./helpers.ts";

let root: string;
let store: Store;
let clock: FakeClock;
let mgr: SessionManager;
const log = new StructuredLogger({ level: "error", quiet: true, timestamps: false });

/** Launch a supervised session against a scenario-pinned mock binary. */
async function startScenario(ws: string, provider: ProviderId, scenario: string, opts: { interactive?: boolean } = {}): Promise<SessionRecord> {
  const bin = writeMockLauncher(ws, provider, scenario);
  const config = testConfig(root, provider, bin);
  const localMgr = new SessionManager(config, store, clock, log);
  const adapter = getAdapter(provider);
  const session = store.createSession({
    provider,
    providerVersion: "mock 1.0.0",
    displayName: adapter.displayName,
    workspace: ws,
    taskRef: `mock:${scenario}`,
  });
  const sup = new SessionSupervisor(localMgr.ctxFor(provider, opts.interactive ?? false), session);
  await sup.start();
  return session;
}

async function waitForState(id: string, target: SessionState | SessionState[], timeoutMs = 30000): Promise<SessionRecord> {
  const targets = Array.isArray(target) ? target : [target];
  await waitFor(() => targets.includes(store.getSession(id)!.state as SessionState), timeoutMs);
  return store.getSession(id)!;
}

describe("mock e2e recovery matrix", () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "limitless-e2e-"));
    clock = new FakeClock();
    clock.setEpoch(Date.now()); // align virtual waits with real-world file mtimes
    store = new Store(join(root, "state.db"));
    mgr = new SessionManager(testConfig(root, "codex", "unused"), store, clock, log);
  });
  afterEach(async () => {
    mgr.dispose();
    store.close();
    try { killFixtureProcs(root); } catch { /* best-effort */ }
    await rmRfRetry(root);
  });

  it("Test 1 — normal completion: COMPLETED, no continuation sent", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const s = await startScenario(ws, "codex", "completion");
    const rec = await waitForState(s.id, "COMPLETED");
    expect(rec.stateReason).toMatch(/cleanly|completed|exited/i);
    expect(store.countResumeOps(s.id)).toBe(0);
    expect(store.lastUnconfirmedResumeOp(s.id)).toBeUndefined();
  });

  it("Test 2 — explicit reset timestamp: waits, resumes exact session once, completes", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const s = await startScenario(ws, "codex", "quota-with-reset");
    const waiting = await waitForState(s.id, "WAITING_FOR_RESET");
    expect(waiting.resetAtMs).toBeDefined();
    expect(waiting.nextWakeAtMs).toBeGreaterThan(waiting.resetAtMs!); // safety margin
    expect(store.countResumeOps(s.id)).toBe(0);                      // no quota burned while waiting

    await clock.advance(waiting.nextWakeAtMs! - clock.nowMs() + 5);
    const rec = await waitForState(s.id, "COMPLETED");
    expect(store.countResumeOps(s.id)).toBe(1);           // exactly one continuation
    expect(rec.retryCount).toBeGreaterThanOrEqual(1);
    expect(rec.usageWindow).toBeGreaterThanOrEqual(1);
  });

  it("Test 2b — OpenCode: exact sessionID from JSONL, exact --session resume, confirmed completion", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const s = await startScenario(ws, "opencode", "quota-persistent");
    const waiting = await waitForState(s.id, "WAITING_FOR_RESET");
    expect(waiting.sessionRef).toMatch(/^sess_/);       // captured from the provider envelope
    expect(store.countResumeOps(s.id)).toBe(0);

    await clock.advance(waiting.nextWakeAtMs! - clock.nowMs() + 5);
    const done = await waitForState(s.id, "COMPLETED");
    expect(store.countResumeOps(s.id)).toBe(1);
    expect(done.resumeCount).toBe(1);

    const received = JSON.parse(readFileSync(join(ws, ".limitless-received-args.json"), "utf8")) as { argv: string[]; resumes: boolean };
    expect(received.resumes).toBe(true);
    expect(received.argv).toContain("--session");
    expect(received.argv[received.argv.indexOf("--session") + 1]).toBe(waiting.sessionRef);
    expect(received.argv.join(" ")).not.toMatch(/--continue|latest/);
  });

  it("Test 3 — unknown reset time: conservative policy, no invented provider time", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const s = await startScenario(ws, "codex", "quota-no-reset");
    const rec = await waitForState(s.id, "WAITING_FOR_RESET");
    expect(rec.resetBasis).toBe("conservative-policy");
    expect(rec.resetAtMs).toBeUndefined();          // never fabricated
    expect(rec.nextWakeAtMs).toBeGreaterThan(clock.nowMs());
  });

  it("Test 3b — concrete quota without a timestamp schedules a bounded ESTIMATED check", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const s = await startScenario(ws, "codex", "quota-strong-no-reset");
    const planned = await waitForState(s.id, "WAITING_FOR_RESET");
    expect(planned.sessionRef).toBeDefined();             // exact conversation id preserved
    expect(planned.resetBasis).toBe("conservative-policy");
    expect(planned.resetAtMs).toBeUndefined();             // never invent a provider timestamp
    expect(planned.nextWakeAtMs).toBeGreaterThan(clock.nowMs());
    // The test config deliberately shortens the initial delay; the production
    // default is 30 minutes. Assert a positive bounded delay, not a fake date.
    expect(planned.nextWakeAtMs! - clock.nowMs()).toBeGreaterThan(0);
    expect(store.countResumeOps(s.id)).toBe(0);            // no quota spent while waiting

    await clock.advance(planned.nextWakeAtMs! - clock.nowMs() + 5);
    const done = await waitForState(s.id, "COMPLETED");
    expect(done.sessionRef).toBe(planned.sessionRef);      // same conversation, one continuation
    expect(store.countResumeOps(s.id)).toBe(1);
  });

  it("Test 4 — persistent quota after resume: wake pushed out, no rapid loops", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const s = await startScenario(ws, "codex", "quota-persistent");
    const first = await waitForState(s.id, "WAITING_FOR_RESET");
    const firstWake = first.nextWakeAtMs!;
    await clock.advance(firstWake - clock.nowMs() + 5);
    await waitFor(() => (store.getSession(s.id)!.usageWindow ?? 0) >= 1 && (store.getSession(s.id)!.nextWakeAtMs ?? 0) > firstWake, 15000);
    const rec = store.getSession(s.id)!;
    expect(rec.nextWakeAtMs!).toBeGreaterThan(firstWake);
    expect(store.countResumeOps(s.id)).toBeLessThanOrEqual(2);
  });

  it("Test 5 — child killed after quota report: state retained for scheduled resume", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const s = await startScenario(ws, "codex", "crash-after-limit");
    const rec = await waitForState(s.id, "WAITING_FOR_RESET");
    expect(rec.sessionRef).toBeDefined();  // session identity survived
    expect(rec.resetAtMs).toBeDefined();   // limit metadata retained
  });

  it("Test 6 — supervisor restart while waiting: recovers, exactly one continuation", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const s = await startScenario(ws, "codex", "quota-with-reset");
    const waiting = await waitForState(s.id, "WAITING_FOR_RESET");
    const wakeAt = waiting.nextWakeAtMs!;
    mgr.dispose();

    // Restart: brand-new supervisor over the same persisted row.
    const mgr2 = new SessionManager(testConfig(root, "codex", writeMockLauncher(ws, "codex", "quota-with-reset")), store, clock, log);
    const sup2 = new SessionSupervisor(mgr2.ctxFor("codex"), store.getSession(s.id)!);
    await sup2.start();
    await clock.advance(wakeAt - clock.nowMs() + 5);
    await waitForState(s.id, "COMPLETED");
    expect(store.countResumeOps(s.id)).toBe(1);
    mgr2.dispose();
  });

  it("Test 7 — three concurrent providers with different resets stay isolated", async () => {
    const wsA = mkdtempSync(join(root, "a-"));
    const wsB = mkdtempSync(join(root, "b-"));
    const wsC = mkdtempSync(join(root, "c-"));
    const a = startScenario(wsA, "codex", "quota-with-reset");
    const b = startScenario(wsB, "claude", "quota-with-reset");
    const c = startScenario(wsC, "gemini", "quota-with-reset");
    const [sa, sb, sc] = await Promise.all([a, b, c]);
    await Promise.all([waitForState(sa.id, "WAITING_FOR_RESET"), waitForState(sb.id, "WAITING_FOR_RESET"), waitForState(sc.id, "WAITING_FOR_RESET")]);
    // Isolation: own workspace, own provider, own identity, independent op ledgers.
    expect(store.getSession(sa.id)!.provider).toBe("codex");
    expect(store.getSession(sb.id)!.provider).toBe("claude");
    expect(store.getSession(sc.id)!.provider).toBe("gemini");
    expect(new Set([sa.id, sb.id, sc.id]).size).toBe(3);
    expect(new Set([sa.workspace, sb.workspace, sc.workspace]).size).toBe(3);
    expect(store.countResumeOps(sa.id)).toBe(0);
    expect(store.countResumeOps(sb.id)).toBe(0);
    expect(store.countResumeOps(sc.id)).toBe(0);
    // codex mock provides a structured reset epoch; gemini text-only → conservative basis.
    expect(store.getSession(sa.id)!.resetBasis).toBe("absolute-unix-seconds");
    expect(store.getSession(sc.id)!.resetBasis).toBe("conservative-policy");
  });

  it("Test 8 — auth failure: user intervention required, nothing sent", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const s = await startScenario(ws, "codex", "auth-fail");
    const rec = await waitForState(s.id, "WAITING_FOR_USER");
    expect(rec.stateReason).toMatch(/not logged|auth|login/i);
    expect(store.countResumeOps(s.id)).toBe(0);
  });

  it("Test 9 — manual approval: never auto-approves", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const s = await startScenario(ws, "claude", "approval-pending");
    const rec = await waitForState(s.id, "WAITING_FOR_USER");
    expect(rec.state).toBe("WAITING_FOR_USER");
    expect(store.countResumeOps(s.id)).toBe(0);
  });

  it("Test 10 — completed task is never retried with 'continue'", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const s = await startScenario(ws, "gemini", "completion");
    await waitForState(s.id, "COMPLETED");
    expect(store.countResumeOps(s.id)).toBe(0);
  });

  it("Test 11 — lost acknowledgement: no blind resend; parked for user", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const s = await startScenario(ws, "codex", "lossy-continue");
    const waiting = await waitForState(s.id, "WAITING_FOR_RESET");
    await clock.advance(waiting.nextWakeAtMs! - clock.nowMs() + 5);
    const rec = await waitForState(s.id, "WAITING_FOR_USER");
    expect(rec.stateReason).toMatch(/unconfirmed/);
    expect(store.countResumeOps(s.id)).toBe(1);  // delivered once; not repeated
  });

  it("Test 13 — external workspace change while waiting: recovery paused", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const s = await startScenario(ws, "codex", "quota-with-reset");
    const waiting = await waitForState(s.id, "WAITING_FOR_RESET");
    // Small settle delay so the pre-wait fingerprint is captured, then mutate.
    await clock.advance(50);
    writeFileSync(join(ws, "external.txt"), "touched while waiting\n");
    await clock.advance(waiting.nextWakeAtMs! - clock.nowMs() + 5);
    const rec = await waitForState(s.id, "WAITING_FOR_USER");
    expect(rec.stateReason).toMatch(/workspace/i);
    expect(store.countResumeOps(s.id)).toBe(0);
  });

  it("Test 15 — multi-hour wait simulated instantly via injectable clock", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    process.env.LIMITLESS_MOCK_RESET_SECONDS = String(3 * 3600);
    try {
      const s = await startScenario(ws, "codex", "quota-with-reset");
      const rec = await waitForState(s.id, "WAITING_FOR_RESET");
      expect(rec.nextWakeAtMs! - clock.nowMs()).toBeGreaterThan(2 * 60 * 60_000);
      await clock.advance(4 * 60 * 60_000); // 4h in microseconds of wall time
      await waitForState(s.id, "COMPLETED");
    } finally {
      delete process.env.LIMITLESS_MOCK_RESET_SECONDS;
    }
  });

  it("Test 16 — CLI version drift: clear failure, no invented commands", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const s = await startScenario(ws, "codex", "version-drift");
    const rec = await waitForState(s.id, ["WAITING_FOR_USER", "FAILED"]);
    expect(store.countResumeOps(s.id)).toBe(0);
  });

  it("Test 20 — completion vs interruption distinguished across providers", async () => {
    const done = await startScenario(mkdtempSync(join(root, "d-")), "claude", "completion");
    const halted = await startScenario(mkdtempSync(join(root, "h-")), "claude", "quota-with-reset");
    await waitForState(done.id, "COMPLETED");
    await waitForState(halted.id, "WAITING_FOR_RESET");
    await clock.advance(store.getSession(halted.id)!.nextWakeAtMs! - clock.nowMs() + 5);
    await waitForState(halted.id, "COMPLETED");
    expect(store.getSession(done.id)!.resumeOpId).toBeUndefined();
    expect(store.getSession(halted.id)!.retryCount).toBeGreaterThanOrEqual(1);
  });
});
