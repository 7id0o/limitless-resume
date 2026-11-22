import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, resolve } from "node:path";

/**
 * Durable daemon process identity (release hardening Phase 2).
 *
 * A bare PID is not identity: Windows (and every other OS) recycles PIDs, so a
 * stale `daemon.pid` can point at an unrelated live process. Killing it would be
 * a destructive bug; reporting it as "the daemon" would make `daemon start`
 * silently refuse to start one. The pid file therefore records the process
 * START TIME (fencing token, same standard the session-ownership table uses)
 * plus an instance id, and liveness is only accepted when the live process is
 * proven to be the recorded one.
 *
 * Verification order (strongest first):
 *   1. recorded host must be this host;
 *   2. process must be alive;
 *   3. OS-reported start time must match the recorded start time (± tolerance);
 *   4. if the OS cannot report a start time, the record must carry a heartbeat
 *      the daemon itself refreshed recently (a recycled PID cannot refresh it).
 *
 * Legacy pid files (a bare integer from 0.1.1 and earlier) are adopted only if
 * the live pid's command line is a LIMITLESS daemon; otherwise they are stale.
 */

export interface DaemonRecord {
  v: 1;
  pid: number;
  /** Epoch ms this process started (fencing token). 0 = legacy/unknown. */
  startMs: number;
  /** Random id for this process life; two lives reusing a pid differ. */
  instanceId: string;
  host: string;
  /** "starting" until recovery + control plane are up, then "running". */
  phase: "starting" | "running";
  /** Heartbeat written by the daemon every DAEMON_HEARTBEAT_MS. */
  updatedAtMs: number;
}

export interface DaemonProbe {
  now: number;
  host: string;
  alive: boolean;
  /** OS-reported start time, when the OS can provide one. */
  startMs?: number;
}

export type DaemonVerdict =
  | { verdict: "running"; verifiedBy: "start-time" | "heartbeat"; ready: boolean }
  | { verdict: "stale"; detail: string }
  | { verdict: "unverified"; detail: string }
  | { verdict: "other-host"; detail: string };

export const DAEMON_HEARTBEAT_MS = 10_000;
/** Heartbeat is trusted for 3 missed beats (same band as session ownership). */
export const DAEMON_HEARTBEAT_STALE_MS = DAEMON_HEARTBEAT_MS * 3;
/** OS start-time rounding differs slightly between probes. */
export const START_TIME_TOLERANCE_MS = 2_000;

export function ownProcessStartMs(): number {
  return Date.now() - Math.round(process.uptime() * 1000);
}

export function newInstanceId(): string {
  // No crypto import needed for a non-secret fencing token.
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/* ------------------------------------------------------------- OS probing */

const startTimeCache = new Map<number, { at: number; value: number }>();

/** OS-reported process start (epoch ms), or undefined when unobtainable. */
export function queryProcessStartMs(pid: number): number | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  const hit = startTimeCache.get(pid);
  const now = Date.now();
  // A process start time never changes during its life, so a successful probe
  // is cached indefinitely. A FAILED probe is never cached: PowerShell cold
  // start can exceed the probe window while the machine is loaded, and caching
  // that transient undefined made the next status call misclassify a healthy
  // daemon (and refuse to stop it).
  if (hit && hit.value !== undefined) return hit.value;
  let value: number | undefined;
  try {
    value = readStartTime(pid);
  } catch {
    value = undefined;
  }
  if (value !== undefined && (!Number.isFinite(value) || value <= 0)) value = undefined;
  if (value !== undefined) startTimeCache.set(pid, { at: now, value });
  return value;
}

function readStartTime(pid: number): number | undefined {
  if (process.platform === "win32") {
    // [DateTimeOffset] is essential: `[datetime]'1970-01-01T00:00:00Z'` is
    // parsed as LOCAL time by Windows PowerShell and shifts the result by the
    // machine's UTC offset (a real bug found while writing this module).
    const script =
      `$p=Get-Process -Id ${pid} -ErrorAction Stop; ` +
      `([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds()`;
    // 15s, not 4s: a cold PowerShell start is normally ~1s, but AV + a loaded
    // two-worker test run can starve it past 4s. This is a probe bound, not a
    // test timeout: a successful result is immutable and cached above.
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8", timeout: 15_000, windowsHide: true,
    });
    if (r.status !== 0 || !r.stdout) return undefined;
    const n = Number(r.stdout.trim());
    return Number.isFinite(n) ? n : undefined;
  }
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // Field 22 (1-indexed) = starttime in clock ticks since boot. The comm
      // field can contain spaces, so split after the closing parenthesis.
      const afterComm = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const ticks = Number(afterComm[19]);
      const btime = Number(/btime\s+(\d+)/.exec(readFileSync("/proc/stat", "utf8"))?.[1]);
      if (!Number.isFinite(ticks) || !Number.isFinite(btime)) return undefined;
      return btime * 1000 + ticks * 10; // USER_HZ is 100 on supported kernels.
    } catch {
      return undefined;
    }
  }
  // macOS/BSD: `ps` prints local-time "Thu Nov 19 12:00:00 2026".
  const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 4_000 });
  if (r.status !== 0 || !r.stdout?.trim()) return undefined;
  const parsed = Date.parse(r.stdout.trim());
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Command line of a live process (used ONLY to adopt a legacy pid file). */
export function queryProcessCommandLine(pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    if (process.platform === "win32") {
      const script = `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`;
      const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
        encoding: "utf8", timeout: 5_000, windowsHide: true,
      });
      return r.status === 0 && r.stdout?.trim() ? r.stdout.trim() : undefined;
    }
    if (process.platform === "linux") {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim() || undefined;
    }
    const r = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 4_000 });
    return r.status === 0 && r.stdout?.trim() ? r.stdout.trim() : undefined;
  } catch {
    return undefined;
  }
}

