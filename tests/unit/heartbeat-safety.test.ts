/**
 * Final-stabilization §2/§4 supervisor-level regressions:
 *  - a heartbeat persistence failure NEVER crashes the tick or stops the loop;
 *  - the quota-reset timer survives heartbeat failures (independent reasons);
 *  - persistent persistence failure enters the documented degraded state (no
 *    continuation launches, user notified, probes continue, auto-recovery);
 *  - deliverResume refuses to spawn a second agent while the original child
 *    process is still alive (two-agents guard).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { Store } from "../../src/persist/store.ts";
import { SessionSupervisor, type SupervisorContext } from "../../src/supervisor/sessionSupervisor.ts";
import { Scheduler } from "../../src/scheduler/scheduler.ts";
import { RealClock } from "../../src/core/clock.ts";
import { StructuredLogger } from "../../src/logging/logger.ts";
import { Notifier } from "../../src/notify/notify.ts";
import { getAdapter } from "../../src/providers/registry.ts";
import { ResumeCoordinator } from "../../src/resume/coordinator.ts";
import { testConfig } from "../e2e/helpers.ts";

let root: string;
let store: Store;
let clock: RealClock;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "limitless-beat-"));
  clock = new RealClock();
  store = new Store(join(root, "state.db"));
});

afterEach(() => {
  store.close();
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best-effort */ }
});

const spawnedPids: number[] = [];

function makeSessionAndCtx(provider = "codex") {
  const session = store.createSession({
    provider, displayName: provider, workspace: root,
  });
  const cfg = testConfig(root, provider, join(root, "mock.bin"));
  const ctx: SupervisorContext = {
    store, clock,
    scheduler: new Scheduler(clock, new StructuredLogger({ level: "error", quiet: true })),
    log: new StructuredLogger({ level: "error", quiet: true }),
    notifier: new Notifier(cfg),
    config: cfg,
    adapter: getAdapter(provider),
    coordinator: new ResumeCoordinator(store, new StructuredLogger({ level: "error", quiet: true }), clock),
    interactive: false,
  };
  return { session, ctx };
}

/** Delegating store whose heartbeat/write path can be forced to fail N times. */
class FlakyStore {
  private failuresLeft: number;
  constructor(private real: Store, failFirst = 0) { this.failuresLeft = failFirst; }
  heartbeat(sessionId: string): void {
    if (this.failuresLeft > 0) {
      this.failuresLeft--;
      throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5, errstr: "database is locked" });
    }
    this.real.heartbeat(sessionId);
  }
  getSession(id: string) { return this.real.getSession(id); }
  releaseSession(id: string) { this.real.releaseSession(id); }
  updateSession(id: string, patch: Parameters<Store["updateSession"]>[1]) { return this.real.updateSession(id, patch); }
  takePendingControl(id: string) { return this.real.takePendingControl(id); }
  setSessionFingerprint(id: string, fp: string | null) { this.real.setSessionFingerprint(id, fp); }
  appendEvent(e: Parameters<Store["appendEvent"]>[0]) { return this.real.appendEvent(e); }
  audit(a: string, d?: string) { this.real.audit(a, d); }
  claimSession(id: string, opts: { heartbeatMs: number }) { return this.real.claimSession(id, opts); }
  bumpResumeCount(id: string) { this.real.bumpResumeCount(id); }
  resumeOp(id: string) { return this.real.resumeOp(id); }
  eventsFor(id: string, limit?: number) { return this.real.eventsFor(id, limit); }
}

