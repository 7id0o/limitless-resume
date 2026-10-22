import { spawn as nodeSpawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { isPidAlive } from "../persist/store.ts";
import { loadOrCreateStore } from "../cli/bootstrap.ts";
import { SessionManager } from "../supervisor/manager.ts";
import { RealClock } from "../core/clock.ts";
import { StructuredLogger } from "../logging/logger.ts";
import type { AppConfig } from "../config/config.ts";
import { resolveHome } from "../config/config.ts";

/**
 * Background supervisor lifecycle (spec Phase 3):
 *   limitless daemon start / stop / restart / status
 *
 * The daemon is a separate OS process that (a) restores every persisted
 * session whose owner is provably gone (restart recovery), and (b) keeps them
 * supervised until their wake timers fire. Exactly one owner per session is
 * enforced by store claimSession() regardless of how many processes exist —
 * the pid file is an operator convenience, not the concurrency control.
 */

export function daemonPidFile(config: AppConfig): string {
  return resolveHome(config.background.logDir.replace(/\/$/, "")) + "/daemon.pid";
}

export type DaemonStatus =
  | { running: true; pid: number }
  | { running: false };

export function daemonStatus(config: AppConfig): DaemonStatus {
  const f = daemonPidFile(config);
  if (!existsSync(f)) return { running: false };
  try {
    const pid = Number(readFileSync(f, "utf8").trim());
    if (!Number.isInteger(pid)) return { running: false };
    if (isPidAlive(pid)) return { running: true, pid };
    // Stale pid file — clean it so `start` doesn't refuse later.
    try { rmSync(f); } catch { /* ignore */ }
    return { running: false };
  } catch {
    return { running: false };
  }
}

/** Start the daemon if not already running. Returns pid when started here. */
export function startDaemon(config: AppConfig, opts: { configPath?: string; stateFile?: string } = {}): { pid: number; logFile: string } | { alreadyRunning: true; pid: number } {
  const st = daemonStatus(config);
  if (st.running) return { alreadyRunning: true, pid: st.pid };
  const logDir = resolveHome(config.background.logDir.replace(/\/$/, ""));
  mkdirSync(logDir, { recursive: true }); // fresh configs have no log dir yet
  const logFile = `${logDir}/daemon.log`;
  const bin = process.argv[1] ?? resolve("bin/limitless.mjs");
  const args: string[] = ["daemon", "run-internal"];
  if (opts.configPath) args.push("--config", opts.configPath);
  if (opts.stateFile) args.push("--state-file", opts.stateFile);
  const out = openSync(logFile, "a");
  const child = nodeSpawn(process.execPath, [bin, ...args], {
    detached: true,
    stdio: ["ignore", out, out],
    env: process.env,
    shell: false,
  });
  child.unref();
  closeSync(out);
  writeFileSync(daemonPidFile(config), String(child.pid ?? 0), "utf8");
  return { pid: child.pid!, logFile };
}

/** Stop the daemon if running. Returns true when it was running. */
export async function stopDaemon(config: AppConfig): Promise<{ stopped: boolean; pid?: number }> {
  const st = daemonStatus(config);
  if (!st.running) return { stopped: false };
  try {
    process.kill(st.pid, "SIGTERM");
  } catch { /* already gone */ }
  // Give it a moment to exit; force-kill if necessary.
  const deadline = Date.now() + 5000;
  await new Promise<void>(res => {
    const iv = setInterval(() => {
      if (!isPidAlive(st.pid) || Date.now() > deadline) { clearInterval(iv); res(); }
    }, 100);
  });
  if (isPidAlive(st.pid)) {
    try { process.kill(st.pid, "SIGKILL"); } catch { /* gone */ }
  }
  try { rmSync(daemonPidFile(config)); } catch { /* ignore */ }
  return { stopped: true, pid: st.pid };
}

/**
 * Daemon body (runs inside the detached child): restore orphaned sessions and
 * keep periodic orphan re-scans so nothing waits without an owner.
 */
export async function runDaemonInternal(config: AppConfig, log: StructuredLogger, stateFile: string, opts: { configPath?: string } = {}): Promise<void> {
  console.error(`[daemon] pid ${process.pid} starting; state db: ${stateFile}`);
  const store = loadOrCreateStore(stateFile);
  const manager = new SessionManager(config, store, new RealClock(), log);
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
  // NOTE: intentionally NOT unref'd — this timer keeps the daemon process
  // alive between scans (unref'd, the empty event loop would self-exit).
  const iv = setInterval(() => {
    void (manager as unknown as { rescanOrphans(): Promise<string[]> }).rescanOrphans().then(ids => {
      if (ids.length > 0) console.error(`[daemon] adopted ${ids.length} newly orphaned session(s)`);
    }).catch(() => { /* scan errors are logged by the manager */ });
  }, 30_000);
  const shutdown = (sig: string) => {
    console.error(`[daemon] ${sig}: stopping supervision (all wake times remain persisted)`);
    clearInterval(iv);
    try { manager.dispose(); } catch { /* noop */ }
    try { store.close(); } catch { /* noop */ }
    try { rmSync(daemonPidFile(config)); } catch { /* ignore */ }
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
