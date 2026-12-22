import { spawn as nodeSpawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, resolve } from "node:path";
import { isPidAlive } from "../persist/store.ts";
import type { AppConfig } from "../config/config.ts";
import { resolveHome } from "../config/config.ts";
import { daemonPidFile, daemonStatus, startDaemon } from "./daemon.ts";
import { ownProcessStartMs, queryProcessStartMs, readPidFile, START_TIME_TOLERANCE_MS } from "./processIdentity.ts";
import {
  clearStopRequest,
  currentBootId,
  isManualStopForThisBoot,
  lifecyclePaths,
  readGuardianHealth,
  readLastExit,
  readStopRequest,
  writeGuardianHealth,
  writeLastExit,
  type GuardianHealth,
  type GuardianPidRecord,
} from "./lifecycleState.ts";

/**
 * Per-user supervisor guardian.
 *
 * Windows does not let this non-elevated install create a scheduled task, so
 * the opt-in login entry runs THIS process from the user's Startup folder. It
 * (a) starts the daemon after logon, and (b) restarts it only after an
 * unexpected exit. A same-boot manual stop is recorded first and always wins;
 * a previous boot's stop marker is ignored so eligible schedules recover.
 *
 * The guardian is not a second supervisor: it never opens the store or claims
 * sessions. All recovery/claim logic remains inside the daemon, so the existing
 * pid fencing and session ownership rules still guarantee one daemon and one
 * agent per conversation.
 */

export const GUARDIAN_INTERVAL_MS = 2_000;
export const GUARDIAN_HEARTBEAT_STALE_MS = GUARDIAN_INTERVAL_MS * 5;
export const GUARDIAN_MAX_RESTARTS = 5;
export const GUARDIAN_RESTART_WINDOW_MS = 10 * 60_000;

function logDir(config: AppConfig): string {
  return resolveHome(config.background.logDir.replace(/\/+$/, ""));
}

export function guardianStatus(config: AppConfig): {
  running: boolean;
  pid?: number;
  health?: GuardianHealth;
  detail?: string;
} {
  const paths = lifecyclePaths(logDir(config));
  const health = readGuardianHealth(logDir(config));
  let rec: GuardianPidRecord | undefined;
  try { rec = JSON.parse(readFileSync(paths.guardianPid, "utf8")) as GuardianPidRecord; } catch { /* absent/corrupt */ }
  if (!rec || rec.v !== 1 || !Number.isInteger(rec.pid) || rec.pid <= 0) {
    if (health?.phase === "manual-stop") {
      return { running: false, health, detail: "guardian stopped after a manual daemon stop" };
    }
    if (health?.phase === "stopped") {
      return { running: false, health, detail: "guardian was stopped explicitly" };
    }
    return { running: false, health, detail: "guardian has not run in this profile" };
  }
  if (rec.host !== hostname() || rec.bootId !== currentBootId()) {
    return { running: false, health, detail: "guardian record belongs to a previous boot" };
  }
  if (!isPidAlive(rec.pid)) return { running: false, health, detail: `guardian pid ${rec.pid} is gone` };
  const osStart = queryProcessStartMs(rec.pid);
  if (osStart !== undefined) {
    if (Math.abs(osStart - rec.startMs) > START_TIME_TOLERANCE_MS) {
      return { running: false, health, detail: `guardian pid ${rec.pid} was recycled` };
    }
    return { running: true, pid: rec.pid, health };
  }
  const fresh = health && Date.now() - health.updatedAtMs < GUARDIAN_HEARTBEAT_STALE_MS;
  return fresh
    ? { running: true, pid: rec.pid, health }
    : { running: false, health, detail: `guardian pid ${rec.pid} is alive but unverified` };
}

function ownedGuardianPid(paths: ReturnType<typeof lifecyclePaths>): boolean {
  try {
    const cur = JSON.parse(readFileSync(paths.guardianPid, "utf8")) as GuardianPidRecord;
    return cur.pid === process.pid && cur.instanceId === guardianInstanceId;
  } catch {
    return false;
  }
}

let guardianInstanceId = "";

function claimGuardian(paths: ReturnType<typeof lifecyclePaths>): { ok: true } | { ok: false; pid: number } {
  const rec: GuardianPidRecord = {
    v: 1,
    pid: process.pid,
    startMs: ownProcessStartMs(),
    instanceId: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    host: hostname(),
    bootId: currentBootId(),
    updatedAtMs: Date.now(),
  };
  guardianInstanceId = rec.instanceId;
  mkdirSync(dirname(paths.guardianPid), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(paths.guardianPid, "wx");
      writeFileSync(fd, JSON.stringify(rec));
      closeSync(fd);
      return { ok: true };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let existing: GuardianPidRecord | undefined;
      try { existing = JSON.parse(readFileSync(paths.guardianPid, "utf8")) as GuardianPidRecord; } catch { /* corrupt */ }
      if (existing && existing.v === 1 && isPidAlive(existing.pid)) {
        const osStart = queryProcessStartMs(existing.pid);
        const sameProcess = osStart !== undefined
          ? Math.abs(osStart - existing.startMs) <= START_TIME_TOLERANCE_MS
          : existing.host === hostname() && existing.bootId === currentBootId() &&
            Date.now() - existing.updatedAtMs < GUARDIAN_HEARTBEAT_STALE_MS;
        if (sameProcess) return { ok: false, pid: existing.pid };
      }
      try { rmSync(paths.guardianPid); } catch { /* raced */ }
    }
  }
  return { ok: false, pid: 0 };
}

