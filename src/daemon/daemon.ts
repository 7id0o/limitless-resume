import { spawn as nodeSpawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, resolve } from "node:path";
import { isPidAlive } from "../persist/store.ts";
import { loadOrCreateStore } from "../cli/bootstrap.ts";
import { SessionManager } from "../supervisor/manager.ts";
import { RealClock } from "../core/clock.ts";
import { StructuredLogger } from "../logging/logger.ts";
import type { AppConfig } from "../config/config.ts";
import { resolveHome } from "../config/config.ts";
import {
  DAEMON_HEARTBEAT_MS,
  classifyDaemonRecord,
  looksLikeLimitlessDaemon,
  makeDaemonRecord,
  pidFilePath,
  queryProcessCommandLine,
  queryProcessStartMs,
  readPidFile,
  removePidFileIfOwned,
  writeDaemonRecord,
} from "./processIdentity.ts";
import {
  clearStopRequest,
  isManualStopForThisBoot,
  markLastExitNotified,
  readLastExit,
  readStopRequest,
  writeLastExit,
  writeStopRequest,
} from "./lifecycleState.ts";

/**
 * Background supervisor lifecycle (spec Phase 3):
 *   limitless daemon start / stop / restart / status
 *
 * The daemon is a separate OS process that (a) restores every persisted
 * session whose owner is provably gone (restart recovery), and (b) keeps them
 * supervised until their wake timers fire. Exactly one owner per session is
 * enforced by store claimSession() regardless of how many processes exist.
 *
 * Process identity (release hardening Phase 2): the pid file is a fenced
 * record (pid + start time + instance id + heartbeat), verified before it is
 * trusted. A recycled PID is detected and ignored, and a live process that
 * cannot be proven to be the daemon is never terminated.
 */

export function daemonPidFile(config: AppConfig): string {
  return pidFilePath(resolveHome(config.background.logDir.replace(/\/$/, "")));
}

export type DaemonStatus =
  | { running: true; pid: number; verifiedBy: "start-time" | "heartbeat"; ready: boolean }
  | { running: false; detail?: string; blockedPid?: number };

/** Verify the pid file. Anything unproven is NOT reported as running. */
export function daemonStatus(config: AppConfig): DaemonStatus {
  const file = daemonPidFile(config);
  const read = readPidFile(file);
  const now = Date.now();

  if (read.kind === "missing") return { running: false };
  if (read.kind === "corrupt") {
    // A truncated/foreign file cannot belong to a healthy daemon; a daemon
    // rewrites its record atomically (tmp+rename), so this is never our own
    // live write. Remove it rather than block every future start.
    try { rmSync(file); } catch { /* ignore */ }
    return { running: false, detail: `ignored corrupt pid file (${read.detail})` };
  }
  if (read.kind === "legacy") {
    if (!isPidAlive(read.pid)) {
      try { rmSync(file); } catch { /* ignore */ }
      return { running: false, detail: `removed stale legacy pid file (pid ${read.pid} is gone)` };
    }
    // One-time adoption from <= 0.1.1: only if the live process is provably a
    // LIMITLESS daemon. A recycled unrelated PID is removed, never adopted.
    const cmd = queryProcessCommandLine(read.pid);
    if (looksLikeLimitlessDaemon(cmd)) {
      const startMs = queryProcessStartMs(read.pid) ?? 0;
      const adopted = makeDaemonRecord({ pid: read.pid, startMs, instanceId: `legacy-${read.pid}`, phase: "running" });
      try { writeDaemonRecord(file, adopted); } catch { /* status can still answer */ }
      return startMs > 0
        ? { running: true, pid: read.pid, verifiedBy: "start-time", ready: true }
        : { running: true, pid: read.pid, verifiedBy: "heartbeat", ready: true };
    }
    try { rmSync(file); } catch { /* ignore */ }
    return { running: false, detail: `removed stale legacy pid file: pid ${read.pid} is an unrelated live process` };
  }

  const rec = read.record;
  const verdict = classifyDaemonRecord(rec, {
    now,
    host: hostname(),
    alive: isPidAlive(rec.pid),
    startMs: queryProcessStartMs(rec.pid),
  });

  if (verdict.verdict === "running") {
    return { running: true, pid: rec.pid, verifiedBy: verdict.verifiedBy, ready: verdict.ready };
  }
  if (verdict.verdict === "stale") {
    removePidFileIfOwned(file, { pid: rec.pid, startMs: rec.startMs, instanceId: rec.instanceId });
    return { running: false, detail: verdict.detail };
  }
  // "unverified"/"other-host": never claim it is running, never kill it, and
  // never start a competitor that could duplicate live agents.
  return { running: false, blockedPid: rec.pid, detail: verdict.detail };
}

