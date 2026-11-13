/**
 * CLI PROCESS LIFECYCLE e2e regressions (foreground headless run).
 * Bug being pinned: `runAction` used to park headless supervision on
 * `await new Promise(() => {})` — a never-settling top-level await. After a
 * NORMAL task completion the CLI exited with Node.js code 13
 * ("Detected unsettled top-level await") and could never exit cleanly.
 * Required semantics of a REAL `limitless run --headless ...` subprocess:
 *   1. normal completion         → self-exits with code 0
 *   2. WAITING_FOR_RESET (quota) → the process STAYS ALIVE (supervising),
 *                                  auto-continues after the reset, exits 0
 *   3. shutdown signal           → process exits promptly; persisted state
 *                                  stays consistent and recoverable; on POSIX
 *                                  the graceful handler releases ownership
 *                                  and exits 0
 *   4. hard crash (SIGKILL)      → a NEW supervisor adopts the dead owner's
 *                                  session and resumes the EXACT conversation
 *                                  exactly once
 * Everything runs against the BUILT CLI (bin/limitless.mjs → dist) with the
 * in-repo mock agent. No real provider quota is used.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Store, isPidAlive } from "../../src/persist/store.ts";
import type { SessionRecord, SessionState } from "../../src/core/types.ts";
import type { AppConfig } from "../../src/core/types.ts";
import type { ProviderId } from "../../src/detect/rules.ts";
import { killTreePid } from "../../src/supervisor/treeKill.ts";
import { SessionManager } from "../../src/supervisor/manager.ts";
import { StructuredLogger } from "../../src/logging/logger.ts";
import { writeMockLauncher, testConfig, waitFor, rmRfRetry, killFixtureProcs } from "./helpers.ts";

const projectRoot = fileURLToPath(new URL("../..", import.meta.url));
const BIN = join(projectRoot, "bin", "limitless.mjs");
const isWindows = process.platform === "win32";

beforeAll(async () => {
  // The CLI subprocess runs the compiled bundle; keep it in sync with sources.
  const build = spawnSync(process.execPath, [join(projectRoot, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.json"], { cwd: projectRoot, encoding: "utf8" });
  if (build.status !== 0) throw new Error("build failed: " + (build.stderr ?? build.stdout ?? ""));
  expect(existsSync(BIN)).toBe(true);
});

interface Fixture {
  root: string; ws: string; cfgPath: string; statePath: string; cfg: AppConfig;
  store: Store;
}
let fx: Fixture;

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "limitless-clilc-"));
  fx = {
    root, ws: mkdtempSync(join(root, "ws-")),
    cfgPath: join(root, "config.json"),
    statePath: join(root, "state.db"),
    cfg: undefined as unknown as AppConfig,
    store: undefined as unknown as Store,
  };
});

afterEach(async () => {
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

interface RunningCli {
  pid: number;
  exited: Promise<{ code: number | null; signal: string | null }>;
  text: () => string;
}

/** The REAL foreground CLI: `limitless run --provider codex --headless ...` */
function spawnHeadlessCli(): RunningCli {
  const child = spawn(process.execPath, [
    BIN, "--config", fx.cfgPath, "--state-file", fx.statePath,
    "run", "--provider", "codex", "--headless", "--workspace", fx.ws,
    "-p", "headless lifecycle task",
  // Launched from projectRoot (not the workspace) so a Windows cwd lock
  // never blocks fixture cleanup (EBUSY).
  ], { cwd: projectRoot, stdio: ["ignore", "pipe", "pipe"] });
  const chunks: string[] = [];
  child.stderr!.on("data", d => chunks.push(String(d)));
  child.stdout!.on("data", d => chunks.push(String(d)));
  const exited = new Promise<{ code: number | null; signal: string | null }>(resolve => {
    child.on("exit", (code, signal) => resolve({ code: code ?? null, signal: signal ?? null }));
  });
  return { pid: child.pid!, exited, text: () => chunks.join("") };
}

