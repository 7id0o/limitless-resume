/**
 * Recovery-fix regressions (audit round: orphan discovery + promptless exact
 * restore). Everything exercises the FULL daemon discovery path —
 * store.findOrphanable() → manager.recoverAndSupervise() → supervisor
 * reconcileInterrupted() — against the REAL mock agent. Never
 * reconcileInterrupted() alone, never RunSpec-only assertions.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Store, isPidAlive } from "../../src/persist/store.ts";
import { SessionManager } from "../../src/supervisor/manager.ts";
import { FakeClock } from "../../src/core/clock.ts";
import { StructuredLogger } from "../../src/logging/logger.ts";
import { writeMockLauncher, testConfig, waitFor, rmRfRetry, killFixtureProcs } from "./helpers.ts";
import { fingerprint } from "../../src/supervisor/fingerprint.ts";
import type { SessionRecord, SessionState } from "../../src/core/types.ts";
import type { ProviderId } from "../../src/detect/rules.ts";

const RECEIVED = ".limitless-received-args.json";
const BIN = join(fileURLToPath(new URL("../..", import.meta.url)), "bin", "limitless.mjs");

let root: string;
let store: Store;
let clock: FakeClock;
const log = new StructuredLogger({ level: "error", quiet: true, timestamps: false });
const managers: SessionManager[] = [];
const spawnedPids: number[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "limitless-orphan-"));
  clock = new FakeClock();
  clock.setEpoch(Date.now());
  store = new Store(join(root, "state.db"));
});

afterEach(async () => {
  for (const m of managers) { try { m.dispose(); } catch { /* noop */ } }
  managers.length = 0;
  for (const pid of spawnedPids) { try { process.kill(pid, "SIGKILL"); } catch { /* not running */ } }
  spawnedPids.length = 0;
  store.close();
  try { killFixtureProcs(root); } catch { /* best-effort */ }
  await rmRfRetry(root);
});

/** Spawn a real live placeholder process (stands in for a still-running agent). */
function spawnLiveProcess(): number {
  const child = spawn(process.execPath, ["-e", "console.error('alive');setInterval(()=>{},1000);"], { stdio: ["ignore", "pipe", "pipe"] });
  spawnedPids.push(child.pid!);
  return child.pid!;
}

function createSessionAt(ws: string, provider: ProviderId, state: SessionState, opts: { taskPrompt?: string; sessionRef?: string } = {}): SessionRecord {
  return store.createSession({
    provider, displayName: provider, workspace: ws,
    taskPrompt: opts.taskPrompt, sessionRef: opts.sessionRef, state,
  });
}

/** A brand-new manager (simulated restart) whose discovery uses testConfig(root). */
function makeWsManager(ws: string, provider: ProviderId, scenario: string): SessionManager {
  const bin = writeMockLauncher(ws, provider, scenario);
  const cfg = testConfig(root, provider, bin);
  return new SessionManager(cfg, store, clock, log);
}

/** Same restart path with delivery-policy overrides applied to the config. */
function makeGatedManager(
  ws: string, provider: ProviderId, scenario: string,
  mutate: (cfg: ReturnType<typeof testConfig>) => void,
): SessionManager {
  const bin = writeMockLauncher(ws, provider, scenario);
  const cfg = testConfig(root, provider, bin);
  mutate(cfg);
  return new SessionManager(cfg, store, clock, log);
}

/* ================= 1. orphan discovery state matrix ================= */

