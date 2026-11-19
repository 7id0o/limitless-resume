/**
 * Phase 2 cross-process regressions: daemon process identity.
 *
 * These involve REAL OS processes:
 *   - the daemon is a detached `node bin/limitless.mjs daemon run-internal`
 *   - an unrelated live process stands in for a RECYCLED PID
 * A stale pid file must never make `status` lie, must never block a start, and
 * must never cost an unrelated process its life.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { hostname } from "node:os";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isPidAlive } from "../../src/persist/store.ts";
import { killTreePid } from "../../src/supervisor/treeKill.ts";
import { readPidFile, queryProcessStartMs, DAEMON_HEARTBEAT_STALE_MS } from "../../src/daemon/processIdentity.ts";
import { writeMockLauncher, testConfig, waitFor, rmRfRetry, killFixtureProcs, ensureDistBuilt } from "./helpers.ts";

const projectRoot = fileURLToPath(new URL("../..", import.meta.url));
const BIN = join(projectRoot, "bin", "limitless.mjs");

let built = false;
beforeAll(async () => {
  await ensureDistBuilt();
  built = existsSync(BIN);
  expect(built).toBe(true);
});

interface Fixture { root: string; cfgPath: string; statePath: string; pidFile: string }
let fx: Fixture;
let extraPids: number[] = [];

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "limitless-daemon-id-"));
  const ws = mkdtempSync(join(root, "ws-"));
  const mockBin = writeMockLauncher(ws, "codex", "echo-task");
  const cfg = testConfig(root, "codex", mockBin);
  const cfgPath = join(root, "config.json");
  const statePath = join(root, "state.db");
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  fx = { root, cfgPath, statePath, pidFile: join(root, "logs", "daemon.pid") };
  extraPids = [];
});

afterEach(async () => {
  const read = readPidFile(fx.pidFile);
  if (read.kind === "record" && isPidAlive(read.record.pid)) {
    try { process.kill(read.record.pid, "SIGTERM"); } catch { /* gone */ }
    await waitFor(() => !isPidAlive(read.record.pid), 8_000).catch(() => undefined);
    if (isPidAlive(read.record.pid)) await killTreePid(read.record.pid, 3_000);
  }
  for (const pid of extraPids) {
    try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  }
  try { killFixtureProcs(fx.root); } catch { /* best effort */ }
  await rmRfRetry(fx.root);
});

function cli(args: string[], timeoutMs = 60_000): { status: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [BIN, "--config", fx.cfgPath, "--state-file", fx.statePath, ...args],
    { cwd: projectRoot, encoding: "utf8", timeout: timeoutMs });
  return { status: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

function spawnUnrelated(): number {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "unrelated-bystander"],
    { cwd: projectRoot, stdio: "ignore", detached: true });
  child.unref();
  extraPids.push(child.pid!);
  return child.pid!;
}

function plantRecord(over: { pid: number; startMs?: number; updatedAtMs?: number }): void {
  mkdirSync(dirname(fx.pidFile), { recursive: true });
  writeFileSync(fx.pidFile, JSON.stringify({
    v: 1, pid: over.pid, startMs: over.startMs ?? 0, instanceId: "planted",
    host: hostname(), phase: "running", updatedAtMs: over.updatedAtMs ?? Date.now(),
  }, null, 2));
}