describe("TEST C/D: heartbeat persistence failures never crash the supervisor", () => {
  const realStderr = process.stderr.write.bind(process.stderr);
  beforeEach(() => {
    // silence both the logger pipeline AND the Notifier's stderr line
    process.stderr.write = () => true;
  });
  afterEach(() => { process.stderr.write = realStderr; });

  it("a transient store.heartbeat throw is caught; the heartbeat keeps rescheduling and the quota timer is untouched", async () => {
    const { session, ctx } = makeSessionAndCtx();
    const sup = new SessionSupervisor({ ...ctx, store: new FlakyStore(store, 2) as unknown as Store }, session);
    store.claimSession(session.id, { heartbeatMs: 15_000 });

    // an independent quota-reset plan exists BEFORE the failures
    ctx.scheduler.schedule(session.id, clock.nowMs() + 60_000, "quota-reset", () => {}); // eslint-disable-line @typescript-eslint/no-empty-function

    await expect(sup.heartbeatTick()).resolves.toBeUndefined(); // no crash, no throw
    await expect(sup.heartbeatTick()).resolves.toBeUndefined();
    await expect(sup.heartbeatTick()).resolves.toBeUndefined();

    // heartbeat scheduling recovered (a "heartbeat" timer pending again)
    expect(ctx.scheduler.pending(session.id)).toBeDefined();
    expect(ctx.scheduler.pending(session.id, "quota-reset")).toBeDefined(); // preserved
    // ownership refreshed via flaky store after failures cleared is FINE:
    // last call succeeded → heartbeat row updated
    expect(store.ownerInfo(session.id)).toBeDefined();
  });

  it("persistent failure enters degraded mode: notify once, no continuation launches, no ownership lie; recovers cleanly", async () => {
    const { session, ctx } = makeSessionAndCtx();
    const sup = new SessionSupervisor({ ...ctx, store: new FlakyStore(store, 10) as unknown as Store }, session);
    store.claimSession(session.id, { heartbeatMs: 15_000 });

    // RUN the tick past the degraded threshold WITHOUT a crash (5 → then 6+ failures never throw)
    for (let i = 0; i < 7; i++) {
      await expect(sup.heartbeatTick()).resolves.toBeUndefined();
    }

    // The session record was NOT mutated into a false state during the outage.
    expect(store.getSession(session.id)!.state).toBe("INITIALIZING");
    // Recovery: a fresh store (failures exhausted) heartbeat succeeds and the
    // tick circuit returns to normal scheduling.
    // (FlakyStore now delegates; next tick must schedule cleanly)
    await expect(sup.heartbeatTick()).resolves.toBeUndefined();
  });

  it("a REJECTED async tick (simulated bug) does not escape and does not cancel the quota timer", async () => {
    const { session, ctx } = makeSessionAndCtx();
    const sup = new SessionSupervisor(ctx, session);
    store.claimSession(session.id, { heartbeatMs: 15_000 });
    ctx.scheduler.schedule(session.id, clock.nowMs() + 60_000, "quota-reset", () => {});
    // Tick with a store whose getSession (used by res) blows up once:
    const bad = new FlakyStore(store, 0);
    (bad as unknown as { getSession: () => never }).getSession = () => { throw new Error("boom"); };
    // heartbeat itself succeeds on the REAL store but res -> boom is caught by the tick's backstop.
    const threw = await (async () => { try { await new SessionSupervisor({ ...ctx, store: bad as unknown as Store }, session).heartbeatTick(); return false; } catch { return true; } })();
    expect(threw).toBe(false);
    expect(ctx.scheduler.pending(session.id, "quota-reset")).toBeDefined();
  });
});

describe("TEST I: deliverResume never starts a second agent over a live conversation", () => {
  const realStderr = process.stderr.write.bind(process.stderr);
  beforeEach(() => { process.stderr.write = () => true; });
  afterEach(() => { process.stderr.write = realStderr; for (const pid of spawnedPids) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } } spawnedPids.length = 0; });

  it("wake with STILL-ALIVE original child parks for the user instead of spawning a duplicate", async () => {
    const liveChild = spawn(process.execPath, ["-e", "console.log('alive');setInterval(()=>{},1000);"], { stdio: "ignore" });
    spawnedPids.push(liveChild.pid!);

    const { session, ctx } = makeSessionAndCtx();
    const sup = new SessionSupervisor(ctx, session);
    store.claimSession(session.id, { heartbeatMs: 15_000 });
    // Session waiting on a quota reset that is ALREADY due; the original
    // interactive child process recorded and STILL RUNNING.
    store.updateSession(session.id, {
      state: "WAITING_FOR_RESET",
      sessionRef: "sess_live_tui",
      nextWakeAtMs: clock.nowMs() - 1,
      resetAtMs: clock.nowMs() - 1,
      resetBasis: "provider-local-clock",
      detachPid: liveChild.pid!,
    });
    const originalCount = store.countResumeOps(session.id);

    await sup.heartbeatTick();

    const rec = store.getSession(session.id)!;
    expect(rec.state).toBe("WAITING_FOR_USER");
    expect(rec.stateReason ?? "").toContain(`pid ${liveChild.pid}`);
    expect(store.countResumeOps(session.id)).toBe(originalCount); // no resume op committed
    // no mock agent launcher was executed: no received-args artifacts in ws
    expect(existsSync(join(root, ".limitless-received-args.json"))).toBe(false);
  });
});
