import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname, uptime } from "node:os";
import { dirname, resolve } from "node:path";

/**
 * Durable facts about supervisor lifecycle (not process identity).
 *
 * These files let the per-user guardian distinguish an explicit stop from an
 * unexpected exit, and let the UI explain the last recovery without guessing.
 * They are advisory records, never authority: the pid file's start-time token
 * still decides whether a daemon is really running.
 */

export type SupervisorExitReason = "manual-stop" | "shutdown-signal" | "unexpected-exit" | "host-restart";

export interface SupervisorStopRequest {
  v: 1;
  atMs: number;
  bootId: string;
  pid?: number;
  instanceId?: string;
}

export interface SupervisorLastExit {
  v: 1;
  atMs: number;
  reason: SupervisorExitReason;
  unexpected: boolean;
  pid?: number;
  instanceId?: string;
  bootId: string;
  detail?: string;
  notifiedAtMs?: number;
}

export type GuardianPhase =
  | "starting"
  | "protected"
  | "restarting"
  | "blocked"
  | "suspended"
  | "manual-stop"
  | "stopped";

export interface GuardianHealth {
  v: 1;
  pid: number;
  startMs: number;
  bootId: string;
  phase: GuardianPhase;
  updatedAtMs: number;
  daemonPid?: number;
  restarts: number;
  restartTimesMs: number[];
  lastRestartAtMs?: number;
  lastExit?: SupervisorLastExit;
  detail?: string;
}

export interface GuardianPidRecord {
  v: 1;
  pid: number;
  startMs: number;
  instanceId: string;
  host: string;
  bootId: string;
  updatedAtMs: number;
}

/**
 * A boot-scoped token. A manual stop suppresses guardian restarts only until
 * the next Windows boot; a genuinely new boot must restore eligible schedules.
 */
export function currentBootId(): string {
  const bootMs = Date.now() - Math.round(uptime() * 1000);
  return `${hostname()}-${Math.round(bootMs / 60_000)}`;
}

export function lifecyclePaths(logDir: string): {
  stopRequest: string;
  lastExit: string;
  guardianPid: string;
  guardianState: string;
} {
  const dir = resolve(logDir);
  return {
    stopRequest: resolve(dir, "daemon.stop-request.json"),
    lastExit: resolve(dir, "daemon.last-exit.json"),
    guardianPid: resolve(dir, "daemon.guardian.pid"),
    guardianState: resolve(dir, "daemon.guardian.json"),
  };
}

export function readJsonFile<T>(file: string): T | undefined {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export function writeJsonAtomic(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), "utf8");
  try {
    renameSync(tmp, file);
  } catch (e) {
    try { rmSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

export function readStopRequest(logDir: string): SupervisorStopRequest | undefined {
  const r = readJsonFile<SupervisorStopRequest>(lifecyclePaths(logDir).stopRequest);
  return r && r.v === 1 && typeof r.atMs === "number" && typeof r.bootId === "string" ? r : undefined;
}

/** Only the daemon's verified owner path may request a stop. */
export function writeStopRequest(logDir: string, identity: { pid?: number; instanceId?: string } = {}): SupervisorStopRequest {
  const req: SupervisorStopRequest = {
    v: 1,
    atMs: Date.now(),
    bootId: currentBootId(),
    ...identity,
  };
  writeJsonAtomic(lifecyclePaths(logDir).stopRequest, req);
  return req;
}

export function clearStopRequest(logDir: string): void {
  try { rmSync(lifecyclePaths(logDir).stopRequest); } catch { /* absent */ }
}

/** True only for the CURRENT boot; a previous boot's stop must not block recovery. */
export function isManualStopForThisBoot(logDir: string): boolean {
  const req = readStopRequest(logDir);
  return !!req && req.bootId === currentBootId();
}

export function readLastExit(logDir: string): SupervisorLastExit | undefined {
  const r = readJsonFile<SupervisorLastExit>(lifecyclePaths(logDir).lastExit);
  return r && r.v === 1 && typeof r.atMs === "number" && typeof r.reason === "string" ? r : undefined;
}

export function writeLastExit(logDir: string, rec: Omit<SupervisorLastExit, "v" | "bootId"> & { bootId?: string }): SupervisorLastExit {
  const full: SupervisorLastExit = { v: 1, bootId: rec.bootId ?? currentBootId(), ...rec };
  writeJsonAtomic(lifecyclePaths(logDir).lastExit, full);
  return full;
}

/** Mark so the daemon audits a recovered exit exactly once. */
export function markLastExitNotified(logDir: string): void {
  const cur = readLastExit(logDir);
  if (!cur || cur.notifiedAtMs) return;
  writeJsonAtomic(lifecyclePaths(logDir).lastExit, { ...cur, notifiedAtMs: Date.now() });
}

export function readGuardianHealth(logDir: string): GuardianHealth | undefined {
  const r = readJsonFile<GuardianHealth>(lifecyclePaths(logDir).guardianState);
  return r && r.v === 1 && typeof r.pid === "number" && typeof r.phase === "string" ? r : undefined;
}

export function writeGuardianHealth(logDir: string, health: GuardianHealth): void {
  writeJsonAtomic(lifecyclePaths(logDir).guardianState, { ...health, updatedAtMs: Date.now() });
}
