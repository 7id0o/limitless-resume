/**
 * Cross-process release-blocker e2e regressions:
 *  B1 — a SECOND REAL CLI PROCESS (`limitless resume`) cannot take ownership
 *       of a session from a demonstrably live owner whose heartbeat was made
 *       artificially stale (the exact audit reproduction, plus the live
 *       supervisor variant through the daemon-discovery path).
 *  B2 — after a quota wake in a REAL supervised run, the ownership heartbeat
 *       keeps advancing and cross-process pause control works again (the
 *       re-armed tick answers the control_requests channel).
 *  B3 — interactive attach keeps conversation identity durable for later exact
 *       continuation (headless unattended mode), and the full simulated
 *       lifecycle: initial task → quota exhaustion → reset detection → wait →
 *       exact-session continuation → SECOND quota interruption → second
 *       continuation → completion (2 windows, 0 duplicate agents).
 *
 * Real child processes everywhere relevant; no real provider quota is used.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Store, isPidAlive } from "../../src/persist/store.ts";
import { SessionManager } from "../../src/supervisor/manager.ts";
import { SessionSupervisor } from "../../src/supervisor/sessionSupervisor.ts";
import { RealClock } from "../../src/core/clock.ts";
import { StructuredLogger } from "../../src/logging/logger.ts";
import { killTreePid } from "../../src/supervisor/treeKill.ts";
import { writeMockLauncher, testConfig, waitFor, rmRfRetry, killFixtureProcs } from "./helpers.ts";
import type { SessionRecord } from "../../src/core/types.ts";
import type { ProviderId } from "../../src/detect/rules.ts";

const BIN = join(fileURLToPath(new URL("../..", import.meta.url)), "bin", "limitless.mjs");

let root: string;
let store: Store;
// REAL clock: these tests wait for REAL timer-driven outcomes (quota reset ≈2s,
// wake scheduling, control-channel answers) driven by real agent children.
// A frozen virtual clock would silently never fire any wake timer.
const clock = new RealClock();
const log = new StructuredLogger({ level: "error", quiet: true, timestamps: false });
const sups: SessionSupervisor[] = [];
const spawnedPids: number[] = [];
const detachedSupPids: number[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "limitless-block-e2e-"));
  store = new Store(join(root, "state.db"));
});

afterEach(async () => {
  for (const s of sups) { try { await s.stop(); } catch { /* noop */ } }
  sups.length = 0;
  for (const pid of detachedSupPids) { await killTreePid(pid, 5_000).catch(() => undefined); }
  detachedSupPids.length = 0;
  for (const pid of spawnedPids) { await killTreePid(pid, 3_000).catch(() => undefined); }
  spawnedPids.length = 0;
  store.close();
  try { killFixtureProcs(root); } catch { /* best-effort */ }
  await rmRfRetry(root);
});

/** A REAL live placeholder process standing in for a live supervisor. */
function spawnLiveProcess(): number {
  const child = spawn(process.execPath, ["-e", "console.error('alive');setInterval(()=>{},1000);"], { stdio: "ignore" });
  spawnedPids.push(child.pid!);
  return child.pid!;
}

const STALE_MS = 70_000; // older than the 3× freshness band the recovery path uses

function makeSession(state: Parameters<Store["createSession"]>[0]["state"] = "RUNNING", extra: Partial<Parameters<Store["createSession"]>[0]> = {}): SessionRecord {
  return store.createSession({ provider: "codex", displayName: "codex", workspace: root, state, ...extra });
}

interface WsFixture { ws: string; cfgPath: string; statePath: string }
function wsFixture(provider: ProviderId, scenario: string, over: Partial<ReturnType<typeof testConfig>> = {}): WsFixture {
  const ws = mkdtempSync(join(root, "ws-"));
  const bin = writeMockLauncher(ws, provider, scenario);
  const cfg = testConfig(ws, provider, bin);
  cfg.stateFile = join(ws, "state.db");
  for (const [k, v] of Object.entries(over)) (cfg as unknown as Record<string, unknown>)[k] = v;
  const cfgPath = join(ws, "config.json");
  const statePath = cfg.stateFile;
  writeFileSync(cfgPath, JSON.stringify(cfg));
  return { ws, cfgPath, statePath };
}

/* ================= B1: the second process cannot take over a live owner ================= */

