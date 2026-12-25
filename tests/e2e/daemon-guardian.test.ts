/**
 * Cross-process lifecycle: the per-user guardian must restart a daemon that
 * exits unexpectedly, must not create a second daemon, and must treat an
 * explicit manual stop as final for the current boot.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isPidAlive } from "../../src/persist/store.ts";
import { readPidFile, DAEMON_HEARTBEAT_STALE_MS } from "../../src/daemon/processIdentity.ts";
import { guardianStatus } from "../../src/daemon/guardian.ts";
import { readLastExit } from "../../src/daemon/lifecycleState.ts";
import { writeMockLauncher, testConfig, waitFor, rmRfRetry, killFixtureProcs, ensureDistBuilt } from "./helpers.ts";
import type { AppConfig } from "../../src/config/config.ts";

const projectRoot = fileURLToPath(new URL("../..", import.meta.url));
const BIN = join(projectRoot, "bin", "limitless.mjs");

let built = false;
beforeAll(async () => {
  await ensureDistBuilt();
  built = existsSync(BIN);
  expect(built).toBe(true);
});

let root = "";
let cfg: AppConfig;
let cfgPath = "";
let statePath = "";
let pidFile = "";
let guardian: ChildProcess | undefined;
let guardianOut = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "limitless-guardian-"));
  const ws = mkdtempSync(join(root, "ws-"));
  const mockBin = writeMockLauncher(ws, "codex", "echo-task");
  cfg = testConfig(root, "codex", mockBin);
  cfgPath = join(root, "config.json");
  statePath = join(root, "state.db");
  pidFile = join(root, "logs", "daemon.pid");
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  guardianOut = "";
});

afterEach(async () => {
  // Kill the guardian first so it cannot resurrect the daemon during cleanup.
  if (guardian && guardian.pid && isPidAlive(guardian.pid)) {
    try { process.kill(guardian.pid, "SIGKILL"); } catch { /* gone */ }
  }
  guardian = undefined;
  const rec = readPidFile(pidFile);
  if (rec.kind === "record" && isPidAlive(rec.pid)) {
    try { process.kill(rec.pid, "SIGKILL"); } catch { /* gone */ }
  }
  try { killFixtureProcs(root); } catch { /* best effort */ }
  await rmRfRetry(root);
});

function startGuardianProcess(): ChildProcess {
  const child = spawn(process.execPath, [BIN, "--config", cfgPath, "--state-file", statePath, "daemon", "guardian"], {
    cwd: projectRoot,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stdout?.on("data", d => { guardianOut += String(d); });
  child.stderr?.on("data", d => { guardianOut += String(d); });
  return child;
}

function cli(args: string[]): { status: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [BIN, "--config", cfgPath, "--state-file", statePath, ...args],
    { cwd: projectRoot, encoding: "utf8", timeout: 90_000 });
  return { status: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

describe("per-user guardian (real processes)", () => {
  it("starts one daemon, restarts after SIGKILL, then honors a manual stop", async () => {
    guardian = startGuardianProcess();
    expect(guardian.pid).toBeTypeOf("number");

    await waitFor(() => {
      const r = readPidFile(pidFile);
      return r.kind === "record" && r.record.phase === "running";
    }, 45_000);
    const first = readPidFile(pidFile);
    expect(first.kind).toBe("record");
    if (first.kind !== "record") throw new Error("daemon record missing");
    const firstPid = first.record.pid;
    const firstInstance = first.record.instanceId;

    await waitFor(() => guardianStatus(cfg).running, 30_000);
    // The guardian may still be finishing its first start loop on a loaded
    // machine, so wait for the verified phase instead of sampling it once.
    await waitFor(() => guardianStatus(cfg).health?.phase === "protected", 60_000);
    expect(guardianStatus(cfg).health?.phase).toBe("protected");

    // Crash, not a graceful stop: no stop marker and no exit record.
    process.kill(firstPid, "SIGKILL");
    await waitFor(() => !isPidAlive(firstPid), 20_000);

    await waitFor(() => {
      const r = readPidFile(pidFile);
      return r.kind === "record" && r.record.pid !== firstPid && r.record.phase === "running" && isPidAlive(r.record.pid);
    }, 60_000);
    const second = readPidFile(pidFile);
    if (second.kind !== "record") throw new Error("replacement daemon record missing");
    expect(second.record.instanceId).not.toBe(firstInstance);

    await waitFor(() => {
      const h = guardianStatus(cfg).health;
      return !!h && h.phase === "protected" && h.restarts >= 1 && h.daemonPid === second.record.pid;
    }, 20_000);

    const crash = readLastExit(join(root, "logs"));
    expect(crash).toMatchObject({ reason: "unexpected-exit", unexpected: true, pid: firstPid, instanceId: firstInstance });

    // Exactly one daemon is recorded, and the old pid is gone.
    expect(isPidAlive(firstPid)).toBe(false);
    expect(isPidAlive(second.record.pid)).toBe(true);

    const status = cli(["daemon", "status"]);
    expect(status.status).toBe(0);
    expect(status.out).toMatch(new RegExp(`daemon: RUNNING \\(pid ${second.record.pid}`));
    expect(status.out).toMatch(/guardian: RUNNING/);

    // Manual stop must win: the marker is written before the signal, and the
    // guardian exits instead of resurrecting the daemon.
    const stop = cli(["daemon", "stop"]);
    expect(stop.status).toBe(0);
    expect(stop.out).toMatch(/daemon stopped/);
    await waitFor(() => !isPidAlive(second.record.pid), 15_000);
    await waitFor(() => !guardianStatus(cfg).running, 15_000);
    await new Promise(r => setTimeout(r, 3_000));
    expect(readPidFile(pidFile).kind).toBe("missing");
    expect(readLastExit(join(root, "logs"))?.reason).toBe("manual-stop");

    expect(guardianOut).toMatch(/recorded unexpected exit|daemon ready|manual stop/i);
  }, 240_000);

  it("refuses to start a competitor while an unverified live pid owns the record", async () => {
    // A live unrelated process with a record whose start token is stale must
    // block automatic recovery (never kill it, never race it).
    const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    await new Promise(r => setTimeout(r, 250));
    mkdirSync(join(root, "logs"), { recursive: true });
    // startMs=0 + a stale heartbeat is LIVE but unverifiable: the identity
    // rules must refuse to start a competitor, not reap the process.
    writeFileSync(pidFile, JSON.stringify({
      v: 1, pid: bystander.pid, startMs: 0,
      instanceId: "unverifiable", host: hostname(), phase: "running",
      updatedAtMs: Date.now() - DAEMON_HEARTBEAT_STALE_MS - 5_000,
    }));

    guardian = startGuardianProcess();
    await waitFor(() => guardianStatus(cfg).health?.phase === "blocked", 30_000);
    await new Promise(r => setTimeout(r, 4_000));
    expect(isPidAlive(bystander.pid!)).toBe(true);
    const stillUnverified = readPidFile(pidFile);
    expect(stillUnverified.kind === "record" ? stillUnverified.record.instanceId : undefined).toBe("unverifiable");
    expect(guardianStatus(cfg).health?.daemonPid).toBeUndefined();
    try { process.kill(bystander.pid!, "SIGKILL"); } catch { /* gone */ }
  }, 90_000);
});