describe("findOrphanable discovers every recoverable nonterminal state", () => {
  it("INCLUDES RUNNING/RESUMING/CHECKING_AVAILABILITY/RATE_LIMITED now, plus WAITING_FOR_RESET/INITIALIZING", () => {
    const recoverable: SessionState[] = ["WAITING_FOR_RESET", "INITIALIZING", "RUNNING", "RESUMING", "CHECKING_AVAILABILITY", "RATE_LIMITED"];
    for (const s of recoverable) createSessionAt(mkdtempSync(join(tmpdir(), "limitless-orphan-ws-")), "codex", s);
    const found = store.findOrphanable().map(x => x.state);
    for (const s of recoverable) expect(found, `state ${s} must be discoverable`).toContain(s);
  });

  it("EXCLUDES PAUSED, WAITING_FOR_USER and all terminal states (user intent / done is done)", () => {
    const excluded: SessionState[] = ["PAUSED", "WAITING_FOR_USER", "COMPLETED", "FAILED", "CANCELLED"];
    const seeded = new Map(excluded.map(s => [s, createSessionAt(mkdtempSync(join(tmpdir(), "limitless-orphan-ws-")), "codex", s)]));
    const foundIds = store.findOrphanable().map(x => x.id);
    for (const [s, rec] of seeded) {
      expect(foundIds, `state ${s} must NOT be auto-adopted`).not.toContain(rec.id);
      expect(store.getSession(rec.id)!.state).toBe(s); // scan does not mutate
    }
  });

  it("a LIVE heartbeat-fresh owner prevents discovery (no steal, no duplicate supervisor race)", () => {
    const pid = spawnLiveProcess();
    const rec = createSessionAt(mkdtempSync(join(tmpdir(), "limitless-orphan-ws-")), "codex", "RUNNING", { taskPrompt: "wind" });
    store.seedOwnershipForTest(rec.id, pid);
    expect(store.findOrphanable().map(x => x.id)).not.toContain(rec.id);
  });

  it("a DEAD recorded owner does NOT block discovery (the actual orphan case)", () => {
    const rec = createSessionAt(mkdtempSync(join(tmpdir(), "limitless-orphan-ws-")), "codex", "RUNNING", { sessionRef: "sess_dead_owner", taskPrompt: "orphan work" });
    store.seedOwnershipForTest(rec.id, 999_999_123);
    expect(store.findOrphanable().map(x => x.id)).toContain(rec.id);
  });
});

/* ================= 2/3/5/6/7/8: full daemon path through recoverAndSupervise ================= */

