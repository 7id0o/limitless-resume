/**
 * Multi-process SQLite contention worker (final stabilization TEST B/C/D/J).
 *
 * Imports the BUILT Store (dist/persist/store.js) so N real OS processes hit
 * the same database exactly like supervisor + daemon + CLI + dashboard do.
 *
 * Modes:
 *  writer        — loop of heartbeat + updateSession + appendEvent (control-plane-like churn)
 *  claimer       — claimSession race participant; after a win, writes events
 *  lock-holder   — holds a raw BEGIN IMMEDIATE write transaction until released (TEST C/D)
 *
 * Exit 0 on success; exit 1 (+ last error on stdout) on a real failure, e.g.
 * an unclassified "database is locked" leak.
 */
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, v, i, arr) => {
  if (v.startsWith("--")) acc.push([v.slice(2), arr[i + 1]]);
  return acc;
}, []));

const mode = args.mode;
const db = args.db;
const iterations = Number(args.iterations ?? 30);
const sessions = (args.sessions ?? "").split(",").filter(Boolean);

function out(obj) { process.stdout.write(JSON.stringify(obj) + "\n"); }

const distUrl = new URL("../../dist/persist/store.js", import.meta.url);
const { Store } = await import(distUrl.href);

try {
  if (mode === "lock-holder") {
    const raw = new DatabaseSync(db);
    raw.exec(`PRAGMA busy_timeout = 1000;`);
    raw.exec("BEGIN IMMEDIATE");
    raw.prepare(`CREATE TABLE IF NOT EXISTS contention_probe (v INTEGER)`).run();
    raw.prepare(`INSERT INTO contention_probe VALUES (1)`).run();
    // Hold until the test releases the lock (releaseFile appears) or the
    // fallback deadline passes. Callers can be starved for seconds under a
    // parallel suite; a wall-clock hold races them into observing no lock at
    // all, so the release must be driven by the test, not by elapsed time.
    const holdMs = Number(args.holdMs ?? 7000);
    const releaseFile = args.releaseFile;
    out({ started: true, holdMs, releaseFile: releaseFile ?? null });
    const deadline = Date.now() + holdMs;
    while (Date.now() < deadline) {
      if (releaseFile && existsSync(releaseFile)) break;
      await new Promise(r => setTimeout(r, 100));
    }
    raw.exec("COMMIT");
    raw.close();
    out({ done: true });
    process.exit(0);
  }

  if (mode === "writer" || mode === "claimer") {
    const store = new Store(db);
    const claims = [];
    const failures = [];
    for (let i = 0; i < iterations; i++) {
      for (const sid of sessions) {
        const claimed = store.claimSession(sid, { heartbeatMs: 15_000 });
        claims.push(claimed);
        try {
          store.heartbeat(sid);
          store.updateSession(sid, { stateReason: `worker ${process.pid} iter ${i}` });
          store.appendEvent({ sessionId: sid, kind: "INFO", confidence: 1, source: "worker", summary: `worker ${process.pid} event ${i}` });
          if (mode === "claimer") store.createResumeOp({ sessionId: sid, command: "probe", continuationHash: "h", state: "committed", committedAtMs: Date.now(), deliveryMode: "exec-resume" });
        } catch (e) {
          failures.push(String(e?.message || e));
        }
      }
      await new Promise(r => setTimeout(r, 5));
    }
    store.close();
    out({ done: true, pid: process.pid, claimedTrue: claims.filter(Boolean).length, claimedTotal: claims.length, failureCount: failures.length });
    if (failures.length > 0) {
      out({ failures: failures.slice(0, 5) });
      process.exit(1);
    }
    process.exit(0);
  }

  out({ error: `unknown mode ${mode}` });
  process.exit(2);
} catch (e) {
  out({ fatal: String(e?.stack || e) });
  process.exit(1);
}
