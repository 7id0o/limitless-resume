/**
 * Phase 4 release gate: MULTIPLE quota windows under real adversity.
 *
 *   fresh task → quota window 1 → daemon SIGKILL → restart → exact-session
 *   continuation 1 → quota window 2 (while ANOTHER process holds the SQLite
 *   write lock) → exact-session continuation 2 → COMPLETED
 *
 * Asserts one resume op per eligible window, the SAME provider conversation
 * id on every delivery, no duplicate children, and no dependency on the
 * supervisor having stayed alive.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Store, isPidAlive } from "../../src/persist/store.ts";
import { killTreePid } from "../../src/supervisor/treeKill.ts";
import { writeMockLauncher, testConfig, waitFor, rmRfRetry, killFixtureProcs, ensureDistBuilt } from "./helpers.ts";

const projectRoot = fileURLToPath(new URL("../..", import.meta.url));
const BIN = join(projectRoot, "bin", "limitless.mjs");
const DB_WORKER = fileURLToPath(new URL("../fixtures/dbWorker.mjs", import.meta.url));

let built = false;
beforeAll(async () => {
  await ensureDistBuilt();
  built = existsSync(BIN);
  expect(built).toBe(true);
});

interface Fixture { root: string; ws: string; cfgPath: string; statePath: string; pidFile: string }
let fx: Fixture;
let daemonPids: number[] = [];
let lockHolder: ChildProcess | undefined;

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "limitless-multiwindow-"));
  const ws = mkdtempSync(join(root, "ws-"));
  const mockBin = writeMockLauncher(ws, "codex", "quota-twice");
  const cfg = testConfig(root, "codex", mockBin);
  cfg.autoResume = true;
  cfg.resumeSafetyMarginMs = 100;
  cfg.postResetExtraDelayMs = 0; // production default 60s: this test attaches to the same math, not the wait
  cfg.retry = { ...cfg.retry, maxRetriesPerInterruption: 3, maxUsageWindows: 5 };
  cfg.logging = { ...cfg.logging, level: "debug" };
  const cfgPath = join(root, "config.json");
  const statePath = join(root, "state.db");
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  fx = { root, ws, cfgPath, statePath, pidFile: join(root, "logs", "daemon.pid") };
  daemonPids = [];
  lockHolder = undefined;
});

afterEach(async () => {
  try { lockHolder?.kill("SIGKILL"); } catch { /* gone */ }
  for (const pid of daemonPids) {
    if (!isPidAlive(pid)) continue;
    try { process.kill(pid, "SIGTERM"); } catch { /* gone */ }
    await waitFor(() => !isPidAlive(pid), 8_000).catch(() => undefined);
    if (isPidAlive(pid)) await killTreePid(pid, 3_000);
  }
  try { killFixtureProcs(fx.root); } catch { /* best effort */ }
  await rmRfRetry(fx.root);
});