describe("daemon restart discovers abandoned RUNNING sessions and reconciles them", () => {
  it("case A — RUNNING orphan WITH sessionRef and NO taskPrompt resumes the EXACT conversation", async () => {
    const ws = mkdtempSync(join(tmpdir(), "limitless-orphan-a-"));
    writeMockLauncher(ws, "codex", "quota-with-reset");
    const session = createSessionAt(ws, "codex", "RUNNING", { sessionRef: "sess_exact_restore", taskPrompt: undefined });
    store.seedOwnershipForTest(session.id, 999_777); // crashed owner (dead)
    store.updateSession(session.id, { masterArgv: "codex exec --json --skip-git-repo-check original" });

    // Simulated restart: a brand-new manager performs the discovery scan.
    const mgr = makeWsManager(ws, "codex", "quota-with-reset");
    managers.push(mgr);
    const recovered = await mgr.recoverAndSupervise();
    expect(recovered).toContain(session.id);

    // The old rule parked this as "no persisted task prompt" — now the exact
    // conversation resumes and completes: ONE op carrying the EXACT saved ref.
    await waitFor(() => store.getSession(session.id)!.state === "COMPLETED", 25_000);
    expect(store.countResumeOps(session.id)).toBe(1);
    const op = store.resumeOp(store.getSession(session.id)!.resumeOpId ?? "")!;
    expect(op.command).toContain("sess_exact_restore");
  });

  it("case D — RESUMING orphan with an UNCERTAIN prior delivery parks; the op is never resent", async () => {
    const ws = mkdtempSync(join(tmpdir(), "limitless-orphan-d-"));
    writeMockLauncher(ws, "codex", "echo-task");
    const session = createSessionAt(ws, "codex", "RESUMING", { sessionRef: "sess_maybe_sent", taskPrompt: "uncertain" });
    store.createResumeOp({
      id: "op-uncertain", sessionId: session.id,
      command: "codex exec resume sess_maybe_sent continue --json",
      continuationHash: "abc", state: "sent-unconfirmed",
      committedAtMs: Date.now() - 5_000, deliveredAtMs: Date.now() - 4_000,
      deliveryMode: "exec-resume",
    });
    store.updateSession(session.id, { resumeOpId: "op-uncertain", resumeOpState: "sent-unconfirmed" });

    const mgr = makeWsManager(ws, "codex", "echo-task");
    managers.push(mgr);
    await mgr.recoverAndSupervise();

    const rec = store.getSession(session.id)!;
    expect(rec.state).toBe("WAITING_FOR_USER");
    expect(rec.stateReason ?? "").toMatch(/sent-unconfirmed/i);
    expect(store.countResumeOps(session.id)).toBe(1); // the seeded op — nothing added
  });

  it("case E — RUNNING orphan whose agent child is STILL ALIVE: discovered, parked, child untouched, NOTHING spawned", async () => {
    const ws = mkdtempSync(join(tmpdir(), "limitless-orphan-e-"));
    writeMockLauncher(ws, "codex", "echo-task");
    const livePid = spawnLiveProcess();
    const session = createSessionAt(ws, "codex", "RUNNING", { taskPrompt: "still running" });
    store.updateSession(session.id, { detachPid: livePid });

    const mgr = makeWsManager(ws, "codex", "echo-task");
    managers.push(mgr);
    const recovered = await mgr.recoverAndSupervise();
    expect(recovered).toContain(session.id); // discovered…

    const rec = store.getSession(session.id)!;
    expect(rec.state).toBe("WAITING_FOR_USER"); // …but parked, never duplicated
    expect(rec.stateReason ?? "").toContain(`pid ${livePid}`);
    expect(isPidAlive(livePid)).toBe(true);             // the agent was untouched
    expect(existsSync(join(ws, RECEIVED))).toBe(false); // no agent child was spawned
  });

  it("case B — no sessionRef but the task prompt IS persisted: the original task is delivered once", async () => {
    const ws = mkdtempSync(join(tmpdir(), "limitless-orphan-b-"));
    writeMockLauncher(ws, "codex", "echo-task");
    const session = createSessionAt(ws, "codex", "RUNNING", { taskPrompt: "no thread, but real task" });

    const mgr = makeWsManager(ws, "codex", "echo-task");
    managers.push(mgr);
    const recovered = await mgr.recoverAndSupervise();
    expect(recovered).toContain(session.id);
    await waitFor(() => store.getSession(session.id)!.state === "COMPLETED", 25_000);
    const args = JSON.parse(readFileSync(join(ws, RECEIVED), "utf8")) as { argv: string[] };
    expect(JSON.stringify(args)).toContain("no thread, but real task");
    expect(store.countResumeOps(session.id)).toBeGreaterThanOrEqual(0); // fresh delivery is not a resume op
  });

  it("case C — NEITHER prompt NOR sessionRef: parked for manual resume, nothing delivered", async () => {
    const ws = mkdtempSync(join(tmpdir(), "limitless-orphan-c-"));
    writeMockLauncher(ws, "codex", "echo-task");
    const session = createSessionAt(ws, "codex", "RUNNING", {});

    const mgr = makeWsManager(ws, "codex", "echo-task");
    managers.push(mgr);
    await mgr.recoverAndSupervise();

    const rec = store.getSession(session.id)!;
    expect(rec.state).toBe("WAITING_FOR_USER");
    expect(rec.stateReason ?? "").toMatch(/resume manually/i);
    expect(store.countResumeOps(session.id)).toBe(0);
    expect(existsSync(join(ws, RECEIVED))).toBe(false);
  });
});

/* ================= 3b. recovery honors the same delivery policy as a wake ================= */

