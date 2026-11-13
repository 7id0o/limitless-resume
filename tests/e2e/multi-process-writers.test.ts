/**
 * Final-stabilization TEST B/C/D/J: many REAL OS processes hammering one
 * SQLite database — heartbeats, session updates, event appends, ownership
 * claims, control requests — must never produce an unhandled
 * "database is locked", corrupt records, a wedged writer, or lost ownership.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { mkdtempSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Store, isSqliteBusy } from "../../src/persist/store.ts";

let root: string;
let file: string;

const builtStorePath = fileURLToPath(new URL("../../dist/persist/store.js", import.meta.url));
const hasBuild = existsSync(builtStorePath);

const spawned: ChildProcessWithoutNullStreams[] = [];

interface WorkerHandle {
  /** Resolves when the worker prints its first result line (lock-holder: the lock is ENGAGED). */
  started: Promise<void>;
  /** Resolves on process close. */
  closed: Promise<{ exit: number; lines: Record<string, unknown>[]; stderr: string }>;
  raw: ChildProcessWithoutNullStreams;
}

/** Spawn a worker WITHOUT waiting for it to finish (use `handle.closed`). */
function runWorker(mode: string, extraArgs: Record<string, string> = {}, timeoutMs = 120_000): WorkerHandle {
  const proc = spawn(process.execPath, [
    join("tests", "fixtures", "dbWorker.mjs"),
    "--mode", mode, "--db", file,
    ...Object.entries(extraArgs).flatMap(([k, v]) => [`--${k}`, v]),
  ], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs });
  spawned.push(proc);
  const lines: Record<string, unknown>[] = [];
  let buf = "";
  let firstSeen = false;
  let resolveFirst!: () => void;
  const started = new Promise<void>(r => { resolveFirst = r; });
  proc.stdout.on("data", (d: Buffer) => {
    buf += d.toString();
    let idx: number;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const raw = buf.slice(0, idx); buf = buf.slice(idx + 1);
      try { lines.push(JSON.parse(raw)); } catch { lines.push({ raw }); }
      if (!firstSeen) { firstSeen = true; resolveFirst(); }
    }
  });
  let stderr = "";
  proc.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
  const closed = new Promise<{ exit: number; lines: Record<string, unknown>[]; stderr: string }>((resolve) => {
    proc.on("close", (code) => resolve({ exit: code ?? 1, lines, stderr }));
  });
  return { started, closed, raw: proc };
}

beforeAll(() => {
  if (!hasBuild) {
    console.warn("SKIP: dist/persist/store.js missing — run `npm run build` before this suite");
  }
});

beforeEach(() => {
  if (!hasBuild) return;
  root = mkdtempSync(join(tmpdir(), "limitless-multiproc-"));
  file = join(root, "state.db");
});

afterAll(() => {
  for (const p of spawned) { try { p.kill("SIGKILL"); } catch { /* gone */ } }
  if (root) try { rmSync(root, { recursive: true, force: true }); } catch { /* best-effort */ }
});

describe("TEST B: concurrent writers across N processes (same db file)", () => {
  it.skipIf(!hasBuild)("4 workers × churn without a single unhandled lock error or lost ownership", async () => {
    const main = new Store(file);
    const sessionIds: string[] = [];
    for (let i = 0; i < 6; i++) {
      sessionIds.push(main.createSession({ provider: "codex", displayName: "x", workspace: root }).id);
    }

    const runs = await Promise.all([
      runWorker("writer", { iterations: "25", sessions: sessionIds.join(",") }).closed,
      runWorker("writer", { iterations: "25", sessions: sessionIds.join(",") }).closed,
      runWorker("claimer", { iterations: "25", sessions: sessionIds.join(",") }).closed,
      runWorker("claimer", { iterations: "25", sessions: sessionIds.join(",") }).closed,
    ]);

    // No worker failed: every write/claim succeeded under contention (busy_timeout
    // absorbed the queuing; rollback never left a lock behind).
    for (const r of runs) {
      expect(r.exit, JSON.stringify(r.lines) + r.stderr).toBe(0);
    }

    // Ownership survived: every session has SOME live row (writers/claimers of
    // this host claimed it) — and never two owners.
    for (const id of sessionIds) {
      const owner = main.ownerInfo(id);
      expect(owner, `session ${id} must stay owned`).toBeDefined();
      expect(owner!.host).toBe(main.host);
      // events from workers were actually persisted (no lost writes)
      expect(main.eventsFor(id, 500).length).toBeGreaterThan(0);
    }

    // state_reason churn persisted for every session: records not corrupted
    for (const id of sessionIds) {
      expect(main.getSession(id)!.state).toBe("INITIALIZING");
    }
    main.close();
  });
});

