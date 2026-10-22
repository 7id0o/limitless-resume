/**
 * Final release-blocker regressions:
 *  B1 — a LIVE owner is never taken over, even with an artificially stale
 *       heartbeat (store verdicts + findOrphanable + manager resumeManual).
 *  B2 — heartbeatTick() re-arms the heartbeat after EVERY wake outcome
 *       (delivered resume, manual intervention, retry failure, budget pause)
 *       and concurrent quota-reset/watchdog wakes never overlap; a terminal
 *       outcome retires monitoring instead of resurrecting it.
 *  B3 — interactive attach captures the provider conversation id from the
 *       TUI's own structured output (never invented) and the two-agents guard
 *       keeps parking — no duplicate agent is spawned while the original TUI
 *       process is alive.
 *
 * Real child processes stand in for live owners/agents; no provider quota.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { Store } from "../../src/persist/store.ts";
import { SessionManager } from "../../src/supervisor/manager.ts";
import { SessionSupervisor, type SupervisorContext } from "../../src/supervisor/sessionSupervisor.ts";
import { FakeClock, RealClock } from "../../src/core/clock.ts";
import { Scheduler } from "../../src/scheduler/scheduler.ts";
import { StructuredLogger } from "../../src/logging/logger.ts";
import { Notifier } from "../../src/notify/notify.ts";
import { getAdapter } from "../../src/providers/registry.ts";
import { ResumeCoordinator } from "../../src/resume/coordinator.ts";
import { killTreePid } from "../../src/supervisor/treeKill.ts";
import { testConfig, waitFor } from "../e2e/helpers.ts";
import type { SessionRecord } from "../../src/core/types.ts";
import type { AppConfig } from "../../src/config/config.ts";
import type { ProviderId } from "../../src/detect/rules.ts";

let root: string;
let store: Store;
const spawnedPids: number[] = [];
const log = new StructuredLogger({ level: "error", quiet: true, timestamps: false });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "limitless-blockers-"));
  store = new Store(join(root, "state.db"));
});

afterEach(async () => {
  store.close();
  for (const pid of spawnedPids) { await killTreePid(pid, 3_000); }
  spawnedPids.length = 0;
  try { rmSync(root, { recursive: true, force: true }); } catch { /* busy handles */ }
});

/** A REAL live placeholder process (stands in for a live supervisor/agent). */
function spawnLiveProcess(): number {
  const child = spawn(process.execPath, ["-e", "console.error('alive');setInterval(()=>{},1000);"], { stdio: "ignore" });
  spawnedPids.push(child.pid!);
  return child.pid!;
}

const STALE_MS = 60_000; // past the 3× freshness band used everywhere here

function makeSession(state: Parameters<Store["createSession"]>[0]["state"], extra: Partial<Parameters<Store["createSession"]>[0]> = {}): SessionRecord {
  return store.createSession({ provider: "codex", displayName: "codex", workspace: root, state, ...extra });
}

function buildCtx(provider: ProviderId, opts: { clock?: RealClock | FakeClock } = {}): { ctx: SupervisorContext; cfg: AppConfig; clock: RealClock | FakeClock } {
  const clock = opts.clock ?? new RealClock();
  const cfg = testConfig(root, provider, join(root, "mock.bin"));
  const ctx: SupervisorContext = {
    store,
    clock,
    scheduler: new Scheduler(clock, log),
    log,
    notifier: new Notifier(cfg),
    config: cfg,
    adapter: getAdapter(provider),
    coordinator: new ResumeCoordinator(store, log, clock),
    interactive: false,
  };
  return { ctx, cfg, clock };
}

/* ====================== B1: unsafe ownership takeover ====================== */

