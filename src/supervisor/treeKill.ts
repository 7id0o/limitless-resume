import { spawnSync } from "node:child_process";
import { isPidAlive } from "../persist/store.ts";

/**
 * Cross-platform process-tree termination (spec Bugs 3/4, Phase 2):
 *   Windows : `taskkill /F /T /PID n` terminates the child AND its descendants.
 *   POSIX   : SIGTERM children (best-effort `pkill -P`), then the process, then
 *             SIGKILL escalation after a grace window.
 * The returned `killed` flag is a VERIFIED outcome (post-kill liveness probes),
 * never an assumption — callers must not report success without it.
 */

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

function pollDead(pid: number, deadlineMs: number): Promise<boolean> {
  return (async () => {
    const deadline = Date.now() + deadlineMs;
    while (Date.now() < deadline) {
      if (!isPidAlive(pid)) return true;
      await sleep(100);
    }
    return !isPidAlive(pid);
  })();
}

export interface TreeKillResult {
  /** Verified: the pid is no longer alive (or was already gone). */
  killed: boolean;
  detail: string;
}

export async function killTreePid(pid: number, graceMs = 5000): Promise<TreeKillResult> {
  if (!Number.isInteger(pid) || pid <= 0) return { killed: false, detail: "invalid pid" };
  if (!isPidAlive(pid)) return { killed: true, detail: "already gone" };
  const grace = Math.max(0, Math.min(graceMs, 20_000));

  if (process.platform === "win32") {
    let r: ReturnType<typeof spawnSync>;
    try {
      r = spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], { shell: false, timeout: 10_000, windowsHide: true });
    } catch (e) {
      return { killed: false, detail: `taskkill failed to launch: ${String(e)}` };
    }
    if (r.status !== 0) {
      // The pid may have exited between probe and taskkill.
      if (!isPidAlive(pid)) return { killed: true, detail: "gone before taskkill" };
      return { killed: false, detail: `taskkill refused (exit ${r.status}): ${String(r.stderr ?? "").trim()}` };
    }
    const gone = await pollDead(pid, grace);
    return gone
      ? { killed: true, detail: "process tree terminated" }
      : { killed: false, detail: "taskkill ordered but pid reported alive after grace" };
  }

  // POSIX: best-effort child signals first (grandchildren via pkill when present).
  try { spawnSync("pkill", ["-TERM", "-P", String(pid)], { shell: false, timeout: 5_000 }); } catch { /* pkill absent */ }
  try {
    process.kill(pid, "SIGTERM");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return { killed: true, detail: "already gone" };
  }
  if (await pollDead(pid, Math.min(grace, 3_000))) return { killed: true, detail: "terminated (SIGTERM)" };
  try {
    spawnSync("pkill", ["-KILL", "-P", String(pid)], { shell: false, timeout: 5_000 });
    process.kill(pid, "SIGKILL");
  } catch { /* gone or EPERM */ }
  const escalated = await pollDead(pid, Math.max(grace, 1_000));
  return escalated
    ? { killed: true, detail: "terminated (SIGKILL escalation)" }
    : { killed: false, detail: "survived SIGKILL escalation" };
}