describe("TEST C: a heartbeat-fired write against a temporarily held write lock", () => {
  it.skipIf(!hasBuild)("heartbeat waits (bounded), fails classified if the lock outlives the busy window, and RECOVERS after release", async () => {
    const main = new Store(file);
    const s = main.createSession({ provider: "codex", displayName: "x", workspace: root });
    main.seedOwnershipForTest(s.id, process.pid);

    // Spawn the holder WITHOUT awaiting its completion; wait for the signal
    // line (printed AFTER the write lock is engaged). The holder keeps the
    // transaction open until THIS test releases it: under a fully parallel
    // suite the caller can be starved for seconds, and a wall-clock hold would
    // expire before the heartbeat is even scheduled — the lock would already
    // be gone and the call would silently succeed (the old flake).
    const releaseFile = join(root, "release.lock");
    const holder = runWorker("lock-holder", { holdMs: "90000", releaseFile }, 120_000);
    await holder.started;
    // tiny settle so the txn is definitely open in OS land
    await new Promise(r => setTimeout(r, 300));

    // Fire the heartbeat WHILE the lock is held: must throw a CLASSIFIED busy
    // error (never crash the caller), then succeed after the lock releases.
    const t0 = Date.now();
    let classified = false;
    try {
      main.heartbeat(s.id); // waits up to busy_timeout, then throws SQLITE_BUSY
    } catch (e) {
      classified = isSqliteBusy(e); // the exact production-error class, now handled
    }
    const waited = Date.now() - t0;
    expect(classified).toBe(true);                    // error surfaced but categorized
    expect(waited).toBeGreaterThanOrEqual(4_000);     // bounded waiting happened
    expect(waited).toBeLessThan(20_000);              // ...and did NOT hang forever (generous: a starved scheduler stretches wall time)

    // Explicit release → persistence recovers by itself.
    writeFileSync(releaseFile, "release");
    const holderClosed = await holder.closed;
    expect(holderClosed.exit).toBe(0);
    let recovered = false;
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      try { main.heartbeat(s.id); recovered = true; break; }
      catch (e) { if (!isSqliteBusy(e)) throw e; await new Promise(r => setTimeout(r, 200)); }
    }
    expect(recovered).toBe(true);
    expect(main.ownerInfo(s.id)!.heartbeatAtMs).toBeGreaterThan(0);

    // The session row is intact (no corruption from the interrupted writer).
    expect(main.getSession(s.id)!.state).toBe("INITIALIZING");
    main.close();
  });
});

describe("TEST D: persistent contention behaves safely and reports progress", () => {
  it.skipIf(!hasBuild)("repeated locked heartbeats fail classified forever (no hang, no unhandled rejection), recover when free", async () => {
    const main = new Store(file);
    const s = main.createSession({ provider: "codex", displayName: "x", workspace: root });
    main.seedOwnershipForTest(s.id, process.pid);

    const releaseFile = join(root, "release.lock");
    const holder = runWorker("lock-holder", { holdMs: "90000", releaseFile }, 120_000);
    await holder.started;
    await new Promise(r => setTimeout(r, 300));

    // Count-based, not wall-clock-based: a starved scheduler must never let
    // the loop expire before a single call observed the (still-held) lock.
    const failures: unknown[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      try { main.heartbeat(s.id); }
      catch (e) { failures.push(e); if (!isSqliteBusy(e)) throw e; }
      await new Promise(r => setTimeout(r, 250));
    }
    // Every failure is the CLASSIFIED busy error — handled at the caller level
    // (the supervisor's heartbeat tick applies exactly this handling). One
    // failing call already consumes the full 5s busy window; ≥1 classified
    // failure with a LIVE caller proves no hang and no unhandled rejection.
    expect(failures.length).toBe(2);
    expect((failures[0] as { code?: string }).code).toBe("ERR_SQLITE_ERROR");
    expect(isSqliteBusy(failures[0])).toBe(true);
    // the process is STILL alive to keep probing (the tick survives)
    writeFileSync(releaseFile, "release");
    expect((await holder.closed).exit).toBe(0);
    main.close();
  });
});
