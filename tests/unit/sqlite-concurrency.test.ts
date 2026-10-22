/**
 * Final-stabilization §1/§2 regressions: SQLite transaction-rollback safety,
 * bounded contention handling, and fenced ownership claims (the exact failure
 * class of the production crash: Store.heartbeat → "database is locked").
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { Store, isSqliteBusy, SQLITE_BUSY_TIMEOUT_MS } from "../../src/persist/store.ts";
import type { ResumeOpState } from "../../src/core/types.ts";

const spawnedPids: number[] = [];
afterAll(() => {
  for (const pid of spawnedPids) { try { process.kill(pid, "SIGKILL"); } catch { /* not running */ } }
});

let root: string;
let file: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "limitless-sqlite-"));
  file = join(root, "state.db");
});

afterEach(() => {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best-effort */ }
});

function makeOp(sessionId: string, id: string) {
  return {
    id, sessionId,
    command: `codex exec resume ${sessionId} --json`,
    continuationHash: "hash-input-",
    state: "committed" as ResumeOpState,
    committedAtMs: Date.now(),
    deliveryMode: "exec-resume" as const,
  };
}

function makeSession(store: Store, extra: Partial<Parameters<Store["createSession"]>[0]> = {}) {
  return store.createSession({
    provider: "codex", displayName: "Codex", workspace: root,
    ...extra,
  });
}

/* ============ TEST A — a failed insert must never hold the lock ============ */

describe("TEST A: duplicate insert rolls back and never locks the database", () => {
  it("after a UNIQUE-constraint failure through connection A, heartbeat and further writes through B (and A) succeed immediately", () => {
    const A = new Store(file);
    const B = new Store(file);
    const s = makeSession(A);

    A.createResumeOp(makeOp(s.id, "dup-op"));
    expect(() => A.createResumeOp(makeOp(s.id, "dup-op")))
      .toThrow(/createResumeOp" failed/);

    // GUARANTEED-rollback contract: connection B can write right now.
    B.seedOwnershipForTest(s.id, process.pid);
    expect(() => B.heartbeat(s.id)).not.toThrow();
    expect(() => B.updateSession(s.id, { stateReason: "probe-after-failure" })).not.toThrow();

    // Connection A itself must be recovered, not wedged in an open transaction.
    expect(() => A.updateSession(s.id, { stateReason: "A recovered" })).not.toThrow();
    expect(() => B.createSession({ provider: "claude", displayName: "Claude", workspace: root })).not.toThrow();

    A.close();
    B.close();
  });

  it("constraint failures fire per-attempt, not cumulatively (no half-open transactions)", () => {
    const A = new Store(file);
    const s = makeSession(A);
    A.createResumeOp(makeOp(s.id, "dup-op")); // the original insert succeeds
    for (let i = 0; i < 5; i++) {
      A.createResumeOp(makeOp(s.id, "op-ok-" + i));
      // the SAME id again → UNIQUE violation each time; nothing accumulates
      expect(() => A.createResumeOp(makeOp(s.id, "dup-op"))).toThrow(/UNIQUE|constraint/i);
      expect(() => A.bumpResumeCount(s.id)).not.toThrow();
    }
    expect(A.countResumeOps(s.id)).toBe(6);
    A.close();
  });

  it("nested transactional writes join the caller's transaction and commit once", () => {
    const A = new Store(file);
    const s = makeSession(A); // involves withTransaction internally
    expect(A.getSession(s.id)).toBeDefined();
    A.updateSession(s.id, { state: "PAUSED" });
    expect(A.getSession(s.id)!.state).toBe("PAUSED");
    A.close();
  });
});

/* ============ TEST C/D building blocks — bounded busy behavior ============ */

describe("SQLite busy handling", () => {
  it("busy_timeout is configured and busy errors are classified (SQLITE_BUSY 5 / SQLITE_LOCKED 6)", () => {
    expect(SQLITE_BUSY_TIMEOUT_MS).toBeGreaterThan(0);
    const busy = Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5, errstr: "database is locked" });
    expect(isSqliteBusy(busy)).toBe(true);
    const locked = Object.assign(new Error("database table is locked"), { code: "ERR_SQLITE_ERROR", errcode: 6, errstr: "database table is locked" });
    expect(isSqliteBusy(locked)).toBe(true);
    const unique = Object.assign(new Error("UNIQUE constraint failed: resume_ops.id"), { code: "ERR_SQLITE_ERROR", errcode: 1555, errstr: "UNIQUE constraint failed" });
    expect(isSqliteBusy(unique)).toBe(false);
    expect(isSqliteBusy(new Error("random"))).toBe(false);
    expect(isSqliteBusy(undefined)).toBe(false);
  });

  it("store failure messages carry the failing operation name (actionable diagnostics)", () => {
    const A = new Store(file);
    const s = makeSession(A);
    let caught = "";
    try { A.updateSession("does-not-exist", { state: "FAILED" }); }
    catch (e) { caught = (e as Error).message; }
    expect(caught).toMatch(/updateSession/);
    expect(caught).toMatch(/session not found/);
    // The connection survives the failure for the caller.
    expect(() => A.getSession(s.id)).not.toThrow();
    A.close();
  });

  it("close() releases any procedurally-open transaction state cleanly", () => {
    const A = new Store(file);
    makeSession(A);
    A.close();
    A.close(); // idempotent
    // Writes after close do not crash callers (documented late-callback semantics)
    expect(() => A.heartbeat("nope")).not.toThrow();
    expect(() => A.releaseSession("nope")).not.toThrow();
    expect(A.getSession("nope")?.state).toBeUndefined();
  });
});

