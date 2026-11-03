/**
 * Release-blocker cross-process e2e regressions (audit defects 3, 4, 5, 13).
 * REAL CLI processes are involved:
 *   - a supervisor process `node bin/limitless.mjs run --headless ...`
 *   - an INDEPENDENT CLI process issuing `limitless stop/cancel <id>`
 *   - the dashboard control actions driven through buildDashboardActions
 *   - the background daemon + `resume <id> --once` handoff
 * Runs against the built dist with the in-repo mock agent; no real quota.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Store, isPidAlive } from "../../src/persist/store.ts";
import { killTreePid } from "../../src/supervisor/treeKill.ts";
import { buildDashboardActions, onceHandoff } from "../../src/cli/index.ts";
import { writeMockLauncher, testConfig, waitFor, rmRfRetry, killFixtureProcs, ensureDistBuilt } from "./helpers.ts";
import { loadConfig } from "../../src/config/config.ts";
import type { AppConfig, SessionRecord, SessionState } from "../../src/core/types.ts";
import type { ProviderId } from "../../src/detect/rules.ts";

const projectRoot = fileURLToPath(new URL("../..", import.meta.url));
const BIN = join(projectRoot, "bin", "limitless.mjs");
const RECEIVED = ".limitless-received-args.json";

let built = false;
beforeAll(async () => {
  await ensureDistBuilt();
  built = existsSync(BIN);
  expect(built).toBe(true);
});

interface Fixture {
  root: string; ws: string; cfgPath: string; statePath: string; cfg: AppConfig;
  store: Store; supPid?: number;
}

let fx: Fixture;

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "limitless-xproc-"));
  fx = {
    root, ws: mkdtempSync(join(root, "ws-")),
    cfgPath: join(root, "config.json"),
    statePath: join(root, "state.db"),
    cfg: undefined as unknown as AppConfig,
    store: undefined as unknown as Store,
  };
});

afterEach(async () => {
  if (fx.supPid) { await killTreePid(fx.supPid, 5_000); await new Promise(r => setTimeout(r, 400)); }
  try { fx.store?.close(); } catch { /* noop */ }
  try { killFixtureProcs(fx.root); } catch { /* best-effort */ }
  await rmRfRetry(fx.root);
});

function makeFixture(provider: ProviderId, scenario: string, opts: { autoResume?: boolean; marginMs?: number; postResetMs?: number } = {}): void {
  const mockBin = writeMockLauncher(fx.ws, provider, scenario);
  const cfg = testConfig(fx.root, provider, mockBin);
  cfg.autoResume = opts.autoResume ?? false;
  if (opts.marginMs !== undefined) cfg.resumeSafetyMarginMs = opts.marginMs;
  if (opts.postResetMs !== undefined) cfg.postResetExtraDelayMs = opts.postResetMs; // autos wake at reset+margin; the 60s production default would outlast the test budget
  fx.cfg = cfg;
  writeFileSync(fx.cfgPath, JSON.stringify(cfg, null, 2));
  fx.store = new Store(fx.statePath);
}

function spawnSupervisor(): number {
  // An actual independent supervised process: `limitless run --headless`.
  const child = spawn(process.execPath, [
    BIN,
    "--config", fx.cfgPath,
    "--state-file", fx.statePath,
    "run", "--provider", "codex", "--headless", "--workspace", fx.ws, "-p", "supervised stop/cancel target",
  // NOTE: launch from fx.root (NOT the workspace) — on Windows the process cwd
  // holds a directory lock (EBUSY on delete) until its handles fully release.
  ], { cwd: projectRoot, stdio: ["ignore", "pipe", "pipe"] });
  fx.supPid = child.pid;
  child.stderr?.resume();
  return child.pid!;
}

async function waitExternalSession(target: SessionState | SessionState[], timeoutMs = 30_000): Promise<SessionRecord> {
  const targets = Array.isArray(target) ? target : [target];
  await waitFor(() => {
    const rows = fx.store.findSessions();
    return rows.length > 0 && targets.includes(rows[0]!.state as SessionState)
      // For RUNNING waits the child must be alive; for waited-out states the
      // child has already exited by design.
      && (targets.includes("RUNNING") ? isPidAlive(rows[0]!.detachPid ?? -1) : fx.store.ownerInfo(rows[0]!.id) !== undefined);
  }, timeoutMs);
  return fx.store.findSessions()[0]!;
}

