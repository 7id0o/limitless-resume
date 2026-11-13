import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Store } from "../../src/persist/store.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";

let dir: string;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "limitless-test-"));
  store = new Store(join(dir, "state.db"));
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("store", () => {
  it("creates and updates sessions transactionally", () => {
    const s = store.createSession({ provider: "codex", displayName: "Codex", workspace: "/tmp/ws" });
    expect(s.state).toBe("INITIALIZING");
    store.updateSession(s.id, { state: "RUNNING", lastKind: "COMPLETED", lastConfidence: 0.99 });
    const after = store.getSession(s.id)!;
    expect(after.state).toBe("RUNNING");
    expect(after.lastKind).toBe("COMPLETED");
    expect(after.updatedAtMs).toBeGreaterThanOrEqual(s.createdAtMs);
  });

  it("appends and reads events", () => {
    const s = store.createSession({ provider: "codex", displayName: "x", workspace: "/a" });
    store.appendEvent({ sessionId: s.id, kind: "QUOTA_EXHAUSTED", confidence: 0.9, source: "text", summary: "limit" });
    store.appendEvent({ sessionId: s.id, kind: "COMPLETED", confidence: 1, source: "structured", summary: "ok" });
    const evs = store.eventsFor(s.id);
    expect(evs.length).toBe(2);
    expect(evs[0]!.kind).toBe("QUOTA_EXHAUSTED");
  });

  it("ownership claim is exclusive per process", () => {
    const s = store.createSession({ provider: "gemini", displayName: "g", workspace: "/b" });
    expect(store.claimSession(s.id, { heartbeatMs: 1000 })).toBe(true);
    // same process re-claim ok
    expect(store.claimSession(s.id, { heartbeatMs: 1000 })).toBe(true);
    store.releaseSession(s.id);
    // after release, still claimable
    expect(store.claimSession(s.id, { heartbeatMs: 1000 })).toBe(true);
  });

  it("findSessions filters by provider and state", () => {
    const a = store.createSession({ provider: "codex", displayName: "a", workspace: "/c" });
    store.createSession({ provider: "claude", displayName: "b", workspace: "/d" });
    expect(store.findSessions({ provider: "codex" }).map(x => x.id)).toContain(a.id);
    expect(store.findSessions({ provider: "codex" }).length).toBe(1);
  });

  it("resume-op ledger: commit → delivered → confirmed", () => {
    const s = store.createSession({ provider: "codex", displayName: "a", workspace: "/e" });
    const op = store.createResumeOp({ sessionId: s.id, command: "codex exec resume x y", continuationHash: "h", state: "committed", committedAtMs: Date.now(), deliveryMode: "exec-resume" });
    store.updateResumeOp(op.id, { state: "sent-unconfirmed", deliveredAtMs: Date.now() });
    expect(store.lastUnconfirmedResumeOp(s.id)?.id).toBe(op.id);
    store.updateResumeOp(op.id, { state: "confirmed", ackAtMs: Date.now() });
    expect(store.resumeOp(op.id)!.state).toBe("confirmed");
    expect(store.lastUnconfirmedResumeOp(s.id)).toBeUndefined();
  });

  it("waiting-needing-wake returns due sessions only", () => {
    const s = store.createSession({ provider: "claude", displayName: "a", workspace: "/f" });
    store.updateSession(s.id, { state: "WAITING_FOR_RESET", nextWakeAtMs: Date.now() - 1000 });
    const fresh = store.createSession({ provider: "claude", displayName: "b", workspace: "/g" });
    store.updateSession(fresh.id, { state: "WAITING_FOR_RESET", nextWakeAtMs: Date.now() + 60_000 });
    const due = store.findWaitingNeedingWake(Date.now());
    expect(due.map(x => x.id)).toContain(s.id);
    expect(due.map(x => x.id)).not.toContain(fresh.id);
  });

  it("upgrades a database created before satisfied_reset_at_ms existed", () => {
    const dbPath = join(dir, "legacy.db");
    const old = new Store(dbPath);
    const s = old.createSession({ provider: "codex", displayName: "legacy", workspace: "/legacy" });
    old.updateSession(s.id, {
      state: "WAITING_FOR_RESET",
      resetAtMs: 1_700_000_000_000,
      satisfiedResetAtMs: 1_700_000_060_000,
    });
    old.close();

    const raw = new DatabaseSync(dbPath);
    raw.exec("ALTER TABLE sessions DROP COLUMN satisfied_reset_at_ms");
    raw.close();

    const upgraded = new Store(dbPath);
    try {
      expect(upgraded.getSession(s.id)!.satisfiedResetAtMs).toBeUndefined();
      upgraded.updateSession(s.id, { satisfiedResetAtMs: 1_700_000_120_000 });
      expect(upgraded.getSession(s.id)!.satisfiedResetAtMs).toBe(1_700_000_120_000);
    } finally {
      upgraded.close();
    }

    const reopened = new Store(dbPath);
    try {
      expect(reopened.getSession(s.id)!.satisfiedResetAtMs).toBe(1_700_000_120_000);
    } finally {
      reopened.close();
    }
  });
});