describe("B1 — a live owner with an artificially stale heartbeat is never taken over", () => {
  it("claimSession refuses a live (stale-heartbeat) owner and leaves the row untouched", () => {
    const ownerPid = spawnLiveProcess();
    const s = makeSession("RUNNING");
    store.seedOwnershipForTest(s.id, ownerPid, store.host, Date.now(), Date.now() - STALE_MS);
    const before = store.ownerInfo(s.id)!;

    expect(store.claimSession(s.id, { heartbeatMs: 15_000 })).toBe(false);
    expect(store.lastClaimResult?.verdict).toBe("owner-alive-stale");
    const after = store.ownerInfo(s.id)!;
    expect(after.pid).toBe(before.pid); // the first owner was never dispossessed
    expect(after.heartbeatAtMs).toBe(before.heartbeatAtMs);
  });

  it("findOrphanable excludes a live owner with a stale heartbeat (discovery parity)", () => {
    const ownerPid = spawnLiveProcess();
    const s = makeSession("WAITING_FOR_RESET");
    store.seedOwnershipForTest(s.id, ownerPid, store.host, Date.now(), Date.now() - STALE_MS);
    expect(store.findOrphanable().map(x => x.id)).not.toContain(s.id);
  });

  it("the dead-owner and self-claim paths still work (true recovery cases)", () => {
    const s = makeSession("RUNNING");
    store.seedOwnershipForTest(s.id, 999_999_101, store.host, Date.now() - 10_000, Date.now() - STALE_MS);
    expect(store.claimSession(s.id, { heartbeatMs: 15_000 })).toBe(true); // dead owner
    expect(store.lastClaimResult?.verdict).toBe("owner-dead");

    const s2 = makeSession("RUNNING");
    store.seedOwnershipForTest(s2.id, process.pid, store.host, store.processStartMs);
    expect(store.claimSession(s2.id, { heartbeatMs: 15_000 })).toBe(true); // our own claim refreshes
    expect(store.lastClaimResult?.verdict).toBe("self");
  });

  it("manager-level: manager.resumeManual refuses a live owner; session state untouched", async () => {
    const ownerPid = spawnLiveProcess();
    const ws = mkdtempSync(join(root, "mgr-ws-"));
    const s = makeSession("WAITING_FOR_RESET", { taskPrompt: "user task", workspace: ws });
    store.seedOwnershipForTest(s.id, ownerPid, store.host, Date.now(), Date.now() - STALE_MS);
    const before = store.getSession(s.id)!;

    const cfg = testConfig(root, "codex", join(ws, "mock.bin"));
    const mgr = new SessionManager(cfg, store, new RealClock(), log);
    await expect(mgr.resumeManual(s.id)).rejects.toMatchObject({ message: /already owned/ });

    const after = store.getSession(s.id)!;
    expect(after.state).toBe(before.state);
    expect(after.stateReason).toBe(before.stateReason);
    expect(store.ownerInfo(s.id)!.pid).toBe(ownerPid); // the live owner keeps the session
    expect(store.countResumeOps(s.id)).toBe(0);
  });
});

/* ====================== B2: heartbeat survives every wake outcome ====================== */