/* ---------------------------------------------------------------- starting */

const START_LOCK_WAIT_MS = 5_000;
const START_READY_TIMEOUT_MS = 30_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

interface StartLock { release: () => void }

/** Serialize concurrent `daemon start` calls across processes. */
function acquireStartLock(file: string): StartLock | undefined {
  const lockPath = `${file}.lock`;
  const deadline = Date.now() + START_LOCK_WAIT_MS;
  mkdirSync(dirname(lockPath), { recursive: true });
  while (true) {
    try {
      const fd = openSync(lockPath, "wx");
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      closeSync(fd);
      return {
        release: () => { try { rmSync(lockPath); } catch { /* already gone */ } },
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let holderPid = 0;
      let ageMs = 0;
      try {
        const raw = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: number; at?: number };
        holderPid = Number(raw.pid ?? 0);
        ageMs = Date.now() - Number(raw.at ?? 0);
      } catch {
        ageMs = Number.POSITIVE_INFINITY; // unreadable lock = dead writer
      }
      if ((!holderPid || !isPidAlive(holderPid)) || ageMs > 30_000) {
        try { rmSync(lockPath); } catch { /* raced */ }
        continue;
      }
      if (Date.now() > deadline) return undefined; // another start is genuinely in progress
      sleepSync(100);
    }
  }
}

export type StartResult =
  | { pid: number; logFile: string; ready: boolean; detail?: string }
  | { alreadyRunning: true; pid: number; detail?: string };

/**
 * Start the daemon if not already running. Idempotent and race-safe: a lock
 * serializes concurrent starts, and readiness is verified from the child's own
 * identity record before success is reported.
 */
export function startDaemon(
  config: AppConfig,
  opts: { configPath?: string; stateFile?: string; bin?: string; readyTimeoutMs?: number } = {}
): StartResult {
  const pidFile = daemonPidFile(config);
  const before = daemonStatus(config);
  if (before.running) return { alreadyRunning: true, pid: before.pid, detail: `daemon already running (pid ${before.pid})` };
  if (before.blockedPid) {
    return {
      alreadyRunning: true,
      pid: before.blockedPid,
      detail: `refusing to start a second daemon: ${before.detail}. Verify the process, then stop it manually.`,
    };
  }

  const lock = acquireStartLock(pidFile);
  if (!lock) {
    const st = daemonStatus(config);
    if (st.running) return { alreadyRunning: true, pid: st.pid };
    throw new Error("another `limitless daemon start` is still in progress; retry in a moment");
  }

  try {
    // Re-check under the lock: the previous holder may have started it.
    const again = daemonStatus(config);
    if (again.running) return { alreadyRunning: true, pid: again.pid };
    if (again.blockedPid) {
      return { alreadyRunning: true, pid: again.blockedPid, detail: `refusing to start a second daemon: ${again.detail}` };
    }

    // An explicit start is the user's override of an earlier manual stop.
    // Without this, a guardian launched at the next logon would keep honoring
    // a stale same-boot stop marker after the user deliberately restarted.
    clearStopRequest(resolveHome(config.background.logDir.replace(/\/$/, "")));

    const logDir = resolveHome(config.background.logDir.replace(/\/$/, ""));
    mkdirSync(logDir, { recursive: true }); // fresh configs have no log dir yet
    const logFile = `${logDir}/daemon.log`;
    const bin = opts.bin ?? process.argv[1] ?? resolve("bin/limitless.mjs");
    const args: string[] = ["daemon", "run-internal"];
    if (opts.configPath) args.push("--config", resolve(opts.configPath));
    if (opts.stateFile) args.push("--state-file", resolve(opts.stateFile));
    const out = openSync(logFile, "a");
    const child = nodeSpawn(process.execPath, [bin, ...args], {
      detached: true,
      stdio: ["ignore", out, out],
      env: process.env,
      shell: false,
      windowsHide: true,
    });
    child.unref();
    closeSync(out);
    if (!child.pid) return { pid: 0, logFile, ready: false, detail: "failed to spawn the daemon process" };

    const timeoutMs = opts.readyTimeoutMs ?? START_READY_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const cur = readPidFile(pidFile);
      // Readiness is the child's own observable lifecycle: it writes this pid
      // record and flips it to "running" after recovery + the control plane are
      // up. Do NOT synchronously probe OS start time in this loop: a slow
      // PowerShell probe can consume the whole readiness window and make a
      // healthy daemon look like a failed start (the parent then leaves a live
      // daemon holding the DB). Identity is verified by `daemon status`/`stop`.
      if (
        cur.kind === "record" && cur.record.pid === child.pid &&
        cur.record.phase === "running" && isPidAlive(child.pid)
      ) {
        return { pid: child.pid, logFile, ready: true };
      }
      if (!isPidAlive(child.pid)) {
        return {
          pid: child.pid,
          logFile,
          ready: false,
          detail: `daemon exited during startup; see ${logFile}${tailLog(logFile)}`,
        };
      }
      sleepSync(100);
    }
    // Alive but not ready: report honestly instead of claiming success.
    return {
      pid: child.pid,
      logFile,
      ready: false,
      detail: `daemon process ${child.pid} is alive but did not report ready within ${timeoutMs}ms; check ${logFile}`,
    };
  } finally {
    lock.release();
  }
}

