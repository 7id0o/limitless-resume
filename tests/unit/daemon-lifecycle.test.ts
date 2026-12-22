import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  currentBootId,
  isManualStopForThisBoot,
  lifecyclePaths,
  markLastExitNotified,
  readGuardianHealth,
  readLastExit,
  readStopRequest,
  writeGuardianHealth,
  writeLastExit,
  writeStopRequest,
} from "../../src/daemon/lifecycleState.ts";

describe("daemon lifecycle records", () => {
  it("a manual stop suppresses recovery only for the current boot", () => {
    const dir = mkdtempSync(join(tmpdir(), "limitless-lifecycle-"));
    try {
      writeStopRequest(dir, { pid: 1234, instanceId: "instance-a" });
      expect(readStopRequest(dir)).toMatchObject({ pid: 1234, instanceId: "instance-a", bootId: currentBootId() });
      expect(isManualStopForThisBoot(dir)).toBe(true);

      // A stop recorded in a previous Windows boot must not block recovery.
      writeStopRequest(dir, {});
      const path = lifecyclePaths(dir).stopRequest;
      const req = readStopRequest(dir)!;
      writeLastExit(dir, { atMs: Date.now(), reason: "manual-stop", unexpected: false });
      // Direct rewrite mirrors a marker left on disk before a reboot.
      writeFileSync(path, JSON.stringify({ ...req, bootId: "previous-boot" }));
      expect(isManualStopForThisBoot(dir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("records an unexpected exit exactly once for the audit trail", () => {
    const dir = mkdtempSync(join(tmpdir(), "limitless-lifecycle-"));
    try {
      const first = writeLastExit(dir, {
        atMs: Date.now(), reason: "unexpected-exit", unexpected: true, pid: 99, instanceId: "lost-instance",
        detail: "daemon exited without a shutdown record",
      });
      expect(readLastExit(dir)).toMatchObject({ reason: "unexpected-exit", unexpected: true, pid: 99 });
      expect(first.notifiedAtMs).toBeUndefined();
      markLastExitNotified(dir);
      const notified = readLastExit(dir)!;
      expect(notified.notifiedAtMs).toBeTypeOf("number");
      markLastExitNotified(dir);
      expect(readLastExit(dir)!.notifiedAtMs).toBe(notified.notifiedAtMs);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists guardian health with restart accounting", () => {
    const dir = mkdtempSync(join(tmpdir(), "limitless-lifecycle-"));
    try {
      writeGuardianHealth(dir, {
        v: 1, pid: 42, startMs: 1000, bootId: currentBootId(), phase: "protected",
        updatedAtMs: Date.now(), daemonPid: 43, restarts: 2, restartTimesMs: [1000, 2000],
        lastRestartAtMs: 2000, detail: "daemon started by guardian and verified ready",
      });
      expect(readGuardianHealth(dir)).toMatchObject({ pid: 42, phase: "protected", daemonPid: 43, restarts: 2 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