describe("B1 — cross-process takeover of a live owner is refused", () => {
  it("a second REAL CLI process cannot claim from a live owner with an artificially stale heartbeat", async () => {
    const { cfgPath, statePath, ws } = wsFixture("codex", "echo-task");
    const other = new Store(statePath);
    const ownerPid = spawnLiveProcess();
    const session = other.createSession({ provider: "codex", displayName: "codex", workspace: ws, taskPrompt: "original task", state: "RUNNING" });
    // Live owner pid, heartbeat artificially aged → the audit reproduction.
    other.seedOwnershipForTest(session.id, ownerPid, other.host, Date.now(), Date.now() - STALE_MS);
    const ownerBefore = other.ownerInfo(session.id)!;
    const recBefore = other.getSession(session.id)!;
    other.close();

    const r = spawnSync(process.execPath, [
      BIN, "--config", cfgPath, "--state-file", statePath, "resume", session.id.slice(0, 8),
    ], { cwd: ws, encoding: "utf8", timeout: 60_000 });

    const out = (r.stdout ?? "") + (r.stderr ?? "");
    expect(r.status).not.toBe(0);
    expect(out).toMatch(/already owned/i);
    // The first owner's row and the session state were never mutated.
    const after = new Store(statePath);
    const ownerAfter = after.ownerInfo(session.id)!;
    expect(ownerAfter.pid).toBe(ownerPid);
    expect(ownerAfter.heartbeatAtMs).toBe(ownerBefore.heartbeatAtMs);
    expect(after.getSession(session.id)!.state).toBe(recBefore.state);
    after.close();
    // No duplicate supervisor/agent ever started: no mock invocation artifacts.
    expect(existsSync(join(ws, ".limitless-received-args.json"))).toBe(false);
  });

  it("a live supervisor (fresh heartbeat, REAL detached CLI process) is respected through the discovery path", async () => {
    // ISOLATED fixture base (outside the shared afterEach rm root): the detached
    // supervisor process holds its cwd open on Windows, so its teardown is
    // verified and attempted HERE, never leaking EBUSY into other tests.
    const base = mkdtempSync(join(tmpdir(), "limitless-detached-"));
    const ws = mkdtempSync(join(base, "ws-"));
    const bin = writeMockLauncher(ws, "codex", "sleep-long");
    const cfg = testConfig(ws, "codex", bin);
    cfg.stateFile = join(ws, "state.db");
    const cfgPath = join(ws, "config.json");
    const statePath = cfg.stateFile;
    writeFileSync(cfgPath, JSON.stringify(cfg));
    // Launch a REAL detached supervisor CLI process that owns + heartbeats;
    // its pid is captured for verified cleanup. Under a saturated full-suite
    // run this detached spawn can transiently fail, so retry once and keep
    // both outputs for diagnosis.
    const launchDetached = () => spawnSync(process.execPath, [
      BIN, "--config", cfgPath, "--state-file", statePath,
      "run", "--provider", "codex", "--headless", "--detach", "--workspace", ws, "-p", "cross-process owner",
    ], { cwd: ws, encoding: "utf8", timeout: 60_000 });
    let r = launchDetached();
    if (r.status !== 0) {
      await new Promise(resolve => setTimeout(resolve, 2_000));
      r = launchDetached();
    }
    expect(r.status, `detach launch failed: stdout=${r.stdout}\nstderr=${r.stderr}`).toBe(0);
    const pidMatch = /Detached: supervisor pid (\d+)/.exec((r.stderr ?? "") + (r.stdout ?? ""));
    expect(pidMatch).not.toBeNull();
    detachedSupPids.push(Number(pidMatch![1]));

    const foreign = new Store(statePath);
    try {
      // Observe the OWNERSHIP CLAIM itself, not a later RUNNING transition.
      // Under a saturated suite the detached supervisor can spend tens of
      // seconds before the mock agent reaches RUNNING; the takeover guarantee
      // is already in force as soon as the live owner row is written.
      const detachedPid = Number(pidMatch![1]);
      const claimed = await waitFor(() => {
        const candidate = foreign.findSessions().find(s => !s.id.startsWith("00"));
        return !!candidate && foreign.ownerInfo(candidate.id)?.pid === detachedPid;
      }, 45_000).then(() => true).catch(() => false);
      expect(claimed, "detached supervisor did not claim the session within 45s").toBe(true);
      const owned = foreign.findSessions().find(s => !s.id.startsWith("00"));
      expect(owned).toBeDefined();
      const owner = foreign.ownerInfo(owned!.id)!;
      expect(owner.pid).not.toBe(process.pid); // a REAL separate supervisor process
      // Discovery/claim from THIS process must refuse a provably live owner.
      expect(foreign.findOrphanable().map(x => x.id)).not.toContain(owned!.id);
      expect(foreign.claimSession(owned!.id, { heartbeatMs: 15_000, host: foreign.host + " (other)" })).toBe(false); // fresh remote owner: refused
      expect(foreign.ownerInfo(owned!.id)!.pid).toBe(owner.pid); // still the CLI supervisor's
      // Covered cleanup: verified cancellation through the control channel.
      const req = foreign.requestControl(owned!.id, "cancel");
      const done = await foreign.waitForControl(req.id, 20_000);
      expect(done?.status).toBe("done");
    } finally { foreign.close(); }

    // Verified teardown of the detached supervisor + its fixture tree.
    for (const pid of detachedSupPids) { await killTreePid(pid, 5_000).catch(() => undefined); }
    await waitFor(() => detachedSupPids.every(p => !isPidAlive(p)), 10_000);
    try { killFixtureProcs(base); } catch { /* best-effort */ }
    try { await rmRfRetry(base); } catch { /* Windows handle lag — leftovers are acceptable in OS tmp */ }
  });
});

/* ================= B2: heartbeat + control plane survive the quota wake ================= */

