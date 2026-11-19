import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DAEMON_HEARTBEAT_STALE_MS,
  START_TIME_TOLERANCE_MS,
  classifyDaemonRecord,
  makeDaemonRecord,
  readPidFile,
  removePidFileIfOwned,
  writeDaemonRecord,
  type DaemonRecord,
} from "../../src/daemon/processIdentity.ts";

const NOW = 1_800_000_000_000;

function rec(over: Partial<DaemonRecord> = {}): DaemonRecord {
  return {
    v: 1, pid: 4242, startMs: NOW - 60_000, instanceId: "inst-a",
    host: "test-host", phase: "running", updatedAtMs: NOW - 1_000, ...over,
  };
}

function probe(over: { alive?: boolean; startMs?: number; host?: string; now?: number } = {}) {
  return {
    now: over.now ?? NOW,
    host: over.host ?? "test-host",
    alive: over.alive ?? true,
    startMs: over.startMs,
  };
}

describe("daemon identity classification (Phase 2)", () => {
  it("accepts a live process whose OS start time matches the record", () => {
    const v = classifyDaemonRecord(rec(), probe({ startMs: NOW - 60_000 + 200 }));
    expect(v).toEqual({ verdict: "running", verifiedBy: "start-time", ready: true });
  });

  it("tolerates minor probe rounding but not a real mismatch", () => {
    expect(classifyDaemonRecord(rec(), probe({ startMs: NOW - 60_000 + START_TIME_TOLERANCE_MS })).verdict).toBe("running");
    // PID recycled: an unrelated process started much later.
    const v = classifyDaemonRecord(rec(), probe({ startMs: NOW - 5_000 }));
    expect(v.verdict).toBe("stale");
    if (v.verdict === "stale") expect(v.detail).toMatch(/recycled/i);
  });

  it("treats a dead pid as stale regardless of start time", () => {
    expect(classifyDaemonRecord(rec(), probe({ alive: false, startMs: NOW - 60_000 })).verdict).toBe("stale");
  });

  it("falls back to a fresh daemon heartbeat only when the OS cannot report a start time", () => {
    const v = classifyDaemonRecord(rec({ updatedAtMs: NOW - 1_000 }), probe());
    expect(v).toEqual({ verdict: "running", verifiedBy: "heartbeat", ready: true });
  });

  it("refuses to call an unprovable live pid 'running' (stale heartbeat, no start time)", () => {
    const v = classifyDaemonRecord(rec({ updatedAtMs: NOW - DAEMON_HEARTBEAT_STALE_MS - 1 }), probe());
    expect(v.verdict).toBe("unverified");
  });

  it("never trusts a record from another host", () => {
    expect(classifyDaemonRecord(rec(), probe({ host: "other-host", startMs: NOW - 60_000 })).verdict).toBe("other-host");
  });

  it("reports starting records as running-but-not-ready", () => {
    const v = classifyDaemonRecord(rec({ phase: "starting" }), probe({ startMs: NOW - 60_000 }));
    expect(v).toEqual({ verdict: "running", verifiedBy: "start-time", ready: false });
  });
});

describe("pid file parsing and ownership", () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "limitless-id-"));
    file = join(dir, "daemon.pid");
  });
  afterEach(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* noop */ } });

  it("round-trips a record atomically", () => {
    writeDaemonRecord(file, rec({ pid: 99, instanceId: "inst-99" }));
    const read = readPidFile(file);
    expect(read.kind).toBe("record");
    if (read.kind === "record") {
      expect(read.record.pid).toBe(99);
      expect(read.record.instanceId).toBe("inst-99");
      // writeDaemonRecord stamps a fresh heartbeat (real wall clock).
      expect(Math.abs(read.record.updatedAtMs - Date.now())).toBeLessThan(5_000);
    }
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ v: 1, pid: 99 });
  });

  it("reads a legacy bare-integer pid file", () => {
    writeFileSync(file, "1234\n");
    expect(readPidFile(file)).toEqual({ kind: "legacy", pid: 1234 });
  });

  it("classifies corrupt/empty files instead of guessing", () => {
    writeFileSync(file, "{not json");
    expect(readPidFile(file).kind).toBe("corrupt");
    writeFileSync(file, "");
    expect(readPidFile(file).kind).toBe("corrupt");
    writeFileSync(file, JSON.stringify({ v: 1, pid: -1 }));
    expect(readPidFile(file).kind).toBe("corrupt");
  });

  it("removes the file only for the exact verified identity", () => {
    const mine = rec({ pid: 7, instanceId: "mine" });
    writeDaemonRecord(file, mine);
    expect(removePidFileIfOwned(file, { pid: 7, startMs: mine.startMs, instanceId: "other" })).toBe(false);
    expect(readPidFile(file).kind).toBe("record");
    expect(removePidFileIfOwned(file, { pid: 8, startMs: mine.startMs })).toBe(false);
    expect(removePidFileIfOwned(file, { pid: 7, startMs: mine.startMs, instanceId: "mine" })).toBe(true);
    expect(readPidFile(file).kind).toBe("missing");
  });

  it("never assumes ownership of a legacy file without a start token", () => {
    writeFileSync(file, "77");
    expect(removePidFileIfOwned(file, { pid: 77, startMs: 123 })).toBe(false);
    expect(removePidFileIfOwned(file, { pid: 77 })).toBe(true);
  });

  it("builds a record with this process's own start token", () => {
    const own = makeDaemonRecord();
    expect(own.pid).toBe(process.pid);
    expect(own.host).toBeTruthy();
    expect(own.startMs).toBeGreaterThan(0);
    expect(own.phase).toBe("starting");
  });
});