describe("B2 — heartbeatTick re-arms the heartbeat after every wake outcome", () => {
  const realStderr = process.stderr.write.bind(process.stderr);
  beforeEach(() => { process.stderr.write = () => true; });
  afterEach(() => { process.stderr.write = realStderr; });

  it("successful resumption: wake fires, resume is delivered and the heartbeat timer EXISTS", async () => {
    const ws = mkdtempSync(join(root, "wake-ok-"));
    const { writeMockLauncher } = await import("../e2e/helpers.ts");
    const bin = writeMockLauncher(ws, "codex", "sleep-long");

    const { ctx } = buildCtx("codex");
    cfgOverrideBin(ctx, bin);
    const session = makeSession("WAITING_FOR_RESET", {
      taskPrompt: "wake ok", sessionRef: "sess_lively", workspace: ws,
    });
    store.updateSession(session.id, {
      nextWakeAtMs: (ctx.clock as RealClock).nowMs() - 1,
      resetAtMs: (ctx.clock as RealClock).nowMs() - 1,
      resetBasis: "provider-local-clock",
    });
    const sup = new SessionSupervisor(ctx, session);
    expect(ctx.scheduler.pending(session.id, "heartbeat")).toBeUndefined();

    // ONE overdue-quota watchdog tick (the reproduction entrypoint)
    await sup.heartbeatTick();

    const rec = store.getSession(session.id)!;
    expect(rec.state).toBe("RESUMING"); // delivery actually happened (real child)
    expect(store.countResumeOps(session.id)).toBe(1);
    // THE FIX: the heartbeat is re-armed after the wake outcome — previously
    // this branch returned without scheduling, leaving the session unmanaged.
    expect(ctx.scheduler.pending(session.id, "heartbeat")).toBeDefined();
    // The independently scheduled quota-reset timer is not the heartbeat.
    expect(ctx.scheduler.pending(session.id, "heartbeat")!.reason).toBe("heartbeat");
  });

  it("manual intervention: retry budget exhausted → WAITING_FOR_USER and heartbeat still armed; cancel control works afterwards", async () => {
    const { ctx } = buildCtx("codex");
    const session = makeSession("WAITING_FOR_RESET", { taskPrompt: "dies at wake" });
    store.updateSession(session.id, {
      nextWakeAtMs: ctx.clock.nowMs() - 1, // overdue
      retryCount: 3, // config.retry.maxRetriesPerInterruption
    });
    const sup = new SessionSupervisor(ctx, session);

    await sup.heartbeatTick();

    expect(store.getSession(session.id)!.state).toBe("WAITING_FOR_USER");
    expect(ctx.scheduler.pending(session.id, "heartbeat")).toBeDefined(); // monitoring retained

    // After the wake outcome the cross-process control plane WORKS again:
    const req = store.requestControl(session.id, "cancel");
    expect(store.controlRequest(req.id)?.status).toBe("pending");
    await sup.heartbeatTick(); // owner-side tick applies the request
    expect(store.controlRequest(req.id)?.status).toBe("done");
    expect(store.getSession(session.id)!.state).toBe("CANCELLED");
    expect(ctx.scheduler.pending(session.id, "heartbeat")).toBeUndefined(); // terminal → no monitoring
  });

  it("retry failure (budget pause) → PAUSED keeps a heartbeat for control; wake timers stay cancelled", async () => {
    const { ctx } = buildCtx("codex");
    const session = makeSession("WAITING_FOR_RESET");
    store.updateSession(session.id, {
      nextWakeAtMs: ctx.clock.nowMs() - 1, // overdue wake → the budget guard runs in wakeCheck
      budgetExpiresAtMs: ctx.clock.nowMs() - 1, // budget already spent
    });
    ctx.scheduler.schedule(session.id, ctx.clock.nowMs() + 60_000, "quota-reset", () => {});
    const sup = new SessionSupervisor(ctx, session);

    await sup.heartbeatTick();

    expect(store.getSession(session.id)!.state).toBe("PAUSED");
    expect(ctx.scheduler.pending(session.id, "quota-reset")).toBeUndefined(); // wake plan cancelled
    // The supervisor must stay reachable for pause/cancel/resume control of a
    // nonterminal session (the release-blocker: no silently dead monitoring).
    expect(ctx.scheduler.pending(session.id, "heartbeat")).toBeDefined();
  });

  it("concurrent quota-reset and heartbeat watchdog wakes: exactly ONE wakeCheck runs", async () => {
    const ownerPid = spawnLiveProcess(); // live original child → two-agents guard parks (no delivery)
    const { ctx } = buildCtx("codex");
    const session = makeSession("WAITING_FOR_RESET", { sessionRef: "sess_racing" });
    store.updateSession(session.id, {
      detachPid: ownerPid, // a REAL live original agent process
      nextWakeAtMs: ctx.clock.nowMs() - 1, // overdue wake
    });
    const sup = new SessionSupervisor(ctx, session);

    const calls: string[] = [];
    (ctx.notifier as unknown as { notify(t: string, m: string): void }).notify =
      (t: string) => { calls.push(t); };

    // Both wake entrypoints fire at the same instant (quota timer + watchdog).
    await Promise.all([
      (sup as unknown as { wakeCheck(r: string): Promise<void> }).wakeCheck("quota-reset"),
      (sup as unknown as { wakeCheck(r: string): Promise<void> }).wakeCheck("quota-reset-watchdog"),
    ]);

    expect(store.getSession(session.id)!.state).toBe("WAITING_FOR_USER"); // parked, not duplicated
    expect(calls.filter(t => t === "resume-refused")).toHaveLength(1); // ONE wake executed, not two
    expect(store.countResumeOps(session.id)).toBe(0); // no delivery committed
  });

  it("terminal sessions are never re-armed (monitoring retires with the session)", () => {
    const clock = new FakeClock();
    clock.setEpoch(Date.now());
    const { ctx } = buildCtx("codex", { clock });
    const session = makeSession("COMPLETED", { taskPrompt: "done is done" });
    store.seedOwnershipForTest(session.id, process.pid, store.host, store.processStartMs);
    const sup = new SessionSupervisor(ctx, session);

    void sup.heartbeatTick();

    expect(store.ownerInfo(session.id)).toBeUndefined(); // released
    expect(ctx.scheduler.pending(session.id, "heartbeat")).toBeUndefined();
  });
});

