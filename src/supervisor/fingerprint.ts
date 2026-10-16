import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Workspace consistency (spec §7/§8): capture a lightweight signature when the
 * agent goes idle (quota hit), and compare before resuming. A change detected
 * while the supervisor was waiting may be external — pause when continuity
 * cannot be established safely.
 */

export interface WorkspaceFingerprint {
  gitHead?: string;
  gitDirtyHash?: string;
  entryMtMs: number;
  entryCount: number;
}

export function fingerprint(ws: string): WorkspaceFingerprint {
  let gitHead: string | undefined;
  let gitDirtyHash: string | undefined;
  try {
    gitHead = execFileSync("git", ["-C", ws, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
    const status = execFileSync("git", ["-C", ws, "status", "--porcelain"], { encoding: "utf8" });
    gitDirtyHash = createHash("sha1").update(status).digest("hex");
  } catch { /* not a repo or git missing */ }

  // Cheap top-level scan: entry names + directory mtimes only.
  let entryMtMs = 0; let entryCount = 0;
  try {
    for (const name of readdirSync(ws)) {
      if ([".git", "node_modules"].includes(name)) continue;
      entryCount++;
      try { const s = statSync(join(ws, name)); entryMtMs = Math.max(entryMtMs, s.mtimeMs); } catch { /* ignore */ }
    }
  } catch { /* unreadable */ }

  return { gitHead, gitDirtyHash, entryMtMs, entryCount };
}

export function fingerprintSensible(before: WorkspaceFingerprint, after: WorkspaceFingerprint): boolean {
  if (before.gitHead && after.gitHead && before.gitHead !== after.gitHead) return true;
  if (before.gitDirtyHash && after.gitDirtyHash && before.gitDirtyHash !== after.gitDirtyHash) return true;
  if (before.entryCount !== after.entryCount) return true;
  // Allow ~2s tolerance for filesystem timestamp jitter.
  if (Math.abs(before.entryMtMs - after.entryMtMs) > 2000) return true;
  return false;
}
