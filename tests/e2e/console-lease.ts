import { readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Windows ConPTY suites share kernel console resources with every other PTY in
 * the test run. Running two of them at once is what produced the intermittent
 * `AttachConsole failed` traces, hook timeouts and stalled TUI reattaches.
 *
 * This is an OS-level lease, not a per-file module flag: Vitest executes test
 * files in separate forks, so only a cross-process lock can guarantee that two
 * ConPTY-heavy files never overlap. Files that do not spawn a PTY keep running
 * in parallel and never touch the lease.
 *
 * Ownership is verified by pid, and the lease self-heals when the owner dies or
 * stops heart-beating, so a crashed fork cannot deadlock the rest of the run.
 */
const ENABLED = process.platform === "win32";
const LOCK = join(tmpdir(), "limitless-resume-console-lane.lock");
const STALE_MS = 15 * 60_000;
const HEARTBEAT_MS = 10_000;

let held = false;
let heartbeat: NodeJS.Timeout | undefined;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user/session.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function ownerLabel(): string {
  try {
    const owner = JSON.parse(readFileSync(LOCK, "utf8")) as { pid?: number; label?: string };
    return `${owner.label ?? "unknown"} (pid ${owner.pid ?? "?"})`;
  } catch {
    return "unknown owner";
  }
}

function ownerIsStale(): boolean {
  try {
    const info = statSync(LOCK);
    if (Date.now() - info.mtimeMs > STALE_MS) return true;
  } catch {
    // The lock vanished between EEXIST and stat: retry acquisition.
    return true;
  }
  try {
    const owner = JSON.parse(readFileSync(LOCK, "utf8")) as { pid?: number };
    if (owner.pid !== undefined && !pidAlive(owner.pid)) return true;
  } catch {
    // Partially-written owner file: treated as stale only after the grace
    // period above, so a live creator mid-write is not evicted.
  }
  return false;
}

/**
 * Block until this fork exclusively owns the Windows console lane.
 * No-op on POSIX, where ConPTY contention does not exist.
 */
export async function acquireConsoleLease(label: string, timeoutMs = 20 * 60_000): Promise<void> {
  if (!ENABLED || held) return;
  const started = Date.now();
  for (;;) {
    try {
      writeFileSync(LOCK, JSON.stringify({ pid: process.pid, label, at: Date.now() }), { flag: "wx" });
      held = true;
      heartbeat = setInterval(() => {
        try {
          const now = new Date();
          utimesSync(LOCK, now, now);
        } catch {
          /* lease was removed by an operator; nothing to refresh */
        }
      }, HEARTBEAT_MS);
      heartbeat.unref?.();
      process.once("exit", releaseConsoleLease);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (ownerIsStale()) {
        try { unlinkSync(LOCK); } catch { /* another waiter healed it first */ }
        continue;
      }
      if (Date.now() - started > timeoutMs) {
        throw new Error(`timed out after ${timeoutMs}ms waiting for the Windows console lane held by ${ownerLabel()}`);
      }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
}

/** Release the lease. Safe to call when not held, and idempotent. */
export function releaseConsoleLease(): void {
  if (heartbeat) {
    clearInterval(heartbeat);
    heartbeat = undefined;
  }
  if (!held) return;
  held = false;
  try {
    const owner = JSON.parse(readFileSync(LOCK, "utf8")) as { pid?: number };
    if (owner.pid === process.pid) unlinkSync(LOCK);
  } catch {
    /* already released or evicted */
  }
}