describe("daemon process identity (Phase 2, cross-process)", () => {
  it("start → verified status → stop; the pid file carries a real start token", async () => {
    const start = cli(["daemon", "start"]);
    expect(start.status).toBe(0);
    expect(start.out).toMatch(/started and ready \(pid \d+\)/);
    const pid = Number(/pid (\d+)/.exec(start.out)![1]);
    expect(isPidAlive(pid)).toBe(true);

    const read = readPidFile(fx.pidFile);
    expect(read.kind).toBe("record");
    if (read.kind === "record") {
      expect(read.record.pid).toBe(pid);
      expect(read.record.phase).toBe("running");
      const osStart = queryProcessStartMs(pid);
      expect(osStart).toBeDefined();
      expect(Math.abs(read.record.startMs - osStart!)).toBeLessThanOrEqual(2_000);
    }

    const status = cli(["daemon", "status"]);
    expect(status.status).toBe(0);
    expect(status.out).toMatch(/RUNNING \(pid \d+, identity verified by start-time\)/);

    const idempotent = cli(["daemon", "start"]);
    expect(idempotent.status).toBe(0);
    expect(idempotent.out).toMatch(/already running/i);

    const stop = cli(["daemon", "stop"]);
    expect(stop.status).toBe(0);
    expect(stop.out).toMatch(/daemon stopped/);
    await waitFor(() => !isPidAlive(pid), 10_000);
    expect(readPidFile(fx.pidFile).kind).toBe("missing");
  }, 120_000);

  it("a RECYCLED pid never reports running, never blocks a start, and is never killed", async () => {
    const bystander = spawnUnrelated();
    // A stale record: the pid is alive, but it started long AFTER the record's token.
    plantRecord({ pid: bystander, startMs: Date.now() - 3_600_000 });

    const status = cli(["daemon", "status"]);
    expect(status.status).toBe(0);
    expect(status.out).toMatch(/not running/i);
    expect(status.out).toMatch(/recycled/i);
    expect(isPidAlive(bystander)).toBe(true); // status removed the file, not the process
    expect(readPidFile(fx.pidFile).kind).toBe("missing");

    const stop = cli(["daemon", "stop"]);
    expect(stop.status).toBe(0);
    expect(stop.out).toMatch(/not running/i);
    expect(isPidAlive(bystander)).toBe(true);

    // And a real start is not blocked by the stale record.
    const start = cli(["daemon", "start"]);
    expect(start.status).toBe(0);
    expect(start.out).toMatch(/started and ready/);
    expect(isPidAlive(bystander)).toBe(true);
    cli(["daemon", "stop"]);
  }, 120_000);

  it("an UNVERIFIABLE live pid blocks a second daemon instead of racing it", async () => {
    const bystander = spawnUnrelated();
    plantRecord({ pid: bystander, startMs: 0, updatedAtMs: Date.now() - DAEMON_HEARTBEAT_STALE_MS - 5_000 });

    const status = cli(["daemon", "status"]);
    expect(status.out).toMatch(/NOT RUNNING/);
    expect(status.out).toMatch(/unverified/i);

    const start = cli(["daemon", "start"]);
    expect(start.status).toBe(0);
    expect(start.out).toMatch(/refusing to start a second daemon/i);
    expect(isPidAlive(bystander)).toBe(true);

    const stop = cli(["daemon", "stop"]);
    expect(stop.out).toMatch(/not running/i);
    expect(isPidAlive(bystander)).toBe(true);
  }, 120_000);

  it("concurrent starts elect exactly ONE daemon", async () => {
    const run = () => new Promise<{ status: number | null; out: string }>(resolve => {
      const c = spawn(process.execPath, [BIN, "--config", fx.cfgPath, "--state-file", fx.statePath, "daemon", "start"],
        { cwd: projectRoot, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      c.stdout.on("data", d => { out += String(d); });
      c.stderr.on("data", d => { out += String(d); });
      c.on("close", status => resolve({ status, out }));
    });

    const results = await Promise.all([run(), run(), run(), run()]);
    for (const r of results) expect(r.status).toBe(0);

    const pids = new Set<number>();
    for (const r of results) {
      const m = /pid (\d+)/.exec(r.out);
      if (m) pids.add(Number(m[1]));
    }
    expect(pids.size).toBe(1);
    const [pid] = [...pids];
    expect(isPidAlive(pid!)).toBe(true);

    const status = cli(["daemon", "status"]);
    expect(status.out).toMatch(new RegExp(`RUNNING \\(pid ${pid}`));

    cli(["daemon", "stop"]);
    await waitFor(() => !isPidAlive(pid!), 10_000);
  }, 150_000);

  it("recovers from a corrupt pid file instead of being wedged by it", async () => {
    mkdirSync(dirname(fx.pidFile), { recursive: true });
    writeFileSync(fx.pidFile, "{ this is not json");
    const status = cli(["daemon", "status"]);
    expect(status.status).toBe(0);
    expect(status.out).toMatch(/not running/i);
    expect(status.out).toMatch(/corrupt/i);

    const start = cli(["daemon", "start"]);
    expect(start.status).toBe(0);
    expect(start.out).toMatch(/started and ready/);
    cli(["daemon", "stop"]);
  }, 120_000);

  it("keeps the durable wake schedule across a stop/start cycle (no duplicate agents)", async () => {
    // Seed a waiting session with a future wake; the daemon must persist and
    // restore that plan rather than spawning another continuation.
    const { Store } = await import("../../src/persist/store.ts");
    const store = new Store(fx.statePath);
    const s = store.createSession({
      provider: "codex", displayName: "mock codex", workspace: fx.root,
      taskPrompt: "careful restart", state: "WAITING_FOR_RESET",
    });
    const wakeAt = Date.now() + 120_000;
    store.updateSession(s.id, { sessionRef: "sess_restart_identity", nextWakeAtMs: wakeAt });
    store.close();

    const start1 = cli(["daemon", "start"]);
    expect(start1.status).toBe(0);
    const pid1 = Number(/pid (\d+)/.exec(start1.out)![1]);
    const verify = () => {
      const s2 = new Store(fx.statePath);
      const r = s2.getSession(s.id)!;
      s2.close();
      return r;
    };
    await waitFor(() => verify().nextWakeAtMs === wakeAt, 15_000);

    const stop = cli(["daemon", "stop"]);
    expect(stop.status).toBe(0);
    await waitFor(() => !isPidAlive(pid1), 10_000);
    expect(verify().state).toBe("WAITING_FOR_RESET");
    expect(verify().nextWakeAtMs).toBe(wakeAt);

    const start2 = cli(["daemon", "start"]);
    expect(start2.status).toBe(0);
    const pid2 = Number(/pid (\d+)/.exec(start2.out)![1]);
    expect(pid2).not.toBe(pid1);
    await waitFor(() => verify().state === "WAITING_FOR_RESET", 15_000);
    expect(verify().nextWakeAtMs).toBe(wakeAt);
    // No continuation was delivered during either startup.
    const s3 = new Store(fx.statePath);
    expect(s3.countResumeOps(s.id)).toBe(0);
    s3.close();
    cli(["daemon", "stop"]);
  }, 150_000);
});