function cli(args: string[], timeoutMs = 90_000): { status: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [BIN, "--config", fx.cfgPath, ...args], { cwd: projectRoot, encoding: "utf8", timeout: timeoutMs });
  return { status: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

describe("stop from an INDEPENDENT CLI process (defect 3)", () => {
  it("terminates the supervised child and reports the VERIFIED outcome; exit 0", async () => {
    makeFixture("codex", "sleep-long", { autoResume: false });
    const supPid = spawnSupervisor();
    const s = await waitExternalSession("RUNNING");
    const external = fx.store.externalOwner(s.id);
    expect(external).toBeDefined();            // a REAL other process owns it
    expect(external!.pid).toBe(supPid);
    const childPid = s.detachPid!;
    expect(isPidAlive(childPid)).toBe(true);

    // Independent process: `limitless stop <id-prefix>`
    const r = cli(["--state-file", fx.statePath, "stop", s.id.slice(0, 8)]);
    expect(r.status).toBe(0);
    expect(r.err).toContain("stopped (cancelled, verified)");

    const after = fx.store.getSession(s.id)!;
    expect(after.state).toBe("CANCELLED");
    expect(isPidAlive(childPid)).toBe(false);   // supervised child actually dead
    expect(fx.store.ownerInfo(s.id)).toBeUndefined();
    expect(fx.store.countResumeOps(s.id)).toBe(0); // no future resume
  });

  it("cancel from an INDEPENDENT CLI process behaves identically", async () => {
    makeFixture("codex", "sleep-long", { autoResume: false });
    spawnSupervisor();
    const s = await waitExternalSession("RUNNING");
    const childPid = s.detachPid!;
    const r = cli(["--state-file", fx.statePath, "cancel", s.id.slice(0, 8)]);
    expect(r.status).toBe(0);
    expect(r.err).toMatch(/cancelled/i);
    expect(fx.store.getSession(s.id)!.state).toBe("CANCELLED");
    expect(isPidAlive(childPid)).toBe(false);
    expect(fx.store.ownerInfo(s.id)).toBeUndefined();
    expect(fx.store.countResumeOps(s.id)).toBe(0);
  });

  it("a nonexistent session fails loudly (never silent success)", () => {
    makeFixture("codex", "echo-task", { autoResume: false });
    const r = cli(["--state-file", fx.statePath, "stop", "00000000"]);
    expect(r.status).not.toBe(0);
  });
});

describe("dashboard-issued control requests (defect 4, e2e)", () => {
  it("dashboard pause reaches the OWNING process and VERIFIES the child died", async () => {
    makeFixture("codex", "sleep-long", { autoResume: false });
    spawnSupervisor();
    const s = await waitExternalSession("RUNNING");
    const childPid = s.detachPid!;
    const { config: loaded } = loadConfig(fx.cfgPath);
    const actions = buildDashboardActions(fx.store, loaded, { configPath: fx.cfgPath, stateFile: fx.statePath, bin: BIN });
    const pause = actions.find(a => a.key === "p")!;
    await pause.run(s.id.slice(0, 8));          // viewer process = test process
    expect(isPidAlive(childPid)).toBe(false);
    expect(fx.store.getSession(s.id)!.state).toBe("PAUSED");
  });

  it("dashboard resume rides the channel to the owner; ONE continuation is delivered (autoResume stays off)", async () => {
    makeFixture("codex", "quota-with-reset", { autoResume: false, marginMs: 120_000 });
    spawnSupervisor();
    const s = await waitExternalSession(["WAITING_FOR_RESET", "WAITING_FOR_USER"]);
    const { config: loaded } = loadConfig(fx.cfgPath);
    const actions = buildDashboardActions(fx.store, loaded, { configPath: fx.cfgPath, stateFile: fx.statePath, bin: BIN });
    const resume = actions.find(a => a.key === "r")!;
    await resume.run(s.id.slice(0, 8));
    await waitFor(() => fx.store.getSession(s.id)!.state === "COMPLETED", 30_000);
    expect(fx.store.countResumeOps(s.id)).toBe(1);
  });
});

describe("resume --once performs a REAL daemon handoff (defect 13, e2e)", () => {
  it("the running daemon adopts the handed-off session and resumes it exactly once", async () => {
    makeFixture("codex", "quota-with-reset", { autoResume: false, marginMs: 120_000 });
    // Seed an unowned waiting session and request the ONE-SHOT handoff.
    const s = fx.store.createSession({ provider: "codex", displayName: "mock codex", workspace: fx.ws, taskPrompt: "once handoff", state: "WAITING_FOR_RESET" });
    fx.store.updateSession(s.id, { sessionRef: "sess_once", nextWakeAtMs: Date.now() + 999_999 });
    const out = onceHandoff(fx.store, s.id, { daemonRunning: true, daemonPid: 1 });
    expect(out.ok).toBe(true);
    expect((fx.store.getSession(s.id)! as { manualWake?: boolean }).manualWake).toBe(true);

    // Start the actual daemon; it restores sessions whose owner is gone.
    const start = spawnSync(process.execPath, [BIN, "--config", fx.cfgPath, "--state-file", fx.statePath, "daemon", "start"], { cwd: projectRoot, encoding: "utf8", timeout: 60_000 });
    expect(start.status).toBe(0);
    let daemonPid: number | undefined;
    try {
      const m = /pid (\d+)/.exec(start.stdout ?? "");
      daemonPid = m ? Number(m[1]) : undefined;
      // The daemon claims the unowned waiting session and consumes the
      // one-shot manualWake intent — WITHOUT autoResume ever being enabled.
      await waitFor(() => fx.store.getSession(s.id)!.state === "COMPLETED", 60_000);
      expect(fx.store.countResumeOps(s.id)).toBe(1);
      expect(fx.store.getSession(s.id)!.resumeOpState).toBe("confirmed");
    } finally {
      spawnSync(process.execPath, [BIN, "--config", fx.cfgPath, "--state-file", fx.statePath, "daemon", "stop"], { cwd: projectRoot, encoding: "utf8", timeout: 60_000 });
      if (daemonPid && isPidAlive(daemonPid)) await killTreePid(daemonPid, 3_000);
    }
  });

  it("--once without a daemon refuses with an explanation (no fake handoff)", () => {
    makeFixture("codex", "echo-task", { autoResume: false });
    const s = fx.store.createSession({ provider: "codex", displayName: "mock codex", workspace: fx.ws, state: "WAITING_FOR_RESET" });
    const r = cli(["--state-file", fx.statePath, "resume", s.id.slice(0, 8), "--once"]);
    expect(r.status).toBe(1);
    expect(r.err).toMatch(/daemon start|omit --once/);
    expect((fx.store.getSession(s.id)! as { manualWake?: boolean }).manualWake).toBeFalsy();
  });
});

describe("daemon crash/restart recovery (production hardening)", () => {
  it("a SIGKILLed daemon leaves a real orphan; a restarted daemon adopts it and resumes exactly once", async () => {
    makeFixture("codex", "quota-with-reset", { autoResume: true, marginMs: 100, postResetMs: 0 });
    const s = fx.store.createSession({ provider: "codex", displayName: "mock codex", workspace: fx.ws, taskPrompt: "survive a daemon crash", state: "WAITING_FOR_RESET" });
    // Wake far enough out that the crash lands while the daemon is genuinely
    // waiting — not after it already delivered the continuation.
    fx.store.updateSession(s.id, { sessionRef: "sess_daemon_crash", nextWakeAtMs: Date.now() + 15_000 });

    const start = spawnSync(process.execPath, [BIN, "--config", fx.cfgPath, "--state-file", fx.statePath, "daemon", "start"], { cwd: projectRoot, encoding: "utf8", timeout: 60_000 });
    expect(start.status).toBe(0);
    const daemonPid = Number(/pid (\d+)/.exec(start.stdout ?? "")?.[1]);
    expect(daemonPid).toBeGreaterThan(0);

    let restartedPid: number | undefined;
    try {
      // The REAL daemon process claims the persisted session…
      await waitFor(() => fx.store.ownerInfo(s.id)?.pid === daemonPid, 20_000);
      expect(fx.store.getSession(s.id)!.state).toBe("WAITING_FOR_RESET");
      expect(fx.store.countResumeOps(s.id)).toBe(0);

      // …and dies without any graceful shutdown (no wake-time rewrite).
      process.kill(daemonPid, "SIGKILL");
      await waitFor(() => !isPidAlive(daemonPid), 15_000);
      expect(fx.store.getSession(s.id)!.state).toBe("WAITING_FOR_RESET");
      expect(fx.store.countResumeOps(s.id)).toBe(0);

      // A brand-new daemon process must discover the dead owner, claim the
      // orphan, reload the persisted wake time, and deliver exactly ONE resume.
      const restart = spawnSync(process.execPath, [BIN, "--config", fx.cfgPath, "--state-file", fx.statePath, "daemon", "start"], { cwd: projectRoot, encoding: "utf8", timeout: 60_000 });
      expect(restart.status).toBe(0);
      restartedPid = Number(/pid (\d+)/.exec(restart.stdout ?? "")?.[1]);
      expect(restartedPid).toBeGreaterThan(0);

      await waitFor(() => fx.store.getSession(s.id)!.state === "COMPLETED", 60_000);
      expect(fx.store.countResumeOps(s.id)).toBe(1);
      expect(fx.store.getSession(s.id)!.resumeOpState).toBe("confirmed");
    } finally {
      spawnSync(process.execPath, [BIN, "--config", fx.cfgPath, "--state-file", fx.statePath, "daemon", "stop"], { cwd: projectRoot, encoding: "utf8", timeout: 60_000 });
      for (const pid of [daemonPid, restartedPid]) {
        if (pid && isPidAlive(pid)) await killTreePid(pid, 3_000);
      }
    }
  }, 120_000);
});

describe("detached supervision preserves the user's auto-resume preference (defect 5, e2e)", () => {
  it("autoResume FALSE survives the detached re-exec: wake NEVER auto-continues", async () => {
    makeFixture("codex", "quota-with-reset", { autoResume: false, marginMs: 1_000, postResetMs: 0 });
    const { pid, id } = await spawnDetachedRun();
    fx.supPid = pid;
    await waitFor(() => fx.store.getSession(id)?.state === "WAITING_FOR_USER", 45_000); // wake fired → parked
    expect(fx.store.countResumeOps(id)).toBe(0);
  });

  it("autoResume TRUE survives the detached re-exec: the task actually completes", async () => {
    makeFixture("codex", "quota-with-reset", { autoResume: true, marginMs: 1_000, postResetMs: 0 });
    const { pid, id } = await spawnDetachedRun();
    fx.supPid = pid;
    await waitFor(() => fx.store.getSession(id)?.state === "COMPLETED", 45_000);
    expect(fx.store.countResumeOps(id)).toBe(1);
  });
});

/* `run --detach`: the launcher process exits immediately and a REAL detached
 * supervisor process (spawned by the CLI) owns the session. Returns the detached
 * supervisor pid + the persisted session id. */
async function spawnDetachedRun(): Promise<{ pid: number; id: string }> {
  const r = spawnSync(process.execPath, [
    BIN, "--config", fx.cfgPath, "--state-file", fx.statePath,
    "run", "--provider", "codex", "--headless", "--detach", "-p", "detached preference task", "-w", fx.ws,
  ], { cwd: projectRoot, encoding: "utf8", timeout: 60_000 });
  if (r.status !== 0) throw new Error(`detach launch failed (status ${r.status}): ${r.stderr ?? ""} | ${r.stdout ?? ""}`);
  const m = /pid (\d+)/.exec((r.stderr ?? "") + " " + (r.stdout ?? ""));
  let id = "";
  try {
    await waitFor(() => (id = fx.store.findSessions()[0]?.id ?? "") !== "", 20_000);
  } catch {
    // Detached-supervisor debug: the child logs to root/logs — surface its tail.
    let childLog = "";
    try { for (const f of (await import("node:fs")).readdirSync(join(fx.root, "logs"))) { childLog += `\n[${f}]\n` + (await import("node:fs")).readFileSync(join(fx.root, "logs", f), "utf8").slice(-1200); } } catch { /* none */ }
    throw new Error(`no session persisted by detached supervisor; launcher said: ${r.stderr ?? ""} | ${r.stdout ?? ""}${childLog}`);
  }
  return { pid: m ? Number(m[1]) : 0, id };
}