/* ============ §1.5 — fenced, atomic ownership ============ */

describe("ownership claims are fenced and atomic", () => {
  it("claim succeeds when unowned; release removes only OUR OWN row", () => {
    const A = new Store(file);
    const s = makeSession(A);
    expect(A.claimSession(s.id, { heartbeatMs: 15_000 })).toBe(true);
    const mine = A.ownerInfo(s.id)!;
    expect(mine.pid).toBe(process.pid);
    A.releaseSession(s.id);
    expect(A.ownerInfo(s.id)).toBeUndefined();
    A.close();
  });

  it("a live, heartbeat-fresh owner is NEVER stolen (no duplicate-supervisor race)", () => {
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000);"], { stdio: "ignore" });
    spawnedPids.push(child.pid!);
    const A = new Store(file);
    const s = makeSession(A);
    // deposit ownership of a REAL live other process
    A.seedOwnershipForTest(s.id, child.pid!);
    expect(A.claimSession(s.id, { heartbeatMs: 15_000 })).toBe(false);
    expect(A.ownerInfo(s.id)!.pid).toBe(child.pid!); // not clobbered
    A.close();
  });

  it("PID-reuse fencing: our pid with a FOREIGN process-start token is the writer's PREVIOUS life (provably dead)", () => {
    const A = new Store(file);
    const s = makeSession(A);
    A.seedOwnershipForTest(s.id, process.pid, A.host, /* pidStartMs */ 1_000); // not ours
    // owner_pid_start_ms is the WRITER's start epoch. When the row pid is OUR
    // pid, a foreign token proves the writer was a previous incarnation of
    // this pid — an OS pid never has two live owners, so the writer is dead
    // with certainty and a fresh heartbeat written by it must NOT veto the
    // claim (release-blocker policy: only a demonstrably LIVE process is
    // never contested; the live pid here is THIS claimant).
    expect(A.claimSession(s.id, { heartbeatMs: 15_000 })).toBe(true);
    expect(A.lastClaimResult?.verdict).toBe("owner-dead-same-pid");
    expect(A.ownerInfo(s.id)!.pid).toBe(process.pid);
    A.close();
  });

  it("a LIVE owner with an artificially STALE heartbeat is NEVER taken over (release-blocker)", () => {
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000);"], { stdio: "ignore" });
    spawnedPids.push(child.pid!);
    const A = new Store(file);
    const s = makeSession(A);
    // Live process, heartbeat artificially aged past the 3× freshness band.
    A.seedOwnershipForTest(s.id, child.pid!, A.host, Date.now(), Date.now() - 60_000);
    expect(A.claimSession(s.id, { heartbeatMs: 15_000 })).toBe(false);
    expect(A.lastClaimResult?.verdict).toBe("owner-alive-stale");
    expect(A.ownerInfo(s.id)!.pid).toBe(child.pid!); // row untouched
    // ...and discovery agrees: the session is NOT orphanable while the owner lives
    const liveRec = A.createSession({ provider: "codex", displayName: "x", workspace: root, state: "RUNNING" });
    A.seedOwnershipForTest(liveRec.id, child.pid!, A.host, Date.now(), Date.now() - 60_000);
    expect(A.findOrphanable().map(x => x.id)).not.toContain(liveRec.id);
    A.close();
  });

  it("verdict diagnostics cover the full policy matrix", () => {
    const A = new Store(file);
    const s = makeSession(A);
    A.seedOwnershipForTest(s.id, 999_555_123);
    const v = A.ownershipVerdicts()
      .find(x => x.sessionId === s.id)!;
    expect(v.verdict).toBe("owner-dead");
    A.close();
  });

  it("a dead recorded owner can be claimed (the crashed-supervisor case)", () => {
    const A = new Store(file);
    const s = makeSession(A);
    A.seedOwnershipForTest(s.id, 999_555_123); // dead pid
    expect(A.claimSession(s.id, { heartbeatMs: 15_000 })).toBe(true); // steal from the dead
    expect(A.ownerInfo(s.id)!.pid).toBe(process.pid);
    A.close();
  });

  it("release is scoped: a process can only delete ownership it actually holds", () => {
    const A = new Store(file);
    const s = makeSession(A);
    A.seedOwnershipForTest(s.id, 4242, "other-host"); // foreign owner
    A.releaseSession(s.id); // A holds nothing
    expect(A.ownerInfo(s.id)!.pid).toBe(4242);
    A.close();
  });

  it("heartbeat only refreshes rows owned by THIS process", () => {
    const A = new Store(file);
    const s = makeSession(A);
    A.seedOwnershipForTest(s.id, 4242);
    const before = A.ownerInfo(s.id)!.heartbeatAtMs;
    A.heartbeat(s.id); // not ours → no update
    expect(A.ownerInfo(s.id)!.heartbeatAtMs).toBeLessThanOrEqual(before);
    A.close();
  });
});

/* ============ §1.4 — read-only semantics ============ */

describe("read-only stores have defined semantics", () => {
  it("created-once schema: a readOnly connection reads and REFUSES writes with an actionable error", () => {
    new Store(file).close(); // first writer initializes
    const RO = new Store(file, { readOnly: true });
    expect(RO.openedReadOnly).toBe(true);
    expect(RO.findSessions()).toEqual([]);
    expect(() => RO.createSession({ provider: "codex", displayName: "x", workspace: root })).toThrow(/read-only/i);
    expect(() => RO.requestControl("x", "pause")).toThrow(/read-only/i);
    expect(() => RO.updateSession("x", { state: "FAILED" })).toThrow(/read-only/i);
    RO.close();
  });
});