describe("B2 — after a quota wake, the owner keeps heartbeating and answers control", () => {
  it("real supervised run: wake → resume attempt parks; heartbeat advances and cross-process pause works", async () => {
    // lossy-continue: fresh call → quota; the delivered continuation produces
    // NO observable output and exits cleanly → the supervisor truthfully parks
    // in WAITING_FOR_USER (delivery unconfirmed). That is a NONTERMINAL state
    // AFTER the wake — exactly where the lost-heartbeat defect bit.
    const ws = mkdtempSync(join(root, "wake-ctl-"));
    const bin = writeMockLauncher(ws, "codex", "lossy-continue");
    const cfg = testConfig(root, "codex", bin); // autoResume true; reset ≈2s
    cfg.postResetExtraDelayMs = 0; // wake must land INSIDE the test budget (the 60s default is production pacing; its math is pinned in unit/quota-timing)
    const session = store.createSession({ provider: "codex", displayName: "codex", workspace: ws, taskPrompt: "wake then control me" });
    const mgr = new SessionManager(cfg, store, clock, log);
    const sup = new SessionSupervisor(mgr.ctxFor("codex", false), session);
    sup.taskPrompt = "wake then control me";
    sups.push(sup);
    await sup.start();

    await waitFor(() => store.getSession(session.id)!.state === "WAITING_FOR_RESET", 10_000);
    // Wake fires (~2.1s) → continuation delivered → parked for the user.
    await waitFor(() => store.getSession(session.id)!.state === "WAITING_FOR_USER", 20_000);
    expect(store.countResumeOps(session.id)).toBe(1); // one delivery, never re-sent

    // THE FIX (observable): the ownership heartbeat keeps ADVANCING after the
    // wake (previously all timers were gone after the wake → frozen heartbeat
    // → CLI control requests timed out forever).
    const h1 = store.ownerInfo(session.id)!.heartbeatAtMs;
    await waitFor(() => store.ownerInfo(session.id)!.heartbeatAtMs > h1, 12_000);
    const h2 = store.ownerInfo(session.id)!.heartbeatAtMs;
    await waitFor(() => store.ownerInfo(session.id)!.heartbeatAtMs > h2, 12_000);
    expect(store.ownerInfo(session.id)!.pid).toBe(process.pid);

    // Cross-process pause control reaches the LIVE owner and completes.
    const req = store.requestControl(session.id, "pause");
    const done = await store.waitForControl(req.id, 15_000);
    expect(done?.status).toBe("done");
    const after = store.getSession(session.id)!;
    expect(after.state).toBe("PAUSED");
  });
});

/* ================= B3 + §4: the full simulated lifecycle ================= */

describe("B3/§4 — full simulated lifecycle: two quota interruptions, exact continuations, completion", () => {
  it("initial task → quota → wait → exact-session resume → quota AGAIN → resume → completion", async () => {
    const ws = mkdtempSync(join(root, "lifecycle-"));
    const bin = writeMockLauncher(ws, "codex", "quota-twice");
    const cfg = testConfig(root, "codex", bin); // autoResume; reset ≈2s per window
    cfg.postResetExtraDelayMs = 0; // wake must land INSIDE the test budget
    const session = store.createSession({ provider: "codex", displayName: "codex", workspace: ws, taskPrompt: "the original assignment" });
    const mgr = new SessionManager(cfg, store, clock, log);
    const sup = new SessionSupervisor(mgr.ctxFor("codex", false), session);
    sup.taskPrompt = "the original assignment";
    sups.push(sup);
    await sup.start();

    // window 1: fresh launch reports quota with a reset time
    await waitFor(() => store.getSession(session.id)!.state === "WAITING_FOR_RESET", 10_000);
    const rec1 = store.getSession(session.id)!;
    expect(rec1.resetAtMs).toBeDefined();
    expect(rec1.usageWindow).toBe(1);

    // continuation 1: the ORIGINAL conversation is resumed exactly, then quota
    // window 2 is observed (a distinct WAITING_FOR_RESET with usageWindow 2).
    await waitFor(() => {
      const rec = store.getSession(session.id)!;
      return rec.usageWindow === 2 && rec.state === "WAITING_FOR_RESET";
    }, 25_000);
    const rec2 = store.getSession(session.id)!;
    expect(rec2.usageWindow).toBe(2); // second interruption observed

    // continuation 2 then completion
    await waitFor(() => store.getSession(session.id)!.state === "COMPLETED", 25_000);
    const done = store.getSession(session.id)!;
    expect(done.resumeCount).toBe(2); // exactly two automatic resumptions
    expect(done.usageWindow).toBe(2);
    // Both deliveries were committed through the at-most-once ledger — two ops,
    // one per interruption, both CONFIRMED by the agent's observed activity.
    expect(store.countResumeOps(session.id)).toBe(2);
    // The EXACT conversation id was handed to the mock (never a fresh task on
    // the same thread, never a guessed "latest" resume).
    const received = JSON.parse(readFileSync(join(ws, ".limitless-received-args.json"), "utf8")) as { argv: string[]; resumes: boolean };
    expect(received.resumes).toBe(true);
    expect(received.argv).toContain(done.sessionRef!); // exact id in argv
  });
});