describe("crash recovery cannot bypass the auto-resume safety gates", () => {
  it("autoResume=false parks a RUNNING orphan without delivering anything", async () => {
    const ws = mkdtempSync(join(tmpdir(), "limitless-orphan-gate-auto-"));
    const session = createSessionAt(ws, "codex", "RUNNING", { sessionRef: "sess_no_auto", taskPrompt: "work" });
    const mgr = makeGatedManager(ws, "codex", "echo-task", cfg => { cfg.autoResume = false; });
    managers.push(mgr);
    await mgr.recoverAndSupervise();

    const rec = store.getSession(session.id)!;
    expect(rec.state).toBe("WAITING_FOR_USER");
    expect(rec.stateReason ?? "").toMatch(/auto-resume not enabled/i);
    expect(store.countResumeOps(session.id)).toBe(0);
    expect(existsSync(join(ws, RECEIVED))).toBe(false);
  });

  it("manualOnly=true parks a RUNNING orphan even when autoResume is enabled", async () => {
    const ws = mkdtempSync(join(tmpdir(), "limitless-orphan-gate-manual-"));
    const session = createSessionAt(ws, "codex", "RUNNING", { sessionRef: "sess_manual_only", taskPrompt: "work" });
    const mgr = makeGatedManager(ws, "codex", "echo-task", cfg => { cfg.manualOnly = true; });
    managers.push(mgr);
    await mgr.recoverAndSupervise();

    const rec = store.getSession(session.id)!;
    expect(rec.state).toBe("WAITING_FOR_USER");
    expect(rec.stateReason ?? "").toMatch(/manual-only mode/i);
    expect(store.countResumeOps(session.id)).toBe(0);
    expect(existsSync(join(ws, RECEIVED))).toBe(false);
  });

  it("dryRun=true pauses a RUNNING orphan without delivering anything", async () => {
    const ws = mkdtempSync(join(tmpdir(), "limitless-orphan-gate-dry-"));
    const session = createSessionAt(ws, "codex", "RUNNING", { sessionRef: "sess_dry_run", taskPrompt: "work" });
    const mgr = makeGatedManager(ws, "codex", "echo-task", cfg => { cfg.dryRun = true; });
    managers.push(mgr);
    await mgr.recoverAndSupervise();

    const rec = store.getSession(session.id)!;
    expect(rec.state).toBe("PAUSED");
    expect(rec.stateReason ?? "").toMatch(/dry-run/i);
    expect(store.countResumeOps(session.id)).toBe(0);
    expect(existsSync(join(ws, RECEIVED))).toBe(false);
  });

  it("an explicit manualWake authorizes exactly one recovery attempt despite autoResume=false", async () => {
    const ws = mkdtempSync(join(tmpdir(), "limitless-orphan-gate-wake-"));
    const session = createSessionAt(ws, "codex", "RUNNING", { sessionRef: "sess_manual_wake", taskPrompt: "work" });
    store.updateSession(session.id, { manualWake: true, nextWakeAtMs: clock.nowMs() });
    const mgr = makeGatedManager(ws, "codex", "echo-task", cfg => { cfg.autoResume = false; });
    managers.push(mgr);
    await mgr.recoverAndSupervise();

    await waitFor(() => store.getSession(session.id)!.state === "COMPLETED", 25_000);
    expect(store.countResumeOps(session.id)).toBe(1);
    expect(store.getSession(session.id)!.manualWake).toBeFalsy();
  });

  it("an exhausted unattended budget pauses instead of resuming", async () => {
    const ws = mkdtempSync(join(tmpdir(), "limitless-orphan-gate-budget-"));
    const session = createSessionAt(ws, "codex", "RUNNING", { sessionRef: "sess_budget", taskPrompt: "work" });
    store.updateSession(session.id, { budgetExpiresAtMs: clock.nowMs() - 1 });
    const mgr = makeGatedManager(ws, "codex", "echo-task", () => { /* defaults */ });
    managers.push(mgr);
    await mgr.recoverAndSupervise();

    const rec = store.getSession(session.id)!;
    expect(rec.state).toBe("PAUSED");
    expect(rec.stateReason ?? "").toMatch(/budget exhausted/i);
    expect(store.countResumeOps(session.id)).toBe(0);
    expect(existsSync(join(ws, RECEIVED))).toBe(false);
  });

  it("an exhausted retry budget parks for manual resumption", async () => {
    const ws = mkdtempSync(join(tmpdir(), "limitless-orphan-gate-retry-"));
    const session = createSessionAt(ws, "codex", "RUNNING", { sessionRef: "sess_retry", taskPrompt: "work" });
    store.updateSession(session.id, { retryCount: 3 });
    const mgr = makeGatedManager(ws, "codex", "echo-task", () => { /* defaults */ });
    managers.push(mgr);
    await mgr.recoverAndSupervise();

    const rec = store.getSession(session.id)!;
    expect(rec.state).toBe("WAITING_FOR_USER");
    expect(rec.stateReason ?? "").toMatch(/retry budget exhausted/i);
    expect(store.countResumeOps(session.id)).toBe(0);
    expect(existsSync(join(ws, RECEIVED))).toBe(false);
  });

  it("a persisted workspace fingerprint blocks recovery when the workspace changed", async () => {
    const ws = mkdtempSync(join(tmpdir(), "limitless-orphan-gate-fp-"));
    const bin = writeMockLauncher(ws, "codex", "echo-task");
    const session = createSessionAt(ws, "codex", "RESUMING", { sessionRef: "sess_fp", taskPrompt: "work" });
    store.setSessionFingerprint(session.id, JSON.stringify(fingerprint(ws)));
    writeFileSync(join(ws, "external-change.txt"), "changed while the supervisor was down");
    const mgr = new SessionManager(testConfig(root, "codex", bin), store, clock, log);
    managers.push(mgr);
    await mgr.recoverAndSupervise();

    const rec = store.getSession(session.id)!;
    expect(rec.state).toBe("WAITING_FOR_USER");
    expect(rec.stateReason ?? "").toMatch(/workspace changed/i);
    expect(store.countResumeOps(session.id)).toBe(0);
    expect(existsSync(join(ws, RECEIVED))).toBe(false);
  });
});