function cli(args: string[], timeoutMs = 90_000): { status: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [BIN, "--config", fx.cfgPath, "--state-file", fx.statePath, ...args],
    { cwd: projectRoot, encoding: "utf8", timeout: timeoutMs });
  return { status: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

function startDaemon(): number {
  const r = cli(["daemon", "start"]);
  if (r.status !== 0) throw new Error(`daemon start failed: ${r.out}${r.err}`);
  const pid = Number(/pid (\d+)/.exec(r.out)![1]);
  daemonPids.push(pid);
  return pid;
}

function read(): Store {
  return new Store(fx.statePath);
}

/** Tolerant poll: while another process holds the write lock, even OPENING the
 * store can fail busy (schema init needs a lock). Contention is expected here;
 * the test must keep polling, not crash. */
function peek(id: string): { state?: string; usageWindow?: number; nextWakeAtMs?: number; sessionRef?: string } {
  try {
    const st = new Store(fx.statePath);
    const rec = st.getSession(id);
    st.close();
    return rec ?? {};
  } catch {
    return {};
  }
}

/** Hold the SQLite write lock in a REAL other process until released. */
async function holdWriteLock(ms: number): Promise<() => Promise<void>> {
  const releaseFile = join(fx.root, `release-${Date.now()}.lock`);
  const child = spawn(process.execPath, [DB_WORKER, "--mode", "lock-holder", "--db", fx.statePath,
    "--holdMs", String(ms), "--releaseFile", releaseFile], { cwd: projectRoot, stdio: ["ignore", "pipe", "pipe"] });
  lockHolder = child;
  let out = "";
  child.stdout!.on("data", d => { out += String(d); });
  child.stderr!.on("data", d => { out += String(d); });
  await waitFor(() => out.includes('"started":true'), 15_000);
  await new Promise(r => setTimeout(r, 300)); // txn definitely open in OS land
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    try {
      writeFileSync(releaseFile, "release");
      await waitFor(() => !isPidAlive(child.pid ?? -1) || out.includes('"done":true'), 20_000);
    } catch (e) {
      // Fixture cleanup may remove the temp tree first; the holder is killed there.
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    lockHolder = undefined;
  };
}

describe("multi-window quota recovery under restart + database contention", () => {
  it("resumes the SAME conversation once per window and completes after a crash and a held DB lock", async () => {
    const seed = read();
    const s = seed.createSession({
      provider: "codex", displayName: "mock codex", workspace: fx.ws,
      taskPrompt: "the original two-window assignment", state: "INITIALIZING",
    });
    // Phase 8: explicitly supplied provider args must survive BOTH deliveries,
    // including the one after the daemon crash/restart.
    seed.updateSession(s.id, { adapterArgs: ["--yolo", "--model", "kept-model"] });
    seed.close();

    const daemon1 = startDaemon();

    // Window 1: the fresh launch hits the mock quota.
    await waitFor(() => {
      const rec = peek(s.id);
      return rec.state === "WAITING_FOR_RESET" && (rec.usageWindow ?? 0) === 1;
    }, 40_000);
    const ref1 = peek(s.id).sessionRef;
    expect(ref1).toBeTruthy();

    // Crash the daemon mid-wait, then restart it. The wake plan must survive.
    process.kill(daemon1, "SIGKILL");
    await waitFor(() => !isPidAlive(daemon1), 15_000);
    {
      const rec = peek(s.id);
      expect(rec.state).toBe("WAITING_FOR_RESET");
      expect(rec.nextWakeAtMs).toBeGreaterThan(0);
    }
    startDaemon();

    // Continuation 1 fires and the provider reports quota window 2.
    await waitFor(() => {
      const rec = peek(s.id);
      return rec.state === "WAITING_FOR_RESET" && (rec.usageWindow ?? 0) >= 2;
    }, 60_000);

    // A DIFFERENT process now holds the write lock ACROSS window 2's
    // eligibility; it is released 6s later, while the wake is due.
    const release = await holdWriteLock(20_000);
    const timer = setTimeout(() => { void release(); }, 6_000);

    try {
      // The supervisor must survive the contention and still deliver exactly
      // one continuation for this window (degraded bookkeeping is fine; silence is not).
      await waitFor(() => peek(s.id).state === "COMPLETED", 90_000);
    } catch (e) {
      // Diagnostics on failure: what the supervisor believes + its own log.
      const st = read();
      const rec = st.getSession(s.id);
      const events = st.eventsFor(s.id, 25).map(ev => `${new Date(ev.atMs).toISOString()} ${ev.kind}: ${ev.summary}`).join(" | ");
      const audit = st.tailAudit(40).map(a => `${new Date(a.atMs).toISOString()} ${a.action}: ${a.detail}`).join(" | ");
      st.close();
      let tail = "";
      try {
        const full = (await import("node:fs")).readFileSync(join(fx.root, "logs", "daemon.log"), "utf8");
        tail = full.split("\n").filter(l => /heartbeat|persist|wake|busy|degrad|resume|schedul/i.test(l)).slice(-40).join("\n");
      } catch { /* none */ }
      console.error("[multi-window diagnostics] state=", rec?.state, "usageWindow=", rec?.usageWindow, "resumeCount=", rec?.resumeCount, "ops=", rec?.resumeOpState, "nextWakeAtMs=", rec?.nextWakeAtMs, "now=", Date.now(), "lastError=", rec?.lastError, "\nevents:", events, "\naudit:", audit, "\ndaemon:", tail);
      throw e;
    } finally {
      clearTimeout(timer);
      await release();
    }

    const final = read();
    const rec = final.getSession(s.id)!;
    expect(rec.state).toBe("COMPLETED");
    expect(rec.resumeCount).toBe(2);
    expect(rec.usageWindow).toBe(2);
    expect(rec.sessionRef).toBe(ref1); // ONE conversation across both deliveries
    expect(final.countResumeOps(s.id)).toBe(2); // exactly one op per window
    final.close();
    const received = JSON.parse((await import("node:fs")).readFileSync(join(fx.ws, ".limitless-received-args.json"), "utf8")) as { argv: string[]; resumes: boolean };
    expect(received.resumes).toBe(true);
    expect(received.argv).toContain("--yolo");
    expect(received.argv).toContain("kept-model");
  }, 240_000);
});