function tailLog(file: string, chars = 600): string {
  try {
    const text = readFileSync(file, "utf8");
    return text ? `\n--- last daemon output ---\n${text.slice(-chars)}` : "";
  } catch { return ""; }
}

/* ----------------------------------------------------------------- stopping */

/**
 * Stop the daemon, but ONLY after its identity is verified. A stale pid file
 * pointing at an unrelated process must never cost that process its life.
 */
export async function stopDaemon(config: AppConfig): Promise<{ stopped: boolean; pid?: number; detail?: string }> {
  const file = daemonPidFile(config);
  const st = daemonStatus(config);
  if (!st.running) return { stopped: false, detail: st.detail ?? "daemon is not running" };
  // Capture the verified identity NOW: the file may be rewritten while we wait.
  const before = readPidFile(file);
  const verified = before.kind === "record" ? before.record : undefined;
  const logDir = resolveHome(config.background.logDir.replace(/\/$/, ""));

  // Record intent BEFORE signalling. The guardian checks this marker first, so
  // there is no window in which it can mistake a user's stop for a crash and
  // resurrect the daemon.
  writeStopRequest(logDir, { pid: st.pid, instanceId: verified?.instanceId });

  try {
    process.kill(st.pid, "SIGTERM");
  } catch { /* already gone */ }

  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (!isPidAlive(st.pid)) break;
    await new Promise(r => setTimeout(r, 100));
  }

  if (isPidAlive(st.pid)) {
    // Re-verify immediately before a forceful kill from the RECORD we already
    // verified (pid + instance + start token), NOT another OS probe: a slow
    // probe here would make stop refuse to stop its own daemon and leave the
    // state DB locked. A successor rewrites instanceId/startMs, so this still
    // cannot kill a process that took over the pid file.
    const cur = readPidFile(file);
    const stillOurs = cur.kind === "record" && verified !== undefined &&
      cur.record.pid === st.pid &&
      cur.record.instanceId === verified.instanceId &&
      cur.record.startMs === verified.startMs;
    if (!stillOurs) {
      return { stopped: false, pid: st.pid, detail: "daemon identity changed during shutdown; refusing to kill an unverified process" };
    }
    try { process.kill(st.pid, "SIGKILL"); } catch { /* gone */ }
  }

  const removed = removePidFileIfOwned(file, {
    pid: st.pid,
    startMs: verified?.pid === st.pid ? verified.startMs : undefined,
    instanceId: verified?.pid === st.pid ? verified.instanceId : undefined,
  });
  if (!isPidAlive(st.pid)) {
    writeLastExit(logDir, {
      atMs: Date.now(),
      reason: "manual-stop",
      unexpected: false,
      pid: st.pid,
      instanceId: verified?.instanceId,
      detail: "stopped by explicit user request; wake times remain persisted",
    });
  }
  return {
    stopped: true,
    pid: st.pid,
    detail: removed ? undefined : "daemon stopped; pid file was already replaced or removed",
  };
}

/**
 * Daemon body (runs inside the detached child): restore orphaned sessions and
 * keep periodic orphan re-scans so nothing waits without an owner.
 */