/** testConfig defaults the bin path; override it per test. */
function cfgOverrideBin(ctx: SupervisorContext, bin: string): void {
  (ctx.config.providers as unknown as Record<string, { bin: string }>).codex.bin = bin;
}

/* ====================== B3: interactive conversation identity ====================== */

describe("B3 — attached interactive sessions capture the provider conversation id", () => {
  const realStderr = process.stderr.write.bind(process.stderr);
  beforeEach(() => { process.stderr.write = () => true; });
  afterEach(() => { process.stderr.write = realStderr; });

  it("thread.started JSONL inside TUI output persists sessionRef; quota wake parks instead of duplicating", async () => {
    const ws = mkdtempSync(join(root, "attach-"));
    const { ctx } = buildCtx("codex");
    cfgOverrideBin(ctx, join(ws, "never-spawned.bin"));
    const session = makeSession("INITIALIZING", { workspace: ws, taskPrompt: undefined });
    store.updateSession(session.id, { state: "RUNNING" });

    // A REAL child process speaking Codex-TUI shape: structured thread id, then
    // the user's ACTUAL two-line quota message, then it stays alive (TUI open).
    const threadRef = "thread_att_01";
    const script = [
      `const lines=[`,
      `  JSON.stringify({type:'thread.started',thread_id:'${threadRef}'}),`,
      `  "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro),",`,
      `  "visit https://chatgpt.com/codex/settings/usage to purchase more credits"`,
      `  + " or try again at 10:28 PM.",`,
      `].join("\\n");`,
      `process.stdout.write(lines + "\\n");`,
      `setInterval(()=>{},1000);`,
    ].join("");
    const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
    spawnedPids.push(child.pid!);

    const sup = new SessionSupervisor({ ...ctx, interactive: true }, store.getSession(session.id)!);
    const callbacks: Array<(c: Buffer | string) => void> = [];
    const exitCbs: Array<(i: { code: number | null; signal: string | null }) => void> = [];
    child.stdout!.on("data", (c: Buffer) => { for (const cb of callbacks) cb(c); });
    child.on("exit", (code, signal) => { for (const cb of exitCbs) cb({ code, signal }); });

    await sup.startWithAttach({
      pid: child.pid,
      onRaw: cb => callbacks.push(cb),
      onExit: cb => exitCbs.push(cb),
    });

    await waitFor(() => store.getSession(session.id)!.sessionRef === threadRef, 10_000);
    await waitFor(() => store.getSession(session.id)!.state === "WAITING_FOR_RESET", 10_000);
    const rec = store.getSession(session.id)!;
    expect(rec.resetAtMs).toBeDefined(); // the "10:28 PM" tail was associated
    expect(rec.resetBasis).toBe("provider-local-clock");

    // Wake while the TUI is STILL ALIVE: parked, no duplicate agent, never a
    // guessed session id — the exact recorded conversation id stays durable.
    await (sup as unknown as { wakeCheck(r: string): Promise<void> }).wakeCheck("quota-reset-watchdog");
    const parked = store.getSession(session.id)!;
    expect(parked.state).toBe("WAITING_FOR_USER");
    expect(parked.sessionRef).toBe(threadRef);
    expect(store.countResumeOps(session.id)).toBe(0);
    expect((parked.stateReason ?? "")).toContain(`pid ${child.pid}`);
    expect((parked.stateReason ?? "")).toContain(`codex resume ${threadRef}`);
  });
});