export function looksLikeLimitlessDaemon(cmdline: string | undefined): boolean {
  if (!cmdline) return false;
  return /\brun-internal\b/.test(cmdline) && /limitless/i.test(cmdline);
}

/* ----------------------------------------------------------- verification */

export function classifyDaemonRecord(rec: DaemonRecord, probe: DaemonProbe): DaemonVerdict {
  if (rec.host !== probe.host) {
    return { verdict: "other-host", detail: `pid file belongs to host ${rec.host}, not ${probe.host}` };
  }
  if (!probe.alive) return { verdict: "stale", detail: `process ${rec.pid} is gone` };
  if (rec.startMs > 0 && probe.startMs !== undefined) {
    if (Math.abs(probe.startMs - rec.startMs) > START_TIME_TOLERANCE_MS) {
      return {
        verdict: "stale",
        detail: `pid ${rec.pid} was recycled: live process started at ${new Date(probe.startMs).toISOString()}, record says ${new Date(rec.startMs).toISOString()}`,
      };
    }
    return { verdict: "running", verifiedBy: "start-time", ready: rec.phase === "running" };
  }
  const fresh = probe.now - rec.updatedAtMs < DAEMON_HEARTBEAT_STALE_MS;
  if (rec.startMs > 0 && fresh) {
    return { verdict: "running", verifiedBy: "heartbeat", ready: rec.phase === "running" };
  }
  return {
    verdict: "unverified",
    detail: `pid ${rec.pid} is alive but its identity cannot be proven (no OS start time, no fresh heartbeat)`,
  };
}

/* -------------------------------------------------------------- pid files */

export function pidFilePath(logDir: string): string {
  return resolve(logDir, "daemon.pid");
}

export type PidFileRead =
  | { kind: "missing" }
  | { kind: "record"; record: DaemonRecord }
  | { kind: "legacy"; pid: number }
  | { kind: "corrupt"; detail: string };

export function readPidFile(file: string): PidFileRead {
  if (!existsSync(file)) return { kind: "missing" };
  let text: string;
  try {
    text = readFileSync(file, "utf8").trim();
  } catch (e) {
    return { kind: "corrupt", detail: (e as Error).message };
  }
  if (!text) return { kind: "corrupt", detail: "empty pid file" };
  if (/^\d+$/.test(text)) {
    const pid = Number(text);
    return Number.isInteger(pid) && pid > 0 ? { kind: "legacy", pid } : { kind: "corrupt", detail: "invalid pid" };
  }
  try {
    const raw = JSON.parse(text) as Partial<DaemonRecord>;
    if (
      raw && raw.v === 1 && Number.isInteger(raw.pid) && (raw.pid ?? 0) > 0 &&
      typeof raw.startMs === "number" && typeof raw.instanceId === "string" &&
      typeof raw.host === "string" && (raw.phase === "starting" || raw.phase === "running") &&
      typeof raw.updatedAtMs === "number"
    ) {
      return { kind: "record", record: raw as DaemonRecord };
    }
    return { kind: "corrupt", detail: "unrecognized pid file shape" };
  } catch {
    return { kind: "corrupt", detail: "pid file is not JSON" };
  }
}

export function makeDaemonRecord(over: Partial<DaemonRecord> = {}): DaemonRecord {
  return {
    v: 1,
    pid: process.pid,
    startMs: ownProcessStartMs(),
    instanceId: newInstanceId(),
    host: hostname(),
    phase: "starting",
    updatedAtMs: Date.now(),
    ...over,
  };
}

/** Atomic replace (tmp + rename) so a reader never sees a half-written file. */
export function writeDaemonRecord(file: string, rec: DaemonRecord): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...rec, updatedAtMs: Date.now() }), "utf8");
  try {
    renameSync(tmp, file);
  } catch (e) {
    try { rmSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

/**
 * Remove the pid file ONLY when it still holds the record we verified. A dying
 * daemon (or a losing `stop`) must never delete a successor's identity file.
 */
export function removePidFileIfOwned(file: string, identity: { pid: number; startMs?: number; instanceId?: string }): boolean {
  const cur = readPidFile(file);
  if (cur.kind === "missing") return false;
  if (cur.kind === "record") {
    const samePid = cur.record.pid === identity.pid;
    const sameStart = identity.startMs === undefined || Math.abs(cur.record.startMs - identity.startMs) <= START_TIME_TOLERANCE_MS;
    const sameInstance = identity.instanceId === undefined || cur.record.instanceId === identity.instanceId;
    if (!samePid || !sameStart || !sameInstance) return false;
  } else if (cur.kind === "legacy") {
    if (identity.startMs !== undefined) return false; // legacy has no start token: never assume ownership
    if (cur.pid !== identity.pid) return false;
  } else {
    return false;
  }
  try { rmSync(file); return true; } catch { return false; }
}

export function pidFileAgeMs(file: string): number | undefined {
  try { return Date.now() - statSync(file).mtimeMs; } catch { return undefined; }
}