function recordPriorExit(config: AppConfig, lost: { pid: number; instanceId: string }, detail: string): void {
  const last = readLastExit(logDir(config));
  if (last && last.instanceId === lost.instanceId) return;
  const previous = readGuardianHealth(logDir(config));
  const hostRestart = !!previous && previous.bootId !== currentBootId();
  writeLastExit(logDir(config), {
    atMs: Date.now(),
    reason: hostRestart ? "host-restart" : "unexpected-exit",
    unexpected: true,
    pid: lost.pid,
    instanceId: lost.instanceId,
    detail: hostRestart
      ? "Windows restarted while the supervisor was running; persisted schedules were restored at the next logon"
      : detail,
  });
  console.error(`[guardian] recorded ${hostRestart ? "host restart" : "unexpected exit"} for daemon pid ${lost.pid}`);
}

export interface GuardianRunOptions {
  configPath?: string;
  stateFile?: string;
  bin?: string;
  intervalMs?: number;
  /** Test seam: stop after the first successful daemon start. */
  once?: boolean;
}

export async function runGuardian(config: AppConfig, opts: GuardianRunOptions = {}): Promise<void> {
  const paths = lifecyclePaths(logDir(config));
  const claim = claimGuardian(paths);
  if (!claim.ok) {
    console.error(`[guardian] another guardian is already running (pid ${claim.pid}); exiting without starting a competitor`);
    return;
  }

  const bootId = currentBootId();
  const restartTimesMs: number[] = [];
  let restarts = 0;
  let stopping = false;

  const prior = readGuardianHealth(logDir(config));
  const health: GuardianHealth = {
    v: 1,
    pid: process.pid,
    startMs: ownProcessStartMs(),
    bootId,
    phase: "starting",
    updatedAtMs: Date.now(),
    restarts,
    restartTimesMs,
    lastExit: readLastExit(logDir(config)),
    detail: prior?.bootId && prior.bootId !== bootId ? "started after a Windows restart" : "guardian starting",
  };
  const save = (patch: Partial<GuardianHealth> = {}): void => {
    Object.assign(health, patch, { updatedAtMs: Date.now(), restarts, restartTimesMs });
    try { writeGuardianHealth(logDir(config), health); } catch { /* health is advisory */ }
  };

  const finish = (phase: "manual-stop" | "stopped", detail: string): void => {
    if (stopping) return;
    stopping = true;
    save({ phase, detail });
    if (ownedGuardianPid(paths)) { try { rmSync(paths.guardianPid); } catch { /* already gone */ } }
    console.error(`[guardian] ${detail}`);
    process.exit(0);
  };

  process.on("SIGTERM", () => finish("stopped", "guardian stopped by signal; daemon lifecycle left unchanged"));
  process.on("SIGINT", () => finish("stopped", "guardian interrupted; daemon lifecycle left unchanged"));

  const intervalMs = Math.max(250, opts.intervalMs ?? GUARDIAN_INTERVAL_MS);
  console.error(`[guardian] pid ${process.pid} starting for ${logDir(config)} (boot ${bootId})`);
  save();

  // A same-boot manual stop is an explicit instruction; do not resurrect it.
  if (isManualStopForThisBoot(logDir(config))) {
    finish("manual-stop", "manual stop is in effect for this Windows session; guardian will not restart the daemon");
    return;
  }
  // A stop request from a previous boot must not block this boot's recovery.
  if (readStopRequest(logDir(config))) clearStopRequest(logDir(config));

  while (!stopping) {
    if (isManualStopForThisBoot(logDir(config))) {
      finish("manual-stop", "manual stop requested; guardian is exiting and will not restart the daemon");
      return;
    }

    const before = readPidFile(daemonPidFile(config));
    const st = daemonStatus(config);
    if (st.running) {
      save({ phase: "protected", daemonPid: st.pid, detail: st.ready ? "daemon verified and ready" : "daemon starting" });
      // Keep the advisory pid heartbeat fresh so status can survive a slow OS probe.
      try {
        const cur = JSON.parse(readFileSync(paths.guardianPid, "utf8")) as GuardianPidRecord;
        if (cur.pid === process.pid && cur.instanceId === guardianInstanceId) {
          writeFileSync(paths.guardianPid, JSON.stringify({ ...cur, updatedAtMs: Date.now() }));
        }
      } catch { /* advisory */ }
      if (opts.once) break;
      await new Promise(r => setTimeout(r, intervalMs));
      continue;
    }

    if (st.blockedPid) {
      save({
        phase: "blocked",
        daemonPid: undefined,
        detail: `refusing to start a competitor: ${st.detail ?? `pid ${st.blockedPid} is unverified`}`,
      });
      if (opts.once) break;
      await new Promise(r => setTimeout(r, intervalMs));
      continue;
    }

    // Daemon is provably gone. Record the exit once, then apply a bounded
    // restart policy. A crash loop must not hammer the machine forever.
    if (before.kind === "record") recordPriorExit(config, before.record, "daemon exited without a shutdown record");
    const now = Date.now();
    while (restartTimesMs.length && now - restartTimesMs[0]! > GUARDIAN_RESTART_WINDOW_MS) restartTimesMs.shift();
    if (restartTimesMs.length >= GUARDIAN_MAX_RESTARTS) {
      const retryAt = restartTimesMs[0]! + GUARDIAN_RESTART_WINDOW_MS;
      save({
        phase: "suspended",
        daemonPid: undefined,
        detail: `${GUARDIAN_MAX_RESTARTS} restarts within 10 minutes; automatic recovery paused until ${new Date(retryAt).toLocaleTimeString()}`,
      });
      if (opts.once) break;
      await new Promise(r => setTimeout(r, Math.min(intervalMs, Math.max(250, retryAt - Date.now()))));
      continue;
    }

    save({ phase: "restarting", daemonPid: undefined, detail: "daemon is not running; starting it" });
    try {
      const r = startDaemon(config, {
        configPath: opts.configPath,
        stateFile: opts.stateFile,
        bin: opts.bin,
      });
      if ("alreadyRunning" in r) {
        save({ phase: "protected", daemonPid: r.pid, detail: "daemon was started concurrently; verified by pid fencing" });
      } else if (r.ready) {
        restarts += 1;
        restartTimesMs.push(Date.now());
        save({
          phase: "protected",
          daemonPid: r.pid,
          lastRestartAtMs: Date.now(),
          lastExit: readLastExit(logDir(config)),
          detail: "daemon started by guardian and verified ready",
        });
        console.error(`[guardian] daemon ready (pid ${r.pid}); restart ${restarts} in this guardian session`);
      } else {
        save({ phase: "restarting", detail: `daemon did not become ready: ${r.detail ?? "unknown"}` });
        console.error(`[guardian] daemon did not become ready: ${r.detail ?? "unknown"}`);
      }
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      save({ phase: "restarting", detail: `start failed: ${detail}` });
      console.error(`[guardian] start failed: ${detail}`);
    }

    if (opts.once) break;
    await new Promise(r => setTimeout(r, intervalMs));
  }

  // `once` / test seam leaves the daemon running but releases guardian identity.
  if (stopping) return;
  save({ phase: "stopped", detail: "guardian observation ended" });
  if (ownedGuardianPid(paths)) { try { rmSync(paths.guardianPid); } catch { /* gone */ } }
}