async function waitStoreState(id: string, target: SessionState | SessionState[], timeoutMs = 45_000): Promise<SessionRecord> {
  const targets = Array.isArray(target) ? target : [target];
  await waitFor(() => {
    const rec = fx.store.getSession(id);
    return rec !== undefined && targets.includes(rec.state as SessionState);
  }, timeoutMs);
  return fx.store.getSession(id)!;
}

async function cliSessionId(timeoutMs = 25_000): Promise<string> {
  await waitFor(() => fx.store.findSessions().length > 0, timeoutMs);
  return fx.store.findSessions()[0]!.id;
}

/** Guard: resolves "still-running" if the CLI is hung at the deadline. */
function hangAfter(ms: number): Promise<"still-running"> {
  return new Promise(resolve => setTimeout(() => resolve("still-running"), ms));
}

describe("foreground headless CLI lifecycle", () => {
  it("1 · normal completion → the CLI self-exits with code 0 (never 13 / unsettled top-level await)", async () => {
    makeFixture("codex", "completion", { autoResume: false });
    const cli = spawnHeadlessCli();
    const id = await cliSessionId();
    const s = await waitStoreState(id, "COMPLETED", 45_000);
    const r = await Promise.race([cli.exited, hangAfter(20_000)]);
    if (r === "still-running") throw new Error("CLI did NOT exit after task completion (keep-alive never ended)");
    expect(r.code).toBe(0);
    expect(r.signal).toBeNull();
    const text = cli.text();
    expect(text).not.toMatch(/unsettled top-level await/i);
    expect(text).toContain("finished in state COMPLETED");
    expect(text).toContain("supervision complete");
    // Ownership released + resources closed: a DB probe from another process works.
    expect(fx.store.ownerInfo(s.id)).toBeUndefined();
    expect(fx.store.countResumeOps(s.id)).toBe(0);
  });

  it("2 · quota interruption → the CLI STAYS ALIVE while WAITING_FOR_RESET, auto-continues after reset, exits 0", async () => {
    makeFixture("codex", "quota-with-reset", { autoResume: true, marginMs: 100, postResetMs: 0 });
    const cli = spawnHeadlessCli();
    const id = await cliSessionId();
    const s = await waitStoreState(id, "WAITING_FOR_RESET", 45_000);
    // THE regression: while parked on the quota-reset wait the supervision
    // process must be ALIVE (the old keep-alive let it die at code 13 before
    // the wait even began, and any early crash would not survive this check).
    expect(isPidAlive(cli.pid)).toBe(true);

    await waitStoreState(id, "COMPLETED", 45_000);
    const r = await Promise.race([cli.exited, hangAfter(20_000)]);
    if (r === "still-running") throw new Error("CLI did NOT exit after auto-continued completion");
    expect(r.code).toBe(0);
    const text = cli.text();
    expect(text).not.toMatch(/unsettled top-level await/i);
    expect(fx.store.countResumeOps(s.id)).toBe(1); // exactly ONE authorized continuation
    expect(fx.store.ownerInfo(s.id)).toBeUndefined();
  });

  it("3 · shutdown signal → prompt exit; state stays consistent and recoverable (graceful handler asserted on POSIX)", async () => {
    makeFixture("codex", "sleep-long", { autoResume: false });
    const cli = spawnHeadlessCli();
    const id = await cliSessionId();
    const running = await waitStoreState(id, "RUNNING", 45_000);
    const childPid = running.detachPid;
    // On Windows libuv maps process.kill(pid, "SIGTERM") to an unconditional
    // TerminateProcess — the graceful handler path is only externally
    // triggerable on POSIX; there the FULL handler contract is asserted.
    process.kill(cli.pid, "SIGTERM");
    const r = await Promise.race([cli.exited, hangAfter(15_000)]);
    if (r === "still-running") throw new Error("CLI ignored SIGTERM — shutdown must exit promptly");
    if (isWindows) {
      // Process-plane outcome is termination; the STORE-PLANE contract is
      // what matters cross-process: state not corrupted, session recoverable.
      const rec = fx.store.getSession(id)!;
      expect(rec.state).toBe("RUNNING");
      expect(fx.store.findOrphanable().map(o => o.id)).toContain(id);
    } else {
      expect(r.code).toBe(0);                          // the graceful handler path
      expect(cli.text()).toContain("headless supervision stopped");
      expect(fx.store.ownerInfo(id)).toBeUndefined();  // ownership released
    }
    // POSIX: the graceful handler tree-killed the child via stop(); Windows:
    // unconditional termination orphans it and its cwd would lock the ws —
    // clear it so afterEach cleanup is not blocked.
    if (childPid && isPidAlive(childPid)) { try { await killTreePid(childPid, 3_000); } catch { /* best-effort */ } }
  });

  it("4 · hard crash (SIGKILL) while WAITING_FOR_RESET → a NEW supervisor adopts the dead owner's session and resumes the EXACT conversation exactly once", async () => {
    makeFixture("codex", "quota-with-reset", { autoResume: true, marginMs: 100, postResetMs: 0 });
    // Long enough that the CLI is still parked when the kill lands (the
    // default 2s would let the original supervisor resume first).
    const savedReset = process.env.LIMITLESS_MOCK_RESET_SECONDS;
    process.env.LIMITLESS_MOCK_RESET_SECONDS = "8";
    const managers: SessionManager[] = [];
    try {
      const cli = spawnHeadlessCli();
      const id = await cliSessionId();
      const parked = await waitStoreState(id, "WAITING_FOR_RESET", 45_000);
      expect(isPidAlive(cli.pid)).toBe(true);
      expect(parked.nextWakeAtMs).toBeDefined();
      expect(parked.sessionRef).toBeDefined();
      const refBefore = parked.sessionRef!;
      expect(fx.store.countResumeOps(id)).toBe(0);
      expect(fx.store.ownerInfo(id)?.pid).toBe(cli.pid);

      // Hard crash: no shutdown hook, no release, no chance to run onAgentExit.
      process.kill(cli.pid, "SIGKILL");
      const r = await Promise.race([cli.exited, hangAfter(15_000)]);
      if (r === "still-running") throw new Error("CLI survived SIGKILL");
      await waitFor(() => !isPidAlive(cli.pid), 10_000);
      // The dead owner's row must be adoptable by a DIFFERENT process.
      await waitFor(() => fx.store.findOrphanable().some(o => o.id === id), 10_000);

      const log = new StructuredLogger({ level: "error", quiet: true, timestamps: false });
      const mgr = new SessionManager(fx.cfg, fx.store, undefined, log);
      managers.push(mgr);
      const recovered = await mgr.recoverAndSupervise();
      expect(recovered).toContain(id);

      // The recovered supervisor must wake from the PERSISTED plan (no help
      // from the dead process) and resume the SAME conversation exactly once.
      // Generous cap: a saturated full-suite run can delay the wake by tens
      // of seconds without violating the contract.
      await waitStoreState(id, "COMPLETED", 90_000);
      expect(fx.store.countResumeOps(id)).toBe(1);
      const opId = fx.store.getSession(id)!.resumeOpId;
      expect(opId).toBeDefined();
      const op = fx.store.resumeOp(opId!);
      expect(op).toBeDefined();
      expect(op!.command).toContain(refBefore);
      expect(fx.store.getSession(id)!.sessionRef).toBe(refBefore);
    } finally {
      for (const m of managers) { try { m.dispose(); } catch { /* best-effort */ } }
      if (savedReset === undefined) delete process.env.LIMITLESS_MOCK_RESET_SECONDS;
      else process.env.LIMITLESS_MOCK_RESET_SECONDS = savedReset;
    }
  }, 130_000);
});