export async function runDaemonInternal(config: AppConfig, log: StructuredLogger, stateFile: string, opts: { configPath?: string } = {}): Promise<void> {
  const pidFile = daemonPidFile(config);
  const identity = makeDaemonRecord({ phase: "starting" });
  writeDaemonRecord(pidFile, identity);
  console.error(`[daemon] pid ${process.pid} starting; state db: ${stateFile}; identity ${identity.instanceId}`);

  const store = loadOrCreateStore(stateFile);
  const manager = new SessionManager(config, store, new RealClock(), log);
  // Readiness means: identity claimed + store open. Recovery continues below;
  // `daemon start` waits only for this record, not for every session restore.
  writeDaemonRecord(pidFile, { ...identity, phase: "running" });

  // Surface a guardian-observed crash exactly once, in the durable audit trail
  // the desktop UI already reads. This never restarts a historical task; the
  // normal recovery pass below still applies every eligibility rule.
  const priorExit = readLastExit(resolveHome(config.background.logDir.replace(/\/$/, "")));
  if (priorExit && priorExit.unexpected && !priorExit.notifiedAtMs) {
    const detail = `supervisor recovered after ${priorExit.reason === "host-restart" ? "a Windows restart" : "an unexpected daemon exit"} (previous pid ${priorExit.pid ?? "unknown"}, ${new Date(priorExit.atMs).toISOString()}); persisted schedules and conversation ids were left intact`;
    try { store.audit("supervisor-recovered", detail); } catch { /* audit must never block supervision */ }
    log.warn("supervisor recovered after unexpected exit", { previousPid: priorExit.pid, reason: priorExit.reason, atMs: priorExit.atMs });
    try { markLastExitNotified(resolveHome(config.background.logDir.replace(/\/$/, ""))); } catch { /* advisory */ }
  }

  const recovered = await (manager as unknown as { recoverAndSupervise(): Promise<string[]> }).recoverAndSupervise();
  console.error(`[daemon] restored ${recovered.length} orphaned session(s)${recovered.length ? `: ${recovered.map(r => r.slice(0, 8)).join(", ")}` : ""}`);
  // Control plane: hosted HERE so the UI is a viewer over the ONE authoritative
  // supervisor (never its own backend). Failure never kills supervision.
  try {
    const { startDaemonControlPlane } = await import("../ui/daemonControl.ts");
    const cp = await startDaemonControlPlane(config, store, manager, log, opts.configPath);
    if (cp) {
      process.on("exit", () => { void cp.close().catch(() => { /* best effort */ }); });
      console.error(`[daemon] control plane up (loopback port ${cp.port}); UI can attach with limitless ui`);
    }
  } catch (e) {
    console.error(`[daemon] control plane unavailable (supervision continues): ${e instanceof Error ? e.message : String(e)}`);
  }

  // Heartbeat: refresh OUR record only. If another process replaced the file,
  // stop writing instead of clobbering the new owner.
  const beat = setInterval(() => {
    const cur = readPidFile(pidFile);
    if (cur.kind !== "record" || cur.record.instanceId !== identity.instanceId || cur.record.pid !== process.pid) {
      clearInterval(beat);
      console.error("[daemon] pid file replaced by another process; heartbeat stopped (supervision continues)");
      return;
    }
    try { writeDaemonRecord(pidFile, cur.record); } catch { /* transient */ }
  }, DAEMON_HEARTBEAT_MS);
  beat.unref();

  // NOTE: intentionally NOT unref'd — this timer keeps the daemon process
  // alive between scans (unref'd, the empty event loop would self-exit).
  const iv = setInterval(() => {
    void (manager as unknown as { rescanOrphans(): Promise<string[]> }).rescanOrphans().then(ids => {
      if (ids.length > 0) console.error(`[daemon] adopted ${ids.length} newly orphaned session(s)`);
    }).catch(() => { /* scan errors are logged by the manager */ });
  }, 30_000);

  let shuttingDown = false;
  const shutdown = (sig: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`[daemon] ${sig}: stopping supervision (all wake times remain persisted)`);
    clearInterval(iv);
    clearInterval(beat);
    try { manager.dispose(); } catch { /* noop */ }
    try { store.close(); } catch { /* noop */ }
    removePidFileIfOwned(pidFile, { pid: process.pid, startMs: identity.startMs, instanceId: identity.instanceId });
    const dir = resolveHome(config.background.logDir.replace(/\/$/, ""));
    const stop = readStopRequest(dir);
    const manual = !!stop && stop.bootId && isManualStopForThisBoot(dir) &&
      (stop.pid === undefined || stop.pid === process.pid) &&
      (stop.instanceId === undefined || stop.instanceId === identity.instanceId);
    try {
      writeLastExit(dir, {
        atMs: Date.now(),
        reason: manual ? "manual-stop" : "shutdown-signal",
        unexpected: false,
        pid: process.pid,
        instanceId: identity.instanceId,
        detail: manual
          ? "stopped by explicit user request; wake times remain persisted"
          : `${sig} stopped supervision; wake times remain persisted`,
      });
    } catch { /* exit record is advisory */ }
    process.exit(0);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  // Heartbeat note in the log file; unref'd — lifecycle is owned by the iv above.
  const report = setInterval(() => {
    try {
      const rows = store.findSessions();
      const active = rows.filter(s => s.state === "WAITING_FOR_RESET" || s.state === "RUNNING" || s.state === "RESUMING" || s.state === "CHECKING_AVAILABILITY");
      console.error(`[daemon] supervised=${active.length} total=${rows.length}`);
    } catch { /* closed during shutdown */ }
  }, 120_000);
  report.unref();
}