export async function stopGuardian(config: AppConfig): Promise<{ stopped: boolean; pid?: number; detail?: string }> {
  const st = guardianStatus(config);
  if (!st.running) return { stopped: false, detail: st.detail ?? "guardian is not running" };
  const paths = lifecyclePaths(logDir(config));
  const health = readGuardianHealth(logDir(config));
  try { process.kill(st.pid!, "SIGTERM"); } catch { /* already gone */ }
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && isPidAlive(st.pid!)) {
    await new Promise(r => setTimeout(r, 100));
  }
  if (ownedGuardianPid(paths)) { try { rmSync(paths.guardianPid); } catch { /* gone */ } }
  if (health) {
    try { writeGuardianHealth(logDir(config), { ...health, phase: "stopped", detail: "login protection disabled by explicit user request" }); } catch { /* advisory */ }
  }
  return { stopped: !isPidAlive(st.pid!), pid: st.pid, detail: isPidAlive(st.pid!) ? "guardian survived termination" : undefined };
}

export interface StartGuardianResult {
  pid: number;
  started: boolean;
  alreadyRunning: boolean;
  logFile: string;
  detail?: string;
}

/** Idempotently start the detached guardian (used by install and explicit start). */
export function startGuardian(
  config: AppConfig,
  opts: { configPath?: string; stateFile?: string; bin?: string } = {}
): StartGuardianResult {
  const st = guardianStatus(config);
  if (st.running) return { pid: st.pid!, started: false, alreadyRunning: true, logFile: "", detail: st.detail };
  const dir = logDir(config);
  mkdirSync(dir, { recursive: true });
  const logFile = resolve(dir, "guardian.log");
  const out = openSync(logFile, "a");
  const bin = opts.bin ?? process.argv[1] ?? resolve("bin/limitless.mjs");
  const args = ["daemon", "guardian"];
  if (opts.configPath) args.push("--config", resolve(opts.configPath));
  if (opts.stateFile) args.push("--state-file", resolve(opts.stateFile));
  const child = nodeSpawn(process.execPath, [bin, ...args], {
    detached: true,
    stdio: ["ignore", out, out],
    env: process.env,
    shell: false,
    windowsHide: true,
  });
  child.unref();
  closeSync(out);
  return {
    pid: child.pid ?? 0,
    started: true,
    alreadyRunning: false,
    logFile,
    detail: child.pid ? undefined : "failed to spawn guardian",
  };
}