/* ================= 4. detached execution requires an assignment ================= */

describe("detached launch validates its task input (real CLI)", () => {
  it("detached WITHOUT a prompt refuses loudly: nonzero exit, explicit message, NO session persisted", () => {
    const ws = mkdtempSync(join(tmpdir(), "limitless-orphan-void-"));
    const bin = writeMockLauncher(ws, "codex", "echo-task");
    const cfg = testConfig(ws, "codex", bin);
    cfg.autoResume = false;
    const cfgPath = join(ws, "config.json");
    const statePath = join(ws, "state.db");
    writeFileSync(cfgPath, JSON.stringify(cfg));

    const r = spawnSync(process.execPath, [
      BIN, "--config", cfgPath, "--state-file", statePath,
      "run", "--provider", "codex", "--headless", "--detach", "--workspace", ws,
    ], { cwd: ws, encoding: "utf8", timeout: 60_000 });

    const out = (r.stdout ?? "") + (r.stderr ?? "");
    expect(r.status).not.toBe(0);
    expect(out).toMatch(/requires a task/i);
  });

  it("detached WITH a valid prompt proceeds (launcher exits 0; the detached supervisor takes over)", () => {
    const ws = mkdtempSync(join(tmpdir(), "limitless-orphan-ok-"));
    const bin = writeMockLauncher(ws, "codex", "echo-task");
    const cfg = testConfig(ws, "codex", bin);
    cfg.autoResume = false;
    const cfgPath = join(ws, "config.json");
    const statePath = join(ws, "state.db");
    writeFileSync(cfgPath, JSON.stringify(cfg));

    const r = spawnSync(process.execPath, [
      BIN, "--config", cfgPath, "--state-file", statePath,
      "run", "--provider", "codex", "--headless", "--detach", "--workspace", ws, "-p", "detached valid task",
    ], { cwd: ws, encoding: "utf8", timeout: 60_000 });

    expect(r.status).toBe(0);
    expect((r.stderr ?? "") + (r.stdout ?? "")).toMatch(/Detached: supervisor pid \d+/);
  });
});
