import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import type { EventKind, ResumeOp, ResumeOpState, SessionRecord, SessionState } from "../core/types.ts";
import { isTerminal } from "../core/stateMachine.ts";
import { MAX_UNATTENDED_MS } from "../core/unattended.ts";

/**
 * Durable state. node:sqlite with transactional writes. One active
 * supervisor *owner* per session; ownership uses host+pid(+owner process start
 * time)+heartbeat so a restart never yields two supervisors resuming the same
 * task.
 *
 * Concurrency design:
 *  - WAL journal mode + bounded busy_timeout on every connection.
 *  - All multi-statement writes run through `withTransaction` (BEGIN IMMEDIATE
 *    → work → COMMIT, with a guaranteed ROLLBACK on any failure), so a failed
 *    statement can NEVER leave the connection holding the database lock.
 *  - Ownership claims are decided INSIDE the write transaction: two competing
 *    processes serialize through SQLite itself, not through a check-then-write
 *    window.
 */

/** Epoch ms at which the current process started (PID-reuse fencing). */
const PROCESS_START_MS = Date.now() - Math.round(process.uptime() * 1000);

export interface EventRow {
  id: number;
  sessionId: string;
  atMs: number;
  kind: EventKind;
  confidence: number;
  source: string;
  summary: string;
  raw?: string;
}

/**
 * SQLite busy_timeout: a statement contending for the write lock is retried
 * by SQLite itself for up to this long (bounded, C-level; never an infinite
 * loop). Same value as the scheduler heartbeat cadence band — writer queuing
 * stays well under any user-observable delay.
 */
export const SQLITE_BUSY_TIMEOUT_MS = 5_000;

/**
 * Ownership verdict for an existing `ownership` row, computed by the same
 * classifier that gates BOTH `claimSession()` and `findOrphanable()` (a
 * take-over is allowed in exactly the verdicts `claimAllows` admits).
 *
 *  - self                  row was written by THIS process (host+pid+start token).
 *  - owner-dead-same-pid   row pid is OUR pid with a foreign start token: the
 *                          writer was a previous life of this pid and is
 *                          PROVABLY dead (an OS pid never has two live owners).
 *  - owner-dead            same host, recorded pid is not running → safe claim.
 *  - owner-alive-fresh     live owner, heartbeat fresh → never contested.
 *  - owner-alive-stale     LIVE owner whose heartbeat is stale → AMBIGUOUS
 *                          (unresponsive or reused pid); a stale heartbeat
 *                          alone must NEVER authorize taking over a process
 *                          that is demonstrably still running. Refused;
 *                          reconciliation is human intervention, never a
 *                          second supervisor on the same agent.
 *  - owner-remote-*        another host: pid liveness cannot be probed from
 *                          here; the heartbeat freshness band is the only
 *                          signal (documented cross-host limitation).
 */
export type OwnershipVerdict =
  | "self"
  | "owner-dead-same-pid"
  | "owner-dead"
  | "owner-alive-fresh"
  | "owner-alive-stale"
  | "owner-remote-fresh"
  | "owner-remote-stale";

/** The verdicts under which a take-over is SAFE. Everything else refuses. */
export function claimAllows(v: OwnershipVerdict): boolean {
  return v === "self" || v === "owner-dead-same-pid" || v === "owner-dead" || v === "owner-remote-stale";
}

type SqliteErrorLike = { code?: string; errcode?: number; errstr?: string; message?: string; cause?: unknown };

/** Walk an error/cause chain (withTransaction attaches the original as cause). */
function sqliteErrorChain(e: unknown): SqliteErrorLike[] {
  const chain: SqliteErrorLike[] = [];
  let cur: unknown = e;
  for (let i = 0; i < 6 && cur && typeof cur === "object"; i++) {
    chain.push(cur as SqliteErrorLike);
    cur = (cur as SqliteErrorLike).cause;
  }
  return chain;
}

/** Classify a SQLite contention error (SQLITE_BUSY=5 / SQLITE_LOCKED=6). */
export function isSqliteBusy(e: unknown): boolean {
  for (const err of sqliteErrorChain(e)) {
    if (err.errcode === 5 || err.errcode === 6) return true;
    // node:sqlite may expose the extended code only in the message; keep the
    // textual fallback, but never require one exact JS error class.
    const msg = `${err.errstr ?? ""} ${err.message ?? ""}`;
    if (/\bSQLITE_(?:BUSY|LOCKED)\b|database (?:table )?(?:is )?locked|database is busy/i.test(msg)) return true;
  }
  return false;
}

function failStatus(e: unknown): string {
  const chain = sqliteErrorChain(e);
  // Prefer the deepest SQLite-shaped error: the wrapper describes the operation,
  // while the cause carries the actionable code/message.
  const err = chain.find(x => x.errcode !== undefined) ?? chain[0];
  return err ? `${err.code ?? "?"} (errcode ${err.errcode ?? "?"}): ${err.errstr ?? err.message ?? "unknown"}` : "unknown error";
}

/**
 * Preserve SQLite's machine-readable fields when wrapping a write failure.
 * Without this, `initializeSchemaSafe()` cannot classify a busy timeout and
 * exits its retry loop after the first attempt.
 */
function writeError(op: string, e: unknown, rollbackFailed: boolean): Error {
  const detail = failStatus(e);
  const suffix = rollbackFailed ? " [rollback failed; connection closed to avoid a leaked write lock]" : "";
  const wrapped = new Error(`store write "${op}" failed: ${detail}${suffix}`, { cause: e });
  const root = sqliteErrorChain(e).find(x => x.errcode !== undefined) ?? sqliteErrorChain(e)[0];
  if (root?.code !== undefined) (wrapped as Error & { code?: string }).code = root.code;
  if (root?.errcode !== undefined) (wrapped as Error & { errcode?: number }).errcode = root.errcode;
  if (root?.errstr !== undefined) (wrapped as Error & { errstr?: string }).errstr = root.errstr;
  return wrapped;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  provider_version TEXT,
  display_name TEXT,
  session_ref TEXT,
  workspace TEXT NOT NULL,
  task_ref TEXT,
  state TEXT NOT NULL,
  state_reason TEXT,
  last_kind TEXT,
  last_confidence REAL,
  reset_at_ms INTEGER,
  reset_basis TEXT,
  satisfied_reset_at_ms INTEGER,
  retry_count INTEGER NOT NULL DEFAULT 0,
  usage_window INTEGER NOT NULL DEFAULT 0,
  next_wake_at_ms INTEGER,
  wake_reason TEXT,
  budget_expires_at_ms INTEGER,
  unattended_started_at_ms INTEGER,
  resume_op_id TEXT,
  resume_op_state TEXT,
  last_error TEXT,
  master_argv TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  log_path TEXT,
  detach_pid INTEGER,
  host TEXT,
  resume_after_child_exit INTEGER NOT NULL DEFAULT 0,
  archived_at_ms INTEGER
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  at_ms INTEGER NOT NULL,
  kind TEXT NOT NULL,
  confidence REAL NOT NULL,
  source TEXT NOT NULL,
  summary TEXT NOT NULL,
  raw TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_session ON events (session_id, id);
CREATE TABLE IF NOT EXISTS resume_ops (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  command TEXT NOT NULL,
  continuation_hash TEXT NOT NULL,
  state TEXT NOT NULL,
  committed_at_ms INTEGER NOT NULL,
  delivered_at_ms INTEGER,
  ack_at_ms INTEGER,
  delivery_mode TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at_ms INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT
);
CREATE TABLE IF NOT EXISTS ownership (
  session_id TEXT PRIMARY KEY,
  owner_host TEXT NOT NULL,
  owner_pid INTEGER NOT NULL,
  owner_pid_start_ms INTEGER NOT NULL,
  heartbeat_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS control_requests (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  action TEXT NOT NULL,
  by_pid INTEGER,
  status TEXT NOT NULL,
  detail TEXT,
  created_at_ms INTEGER NOT NULL,
  completed_at_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_control_pending ON control_requests (session_id, status);
`;

/** One explicit user-authorized budget extension is bounded. */
export const MAX_BUDGET_EXTENSION_MS = MAX_UNATTENDED_MS;

export interface BudgetExtension {
  previousDeadlineMs: number;
  newDeadlineMs: number;
  state: SessionState;
  resetAtMs?: number;
  nextWakeAtMs?: number;
  sessionRef?: string;
}

/** Cross-process control-plane request (CLI → owning supervisor). */
export interface ControlRequest {
  id: string;
  sessionId: string;
  action: "cancel" | "pause" | "resume";
  byPid?: number;
  status: "pending" | "done" | "failed";
  detail?: string;
  createdAtMs: number;
  completedAtMs?: number;
}

export interface CreateSessionInput {
  provider: string;
  providerVersion?: string;
  displayName: string;
  workspace: string;
  taskRef?: string;
  sessionRef?: string;
  state?: SessionState;
  masterArgv?: string;
  logPath?: string;
  taskPrompt?: string;
}

export class Store {
  readonly file: string;
  /** Result of the most recent claimSession() call (diagnostics/tests). */
  lastClaimResult: { allowed: boolean; verdict: OwnershipVerdict; detail: string } | undefined;
  private readOnly = false;
  private archivedColumn: boolean | undefined;
  private db: DatabaseSync;
  readonly host: string = os.hostname();

  private isClosed = false;
  /** Guard for nested withTransaction calls (nested writes join the open txn). */
  private txDepth = 0;

  /** Epoch ms at which THIS process started — ownership fencing token. */
  readonly processStartMs = PROCESS_START_MS;

  constructor(file: string, opts: { readOnly?: boolean } = {}) {
    this.file = resolve(file);
    if (opts.readOnly) this.readOnly = true;
    mkdirSync(dirname(this.file), { recursive: true });
    this.db = new DatabaseSync(this.file);
    // Bounded SQLite contention handling FIRST — every later statement (including
    // BEGIN IMMEDIATE below) waits up to this long for the write lock instead of
    // failing instantly with "database is locked".
    this.db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);
    if (!this.readOnly) {
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = NORMAL;");
    }
    try {
      this.initializeSchemaSafe();
    } catch (e) {
      // A half-constructed Store must not leak a live SQLite handle/WAL lock
      // (especially on Windows, where an open handle blocks file replacement).
      this.isClosed = true;
      try { this.db.close(); } catch { /* already closed */ }
      throw e;
    }
  }

  /** True when this Store was opened read-only (writes are rejected). */
  get openedReadOnly(): boolean {
    return this.readOnly;
  }

  /**
   * Schema creation + column migration:
   *  - runs inside BEGIN IMMEDIATE so concurrent process startups serialize
   *    (a contending writer waits via busy_timeout, then retries);
   *  - pure `IF NOT EXISTS` / ADD COLUMN DDL — idempotent, retry-safe, and
   *    never destructive to existing rows;
   *  - an up-to-date database gets a no-op write transaction (ordinary readers
   *    acquire no long-lived write locks);
   *  - failures are explicit: retried a bounded number of times, then rethrown
   *    with an actionable message (no blanket suppression; no half-open txn).
   */
  private initializeSchemaSafe(): void {
    let lastError: string | undefined;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        this.withTransaction(() => {
          this.db.exec(SCHEMA);
          this.migrateColumns();
        }, "init schema");
        return;
      } catch (e) {
        // withTransaction already rolled back — the connection is usable again.
        lastError = failStatus(e);
        if (this.readOnly) {
          // Read-only connections: DATA writes and no-op schema attempts are
          // impossible by design. Two legitimate bootstrap cases remain:
          //  1. schema ALREADY complete → nothing to do (the normal display
          //     command against an initialized database: zero DDL, zero locks);
          //  2. file ABSENT OR EMPTY (first-run `limitless sessions`/`doctor` on
          //     a fresh install) → create the schema ONCE, directly (no
          //     data writes; concurrent creators serialize via SQLite DDL
          //     locking + busy_timeout). An EXISTING non-empty database missing
          //     schema is a real problem and stays a hard error.
          if (this.schemaPresent()) return;
          if (this.fileMissingOrEmpty()) {
            this.db.exec(SCHEMA);
            this.migrateColumns();
            return;
          }
          throw new Error(`read-only Store found a non-empty database without expected schema on ${this.file}: ${lastError ?? "schema absent"} — the file may be corrupt or from a different tool; nothing was deleted`);
        }
        if (!this.ensureOpen()) throw e; // closed underneath us: surface immediately
        if (!isSqliteBusy(e) || attempt === 3) break;
      }
    }
    throw new Error(`state database initialization failed on ${this.file}: ${lastError ?? "unknown"} — close other processes using this database and retry (the file is preserved; nothing was deleted)`);
  }

  /** File missing or zero bytes (read-only bootstrap eligibility). */
  private fileMissingOrEmpty(): boolean {
    try { const st = statSync(this.file); return st.size === 0; }
    catch { return true; } // ENOENT
  }

  /** True when every structural table exists (read-only verification path). */
  private schemaPresent(): boolean {
    const required = ["sessions", "events", "resume_ops", "audit", "ownership"];
    try {
      const rows = this.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as unknown as Array<{ name: string }>;
      return required.every(t => rows.some(r => r.name === t));
    } catch {
      return false;
    }
  }

  /**
   * Transaction wrapper used by EVERY multi-statement write. Guarantees:
   *  - BEGIN IMMEDIATE (take the write lock up front — no deferred-upgrade
   *    deadlock);
   *  - COMMIT on success;
   *  - ROLLBACK on any failure, so a constraint violation or contention error
   *    can never leave this connection half-open holding the lock that makes
   *    OTHER processes' heartbeats fail with "database is locked";
   *  - no internal retries: SQLite busy_timeout absorbs short contention and
   *    the heartbeat cadence retries at a higher level.
   */
  private withTransaction<T>(fn: () => T, op: string): T {
    if (this.txDepth > 0) {
      // Nested invocation (method calling another writing method): run inside
      // the caller's transaction — one commit at the outermost level.
      return fn();
    }
    if (!this.ensureOpen()) throw new Error(`store is closed (${op})`);
    this.assertWritable(op);
    this.db.exec("BEGIN IMMEDIATE");
    this.txDepth = 1;
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      // GUARANTEED rollback (also when the failure happened mid-statement).
      let rollbackFailed = false;
      try {
        if (this.db.isTransaction) this.db.exec("ROLLBACK");
      } catch {
        // A failed ROLLBACK leaves the connection holding the write lock
        // forever. Closing is the only safe recovery; the caller sees a closed
        // store (and `initializeSchemaSafe` surfaces the original failure).
        rollbackFailed = true;
        this.isClosed = true;
        try { this.db.close(); } catch { /* already gone */ }
      }
      throw writeError(op, e, rollbackFailed);
    } finally {
      this.txDepth = 0;
    }
  }

  /** Read-only connections reject writes with a clear, actionable error. */
  private assertWritable(op: string): void {
    if (this.readOnly) {
      throw new Error(`state database is open read-only (${op}) — control-plane and supervision operations need a writable state store`);
    }
  }

  /**
   * Idempotent column migration for databases created before these fields
   * existed. Existing user data is preserved (pure ADD COLUMN).
   */
  private migrateColumns(): void {
    const have = new Set(
      (this.db.prepare("PRAGMA table_info(sessions)").all() as unknown as Array<{ name: string }>).map(c => c.name)
    );
    const add = (col: string, ddl: string): void => {
      if (!have.has(col)) this.db.exec(`ALTER TABLE sessions ADD COLUMN ${col} ${ddl}`);
      // Concurrent startup is serialized by BEGIN IMMEDIATE inside
      // initializeSchemaSafe; a legit missing column is added exactly once and
      // unexpected ALTER failures propagate (no silent suppression).
    };
    add("task_prompt", "TEXT");
    add("resume_count", "INTEGER NOT NULL DEFAULT 0");
    add("fp_at_quota", "TEXT");
    add("manual_wake", "INTEGER NOT NULL DEFAULT 0");
    add("adapter_args", "TEXT");
    add("satisfied_reset_at_ms", "INTEGER");
    add("resume_after_child_exit", "INTEGER NOT NULL DEFAULT 0");
    add("archived_at_ms", "INTEGER");
    add("continuation_message", "TEXT");
    this.db.exec(`CREATE TABLE IF NOT EXISTS control_requests (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      action TEXT NOT NULL,
      by_pid INTEGER,
      status TEXT NOT NULL,
      detail TEXT,
      created_at_ms INTEGER NOT NULL,
      completed_at_ms INTEGER
    )`);
  }

  /**
   * Reliable closure: any procedurally-open transaction is rolled back
   * first, then the handle is closed — supervisor teardown / Ctrl+C never
   * leaves a WAL lock pattern behind.
   */
  close(): void {
    this.isClosed = true;
    try { if (this.db.isTransaction) this.db.exec("ROLLBACK"); } catch { /* best effort */ }
    try { this.db.close(); } catch { /* already closed */ }
  }

  /** True when the database handle is usable. Late callbacks after close no-op silently. */
  private ensureOpen(): boolean {
    return !this.isClosed;
  }

  /* ---------- change notifications (control-plane SSE; no polling) ---------- */

  private changeListeners: Array<() => void> = [];
  private changeQueued = false;

  /**
   * Subscribes to session-affecting writes. Callbacks are invoken COALESCED
   * (a burst of writes yields one call) on the macrotask queue — subscribers
   * push UI updates without reading the database themselves.
   */
  onChange(cb: () => void): () => void {
    this.changeListeners.push(cb);
    return () => { this.changeListeners = this.changeListeners.filter(x => x !== cb); };
  }

  private notifyChange(): void {
    if (this.changeQueued || this.changeListeners.length === 0) return;
    this.changeQueued = true;
    setTimeout(() => {
      this.changeQueued = false;
      for (const cb of [...this.changeListeners]) {
        try { cb(); } catch { if (process.env.LIMITLESS_CTL_DEBUG) console.error("[store] change listener failed:"); }
      }
    }, 25);
  }

  /* ---------- sessions ---------- */

  /** Cached column probe for safe reads against pre-migration databases. */
  private hasSessionColumn(name: string): boolean {
    if (name === "archived_at_ms" && this.archivedColumn !== undefined) return this.archivedColumn;
    const columns = (this.db.prepare("PRAGMA table_info(sessions)").all() as unknown as Array<{ name: string }>).map(c => c.name);
    if (name === "archived_at_ms") this.archivedColumn = columns.includes(name);
    return columns.includes(name);
  }

  createSession(input: CreateSessionInput): SessionRecord {
    const id = randomUUID();
    const now = Date.now();
    this.withTransaction(() => {
      this.db.prepare(
        `INSERT INTO sessions (id, provider, provider_version, display_name, session_ref, workspace, task_ref, task_prompt, state, master_argv, log_path, host, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(id, input.provider, input.providerVersion ?? null, input.displayName, input.sessionRef ?? null,
        input.workspace, input.taskRef ?? null, input.taskPrompt ?? null, input.state ?? "INITIALIZING", input.masterArgv ?? null,
        input.logPath ?? null, this.host, now, now);
    }, "createSession");
    this.notifyChange();
    return this.getSession(id)!;
  }

  getSession(id: string): SessionRecord | undefined {
    if (!this.ensureOpen()) return undefined;
    const row = this.db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return rowToSession(row);
  }

  findSessions(filter: { provider?: string; state?: SessionState; includeArchived?: boolean } = {}): SessionRecord[] {
    const clauses: string[] = []; const args: unknown[] = [];
    if (filter.provider) { clauses.push("provider = ?"); args.push(filter.provider); }
    if (filter.state) { clauses.push("state = ?"); args.push(filter.state); }
    // Read-only commands may inspect a pre-migration database. Never reference
    // a column that has not been added yet; writable stores migrate on open.
    if (filter.includeArchived !== true && this.hasSessionColumn("archived_at_ms")) {
      clauses.push("archived_at_ms IS NULL");
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    if (!this.ensureOpen()) { void args; return []; }
    const rows = this.db.prepare(`SELECT * FROM sessions ${where} ORDER BY created_at_ms DESC`).all(...(args as string[])) as Record<string, unknown>[];
    return rows.map(rowToSession);
  }

  findWaitingNeedingWake(now: number): SessionRecord[] {
    if (!this.ensureOpen()) return [];
    // PAUSED sessions are NEVER auto-reactivated (spec: user intent wins over wakers).
    const rows = this.db.prepare(
      `SELECT * FROM sessions WHERE state = 'WAITING_FOR_RESET' AND next_wake_at_ms IS NOT NULL AND next_wake_at_ms <= ? ORDER BY next_wake_at_ms ASC`
    ).all(now) as Record<string, unknown>[];
    return rows.map(rowToSession);
  }

  /**
   * Sessions eligible for restart recovery (daemon discovery path). Includes
   * EVERY recoverable nonterminal state — RUNNING/RESUMING/CHECKING_AVAILABILITY/
   * RATE_LIMITED orphans were previously invisible to recovery and stayed
   * stranded. Excludes explicitly PAUSED and WAITING_FOR_USER rows (user
   * intent / manual intervention required) and all terminal states. The
   * returned set is ownership-filtered: a row whose owner is alive AND
   * heartbeat-fresh is never admitted, so a live supervisor's session cannot
   * be stolen or duplicated.
   */
  findOrphanable(heartbeatMs = 45_000): SessionRecord[] {
    if (!this.ensureOpen()) return [];
    const rows = this.db.prepare(
      `SELECT * FROM sessions
       WHERE (state IN ('WAITING_FOR_RESET','INITIALIZING','RUNNING','RESUMING','CHECKING_AVAILABILITY','RATE_LIMITED')
              OR (state = 'WAITING_FOR_USER' AND resume_after_child_exit = 1))
              AND archived_at_ms IS NULL
       ORDER BY created_at_ms ASC`
    ).all() as Record<string, unknown>[];
    const now = Date.now();
    // Discovery is gated by the SAME verdict classifier claimSession() uses:
    // a session with a LIVE same-host owner is never recoverable — even when
    // its heartbeat went stale (policy: stale heartbeat ≠ dead supervisor;
    // takeover of a demonstrably live process = the duplicate-supervisor
    // conflict). Remote-host rows keep the heartbeat-only signal.
    return rows.map(rowToSession).filter(s => {
      const o = this.db.prepare(`SELECT * FROM ownership WHERE session_id = ?`).get(s.id) as Record<string, unknown> | undefined;
      return claimAllows(this.classifyOwnershipRow(o, this.host, heartbeatMs, now));
    });
  }

  updateSession(id: string, patch: Partial<SessionRecord>): SessionRecord {
    if (!this.ensureOpen()) {
      // Store already closed (e.g. supervisor stopped): late updates do not persist.
      return { ...patch, id, provider: (patch.provider ?? "unknown"), workspace: (patch.workspace ?? ""), state: (patch.state ?? "FAILED"), createdAtMs: 0, updatedAtMs: 0 } as SessionRecord;
    }
    const merged = this.withTransaction(() => {
      const cur = this.getSession(id);
      if (!cur) throw new Error(`session not found: ${id}`);
      const m = { ...cur, ...patch, id, createdAtMs: cur.createdAtMs, updatedAtMs: Date.now() };
      this.db.prepare(
        `UPDATE sessions SET
          provider=?, provider_version=?, display_name=?, session_ref=?, workspace=?, task_ref=?,
          state=?, state_reason=?, last_kind=?, last_confidence=?, reset_at_ms=?, reset_basis=?,
          satisfied_reset_at_ms=?,
          retry_count=?, usage_window=?, next_wake_at_ms=?, wake_reason=?, budget_expires_at_ms=?,
          unattended_started_at_ms=?,
          resume_op_id=?, resume_op_state=?, last_error=?, master_argv=?,
          log_path=?, detach_pid=?, task_prompt=?, resume_count=?, updated_at_ms=?,
          manual_wake=?, adapter_args=?, resume_after_child_exit=?, archived_at_ms=?,
          continuation_message=?
         WHERE id=?`
      ).run(
        m.provider, m.providerVersion ?? null, m.displayName, m.sessionRef ?? null,
        m.workspace, m.taskRef ?? null, m.state, m.stateReason ?? null,
        m.lastKind ?? null, m.lastConfidence ?? null, m.resetAtMs ?? null,
        m.resetBasis ?? null, m.satisfiedResetAtMs ?? null, m.retryCount, m.usageWindow, m.nextWakeAtMs ?? null,
        m.wakeReason ?? null, m.budgetExpiresAtMs ?? null, m.unattendedStartedAtMs ?? null,
        m.resumeOpId ?? null, m.resumeOpState ?? null, m.lastError ?? null,
        m.masterArgv ?? null, m.logPath ?? null, m.detachPid ?? null,
        m.taskPrompt ?? null, m.resumeCount, m.updatedAtMs,
        m.manualWake === true ? 1 : 0,
        m.adapterArgs === undefined ? null : JSON.stringify(m.adapterArgs),
        m.resumeAfterChildExit === true ? 1 : 0,
        m.archivedAtMs ?? null,
        m.continuationMessage ?? null,
        id
      );
      return m;
    }, "updateSession");
    this.notifyChange();
    return merged;
  }

  /**
   * Per-window continuation message override. Empty clears the override so
   * the session falls back to the global `resume.continuationMessage` value.
   * The message text is never copied into the audit trail.
   */
  setSessionContinuationMessage(id: string, message: string, actor = "user"): { ok: boolean; detail: string; message: string } {
    if (!this.ensureOpen()) throw new Error("store closed");
    if (typeof message !== "string") throw new Error("message must be text");
    const rec = this.getSession(id);
    if (!rec) throw new Error(`session not found: ${id}`);
    if (rec.archivedAtMs) throw new Error("archived sessions are history only");
    const clean = message.trim();
    if (clean.length > 2000) throw new Error("message must be 2000 characters or fewer");
    this.updateSession(id, { continuationMessage: clean || undefined });
    this.audit(
      "continuation-message",
      `session=${id} actor=${actor} ${clean ? `custom message saved (${clean.length} chars)` : "custom message cleared; uses settings default"}`,
      "user",
    );
    return {
      ok: true,
      detail: clean ? "Message for this window saved" : "Cleared — this window uses the default message",
      message: clean,
    };
  }

  /**
   * Explicit user-authorized extension of ONE session's unattended runtime
   * cap. This is narrow: it never changes state, reset evidence,
   * wake time, retry/window counters, or the provider conversation id, and it
   * never starts a continuation. A PAUSED/WAITING session stays exactly where
   * it was; the user must still resume explicitly. The conditional UPDATE makes
   * two concurrent extensions serialize without silently compounding.
   */
  extendSessionBudget(id: string, extendMs: number, actor = "user"): BudgetExtension {
    if (!this.ensureOpen()) throw new Error("store closed");
    if (!Number.isFinite(extendMs) || extendMs < 60_000 || extendMs > MAX_BUDGET_EXTENSION_MS) {
      throw new Error(`extension must be between 1 minute and ${MAX_BUDGET_EXTENSION_MS / 3_600_000} days`);
    }
    const rec = this.getSession(id);
    if (!rec) throw new Error(`session not found: ${id}`);
    if (rec.archivedAtMs) throw new Error("archived sessions cannot be extended; this is history only");
    if (isTerminal(rec.state)) throw new Error(`session already terminal (${rec.state})`);
    if (rec.budgetExpiresAtMs === undefined) throw new Error("session has no unattended budget to extend");
    const previous = rec.budgetExpiresAtMs;
    const next = previous + extendMs;
    if (next <= Date.now()) throw new Error("proposed budget deadline is not in the future; choose a larger extension");
    const now = Date.now();
    const changed = this.withTransaction(() => {
      const r = this.db.prepare(
        `UPDATE sessions SET budget_expires_at_ms = ?, updated_at_ms = ?
         WHERE id = ? AND budget_expires_at_ms = ?`
      ).run(next, now, id, previous);
      return Number(r.changes) === 1;
    }, "extendSessionBudget");
    if (!changed) throw new Error("budget changed concurrently; re-read the session and retry (nothing was extended)");
    this.audit(
      "budget-extended",
      `session=${id} actor=${actor} previous=${new Date(previous).toISOString()} proposed=${new Date(next).toISOString()} extensionMs=${extendMs}; state/resetAtMs/nextWakeAtMs/retryCount/usageWindow/sessionRef unchanged`,
      "user",
    );
    this.notifyChange();
    return {
      previousDeadlineMs: previous,
      newDeadlineMs: next,
      state: rec.state,
      resetAtMs: rec.resetAtMs,
      nextWakeAtMs: rec.nextWakeAtMs,
      sessionRef: rec.sessionRef,
    };
  }

  /**
   * Safe archive: hide a parked/terminal session from live counts WITHOUT
   * killing a child, deleting events, or touching the provider conversation.
   * Active or recoverable work is refused explicitly.
   */
  archiveSession(id: string): SessionRecord {
    const rec = this.getSession(id);
    if (!rec) throw new Error(`session not found: ${id}`);
    if (rec.detachPid && isPidAlive(rec.detachPid)) {
      throw new Error(`refusing to archive ${id}: agent pid ${rec.detachPid} is still alive; close it or pause first`);
    }
    if (["INITIALIZING", "RUNNING", "RESUMING", "CHECKING_AVAILABILITY", "RATE_LIMITED", "WAITING_FOR_RESET"].includes(rec.state)) {
      throw new Error(`refusing to archive ${id}: state ${rec.state} is still live or scheduled; pause/cancel it first`);
    }
    if (rec.resumeAfterChildExit || (rec.nextWakeAtMs !== undefined && rec.nextWakeAtMs > Date.now())) {
      throw new Error(`refusing to archive ${id}: an active recovery plan is persisted; resolve or cancel it first`);
    }
    const updated = this.updateSession(id, { archivedAtMs: Date.now() });
    this.audit("archive", `session=${id} state=${rec.state}; history only, provider conversation untouched`);
    return updated;
  }

  /* ---------- events ---------- */

  appendEvent(e: { sessionId: string; kind: EventKind; confidence: number; source: string; summary: string; raw?: string; atMs?: number }): number {
    if (!this.ensureOpen()) return -1;
    const id = this.withTransaction(() => {
      const r = this.db.prepare(
        `INSERT INTO events (session_id, at_ms, kind, confidence, source, summary, raw) VALUES (?,?,?,?,?,?,?)`
      ).run(e.sessionId, e.atMs ?? Date.now(), e.kind, e.confidence, e.source, e.summary, e.raw ?? null);
      return Number(r.lastInsertRowid);
    }, "appendEvent");
    this.notifyChange();
    return id;
  }

  eventsFor(sessionId: string, limit = 200): EventRow[] {
    if (!this.ensureOpen()) return [];
    const rows = this.db.prepare(
      `SELECT * FROM events WHERE session_id = ? ORDER BY id DESC LIMIT ?`
    ).all(sessionId, limit) as unknown as Array<Record<string, unknown>>;
    return rows.reverse().map(r => ({
      id: Number(r.id),
      sessionId: r.session_id as string,
      atMs: Number(r.at_ms),
      kind: r.kind as EventRow["kind"],
      confidence: Number(r.confidence),
      source: r.source as string,
      summary: r.summary as string,
      raw: (r.raw ?? undefined) as string | undefined,
    }));
  }

  /* ---------- resume ops (at-most-once ledger) ---------- */

  createResumeOp(op: Omit<ResumeOp, "id"> & { id?: string }): ResumeOp {
    const full: ResumeOp = { ...op, id: op.id ?? randomUUID() } as ResumeOp;
    this.withTransaction(() => {
      this.db.prepare(
        `INSERT INTO resume_ops (id, session_id, command, continuation_hash, state, committed_at_ms, delivered_at_ms, ack_at_ms, delivery_mode)
         VALUES (?,?,?,?,?,?,?,?,?)`
      ).run(full.id, full.sessionId, full.command, full.continuationHash, full.state, full.committedAtMs,
        full.deliveredAtMs ?? null, full.ackAtMs ?? null, full.deliveryMode);
    }, "createResumeOp");
    return full;
  }

  updateResumeOp(id: string, patch: Partial<Pick<ResumeOp, "state" | "deliveredAtMs" | "ackAtMs">>): void {
    if (!this.ensureOpen()) return; // late callbacks after close no-op
    try {
      this.withTransaction(() => {
        const cur = this.db.prepare(`SELECT * FROM resume_ops WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
        if (!cur) throw new Error(`resume op not found: ${id}`);
        this.db.prepare(`UPDATE resume_ops SET state=?, delivered_at_ms=?, ack_at_ms=? WHERE id=?`).run(
          (patch.state ?? (cur.state as ResumeOpState)),
          ((patch.deliveredAtMs ?? (cur.delivered_at_ms as number | undefined)) ?? null) as number | null,
          ((patch.ackAtMs ?? (cur.ack_at_ms as number | undefined)) ?? null) as number | null,
          id
        );
      }, "updateResumeOp");
    } catch (e) {
      if (!this.ensureOpen()) return; // closing raced an in-flight callback
      throw e;
    }
  }

  resumeOp(id: string): ResumeOp | undefined {
    if (!this.ensureOpen()) return undefined; // late stream callbacks after close no-op
    const row = this.db.prepare(`SELECT * FROM resume_ops WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      id: row.id as string, sessionId: row.session_id as string, command: row.command as string,
      continuationHash: row.continuation_hash as string, state: row.state as ResumeOpState,
      committedAtMs: row.committed_at_ms as number, deliveredAtMs: (row.delivered_at_ms ?? undefined) as number | undefined,
      ackAtMs: (row.ack_at_ms ?? undefined) as number | undefined, deliveryMode: row.delivery_mode as ResumeOp["deliveryMode"],
    };
  }

  lastUnconfirmedResumeOp(sessionId: string): ResumeOp | undefined {
    if (!this.ensureOpen()) return undefined;
    const row = this.db.prepare(
      `SELECT * FROM resume_ops WHERE session_id = ? AND state = 'sent-unconfirmed' ORDER BY committed_at_ms DESC LIMIT 1`
    ).get(sessionId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return this.resumeOp(row.id as string);
  }

  /* ---------- ownership ---------- */

  /**
   * Classify an existing ownership row (read-only, in-transaction caller).
   * See the OwnershipVerdict doc for the safety policy. `owner_pid_start_ms`
   * is the WRITER's process-start epoch — when the pid is ours, a mismatch
   * PROVES the writer (a previous life of our pid) is gone.
   */
  private classifyOwnershipRow(
    cur: Record<string, unknown> | undefined,
    host: string,
    heartbeatMs: number,
    now: number
  ): OwnershipVerdict {
    if (!cur) return "self"; // unowned: trivially claimable by definition
    const rowHost = String(cur.owner_host);
    const rowPid = Number(cur.owner_pid);
    const rowStartMs = Number(cur.owner_pid_start_ms ?? 0);
    const fresh = (now - Number(cur.heartbeat_at_ms)) < heartbeatMs * 3;
    if (rowHost === host && rowPid === process.pid) {
      // Our pid: the recorded writer either IS this process (start token
      // matches) or was a previous life of this pid (provably terminated).
      return rowStartMs === this.processStartMs ? "self" : "owner-dead-same-pid";
    }
    if (rowHost === host) {
      const alive = isPidAlive(rowPid);
      if (!alive) return "owner-dead";
      // Policy: a stale heartbeat alone must not transfer
      // ownership from a DEMONSTRABLY LIVE process. Fresh or stale, a live
      // same-host owner is never contested — staleness alone cannot distinguish
      // "hung" from "about to wake", and a reused pid is indistinguishable
      // from the real owner without OS-level start-time evidence.
      return fresh ? "owner-alive-fresh" : "owner-alive-stale";
    }
    // Cross-host rows: no pid liveness probe exists here; the freshness band
    // (3× heartbeat cadence) is the documented sole signal.
    return fresh ? "owner-remote-fresh" : "owner-remote-stale";
  }

  /**
   * Claim exclusive supervision of a session.
   *
   * The ENTIRE decision runs inside BEGIN IMMEDIATE: two competing processes
   * serialize on SQLite's write lock, so the old check-then-UPSERT window (both
   * pass the liveness probe, both "win", two supervisors resume the same
   * conversation) is structurally removed.
   *
   * Fencing rules (verdict-gated, see classifyOwnershipRow):
   *  - a LIVE same-host owner is NEVER contested — not with a fresh heartbeat,
   *    and not with a stale one (stale heartbeat alone must not authorize
   *    taking over a demonstrably live process; ambiguous live ownership
   *    resolves to human intervention, never duplicate execution);
   *  - a dead owner (or a previous life of our own pid — proven by the start
   *    token) may be claimed;
   *  - this process re-claiming its own row verifies owner_pid_start_ms: a
   *    reused PID cannot masquerade as the previous claim;
   *  - the final write is a conditional replace that only overwrites the exact
   *    row we inspected (host + pid + start token), so the winner of a race is
   *    never clobbered by the loser's stale view.
   */
  claimSession(sessionId: string, opts: { heartbeatMs: number; host?: string }): boolean {
    if (!this.ensureOpen()) return false;
    const host = opts.host ?? this.host;
    const now = Date.now();
    return this.withTransaction(() => {
      const cur = this.db.prepare(`SELECT * FROM ownership WHERE session_id = ?`).get(sessionId) as Record<string, unknown> | undefined;
      const verdict = this.classifyOwnershipRow(cur, host, opts.heartbeatMs, now);
      if (verdict === "self" && cur) {
        this.lastClaimResult = { allowed: true, verdict, detail: "already claimed by this process (refreshed)" };
        this.db.prepare(`UPDATE ownership SET heartbeat_at_ms = ? WHERE session_id = ? AND owner_host = ? AND owner_pid = ? AND owner_pid_start_ms = ?`)
          .run(now, sessionId, host, process.pid, this.processStartMs);
        return true;
      }
      if (!claimAllows(verdict)) {
        const detail = verdict === "owner-alive-fresh"
          ? `live owner pid ${Number(cur!.owner_pid)} with a fresh heartbeat`
          : verdict === "owner-alive-stale"
            ? `owner pid ${Number(cur!.owner_pid)} is STILL ALIVE but its heartbeat is stale — a stale heartbeat never authorizes taking over a live process; resolve manually (exit the hung supervisor or cancel the session)`
            : `owner on ${String(cur!.owner_host)} holds a fresh heartbeat`;
        this.lastClaimResult = { allowed: false, verdict, detail };
        return false;
      }
      this.lastClaimResult = { allowed: true, verdict, detail: "claim granted" };
      // Conditional claim: REPLACE ONLY the row we just inspected (host + pid
      // + writer start token), so a racing winner is never clobbered.
      const effect = cur
        ? this.db.prepare(
            `UPDATE ownership SET owner_host = ?, owner_pid = ?, owner_pid_start_ms = ?, heartbeat_at_ms = ?
             WHERE session_id = ? AND owner_host = ? AND owner_pid = ? AND owner_pid_start_ms = ?`
          ).run(host, process.pid, this.processStartMs, now, sessionId,
                String(cur.owner_host), Number(cur.owner_pid), Number(cur.owner_pid_start_ms ?? 0))
        : this.db.prepare(
            `INSERT INTO ownership (session_id, owner_host, owner_pid, owner_pid_start_ms, heartbeat_at_ms)
             VALUES (?,?,?,?,?)`
          ).run(sessionId, host, process.pid, this.processStartMs, now);
      return Number(effect.changes) > 0;
    }, "claimSession");
  }

  /**
   * Release ONLY ownership this process actually holds: a stale/restarted
   * process can never delete a newer supervisor's claim just because it knows
   * the session id.
   */
  releaseSession(sessionId: string): void {
    if (!this.ensureOpen()) return;
    try {
      this.withTransaction(() => {
        this.db.prepare(`DELETE FROM ownership WHERE session_id = ? AND owner_host = ? AND owner_pid = ?`)
          .run(sessionId, this.host, process.pid);
      }, "releaseSession");
    } catch { /* late release after close */ }
  }

  /** Heartbeat is scoped to OUR claim: host + pid (+ start token). */
  heartbeat(sessionId: string): void {
    if (!this.ensureOpen()) return;
    this.db.prepare(
      `UPDATE ownership SET heartbeat_at_ms = ? WHERE session_id = ? AND owner_host = ? AND owner_pid = ? AND owner_pid_start_ms = ?`
    ).run(Date.now(), sessionId, this.host, process.pid, this.processStartMs);
  }

  /* ---------- audit ---------- */

  audit(action: string, detail?: string, actor = "supervisor"): void {
    if (!this.ensureOpen()) return;
    try {
      this.withTransaction(() => {
        this.db.prepare(`INSERT INTO audit (at_ms, actor, action, detail) VALUES (?,?,?,?)`)
          .run(Date.now(), actor, action, detail ?? null);
      }, "audit");
    } catch (e) {
      if (!this.ensureOpen()) return; // late audit after close
      if (isSqliteBusy(e)) return;   // audit is a best-effort log sink under contention
      throw e;
    }
  }

  tailAudit(limit = 50): Array<{ atMs: number; actor: string; action: string; detail?: string }> {
    if (!this.ensureOpen()) return [];
    const rows = this.db.prepare(`SELECT * FROM audit ORDER BY id DESC LIMIT ?`).all(limit) as unknown as Array<{ at_ms: number; actor: string; action: string; detail: string | null }>;
    return rows.reverse().map(r => ({ atMs: r.at_ms, actor: r.actor, action: r.action, detail: r.detail ?? undefined }));
  }

  /** Number of resume ops committed for a session (test/diagnostic helper). */
  countResumeOps(sessionId: string): number {
    if (!this.ensureOpen()) return 0;
    const rows = this.db.prepare(`SELECT COUNT(*) AS n FROM resume_ops WHERE session_id = ?`).all(sessionId) as unknown as Array<{ n: number }>;
    return Number(rows[0]?.n ?? 0);
  }

  /** Count of confirmed automatic resumes (dashboard metric). */
  bumpResumeCount(sessionId: string): void {
    if (!this.ensureOpen()) return;
    try {
      this.withTransaction(() => {
        this.db.prepare(`UPDATE sessions SET resume_count = resume_count + 1, updated_at_ms = ? WHERE id = ?`).run(Date.now(), sessionId);
      }, "bumpResumeCount");
    } catch (e) {
      if (!this.ensureOpen()) return;
      throw e;
    }
  }

  /* ---------- workspace fingerprint persistence (Bug 7) ---------- */

  setSessionFingerprint(sessionId: string, fp: string | null): void {
    if (!this.ensureOpen()) return;
    try {
      this.withTransaction(() => {
        this.db.prepare(`UPDATE sessions SET fp_at_quota = ?, updated_at_ms = ? WHERE id = ?`).run(fp, Date.now(), sessionId);
      }, "setSessionFingerprint");
    } catch (e) {
      if (!this.ensureOpen()) return;
      throw e;
    }
  }

  /* ---------- cross-process control channel (Bugs 3/4) ---------- */

  /** CLI asks the owning supervisor to stop a session. Returns the request id. */
  requestControl(sessionId: string, action: "cancel" | "pause" | "resume", byPid = process.pid): ControlRequest {
    if (!this.ensureOpen()) throw new Error("store closed");
    const id = randomUUID();
    const now = Date.now();
    this.withTransaction(() => {
      this.db.prepare(
        `INSERT INTO control_requests (id, session_id, action, by_pid, status, detail, created_at_ms, completed_at_ms)
         VALUES (?,?,?,?,?,?,?,?)`
      ).run(id, sessionId, action, byPid, "pending", null, now, null);
    }, "requestControl");
    this.notifyChange();
    this.audit("control-request", `session=${sessionId} action=${action} by_pid=${byPid}`);
    return { id, sessionId, action, byPid, status: "pending", detail: undefined, createdAtMs: now, completedAtMs: undefined };
  }

  /** Owning supervisor (heartbeat tick, ≤5s cadence): oldest pending request. */
  takePendingControl(sessionId: string): ControlRequest | undefined {
    if (!this.ensureOpen()) return undefined;
    const row = this.db.prepare(
      `SELECT * FROM control_requests WHERE session_id = ? AND status = 'pending' ORDER BY created_at_ms ASC LIMIT 1`
    ).get(sessionId) as Record<string, unknown> | undefined;
    return row ? rowToControlRequest(row) : undefined;
  }

  completeControl(id: string, status: "done" | "failed", detail?: string): void {
    if (!this.ensureOpen()) return;
    try {
      this.withTransaction(() => {
        this.db.prepare(`UPDATE control_requests SET status = ?, detail = ?, completed_at_ms = ? WHERE id = ?`)
          .run(status, detail ?? null, Date.now(), id);
      }, "completeControl");
      this.notifyChange();
    } catch (e) {
      if (!this.ensureOpen()) return;
      throw e;
    }
  }

  controlRequest(id: string): ControlRequest | undefined {
    if (!this.ensureOpen()) return undefined;
    const row = this.db.prepare(`SELECT * FROM control_requests WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    return row ? rowToControlRequest(row) : undefined;
  }

  /** CLI side: await the OWNER's verified outcome (not just a DB write). */
  async waitForControl(id: string, timeoutMs = 15_000): Promise<ControlRequest | undefined> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const r = this.controlRequest(id);
      if (r && r.status !== "pending") return r;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    return undefined; // owner did not answer within the window
  }

  /**
   * Live ownership by a DIFFERENT process on this host (CLI decision point).
   * Owner identity uses host+pid(+pid start)+heartbeat, never a bare PID.
   */
  /** Test hook: deposit a specific ownership row (stale/dead/pid reuse probes). */
  seedOwnershipForTest(sessionId: string, pid: number, host = this.host, pidStartMs = Date.now(), heartbeatAtMs: number = Date.now()): void {
    this.withTransaction(() => {
      this.db.prepare(
        `INSERT INTO ownership (session_id, owner_host, owner_pid, owner_pid_start_ms, heartbeat_at_ms)
         VALUES (?,?,?,?,?)
         ON CONFLICT(session_id) DO UPDATE SET owner_host=excluded.owner_host, owner_pid=excluded.owner_pid,
           owner_pid_start_ms=excluded.owner_pid_start_ms, heartbeat_at_ms=excluded.heartbeat_at_ms`
      ).run(sessionId, host, pid, pidStartMs, heartbeatAtMs);
    }, "seedOwnershipForTest");
  }

  /** Raw ownership row (diagnostics/tests): who owns this session, if anyone. */
  ownerInfo(sessionId: string): { pid: number; host: string; heartbeatAtMs: number } | undefined {
    if (!this.ensureOpen()) return undefined;
    const o = this.db.prepare(`SELECT * FROM ownership WHERE session_id = ?`).get(sessionId) as Record<string, unknown> | undefined;
    return o ? { pid: Number(o.owner_pid), host: String(o.owner_host), heartbeatAtMs: Number(o.heartbeat_at_ms) } : undefined;
  }

  /**
   * Verdict for every ownership row: never
   * deletes anything — the caller reports a targeted repair action per class
   * (dead → recovery adopts; alive-but-unresponsive → human intervention),
   * never a database wipe.
   */
  ownershipVerdicts(heartbeatMs = 45_000): Array<{ sessionId: string; verdict: OwnershipVerdict; pid: number; host: string; heartbeatAtMs: number }> {
    if (!this.ensureOpen()) return [];
    const rows = this.db.prepare(`SELECT * FROM ownership`).all() as unknown as Array<Record<string, unknown>>;
    const now = Date.now();
    return rows.map(r => ({
      sessionId: String(r.session_id),
      verdict: this.classifyOwnershipRow(r, this.host, heartbeatMs, now),
      pid: Number(r.owner_pid),
      host: String(r.owner_host),
      heartbeatAtMs: Number(r.heartbeat_at_ms),
    }));
  }

  /** Back-compat wrapper over ownershipVerdicts (stale-record diagnostics). */
  countStaleOwners(heartbeatMs = 45_000): string[] {
    return this.ownershipVerdicts(heartbeatMs)
      .filter(v => v.verdict !== "self" && v.verdict !== "owner-alive-fresh" && v.verdict !== "owner-remote-fresh")
      .map(v => v.sessionId);
  }

  externalOwner(sessionId: string): { pid: number } | undefined {
    if (!this.ensureOpen()) return undefined;
    const o = this.db.prepare(`SELECT * FROM ownership WHERE session_id = ?`).get(sessionId) as Record<string, unknown> | undefined;
    if (!o) return undefined;
    if (o.owner_host !== this.host) return undefined;
    const pid = Number(o.owner_pid);
    if (!isPidAlive(pid) || pid === process.pid) return undefined;
    return { pid };
  }
}

function rowToControlRequest(row: Record<string, unknown>): ControlRequest {
  return {
    id: row.id as string,
    sessionId: row.session_id as string,
    action: row.action as ControlRequest["action"],
    byPid: (row.by_pid ?? undefined) as number | undefined,
    status: row.status as ControlRequest["status"],
    detail: (row.detail ?? undefined) as string | undefined,
    createdAtMs: row.created_at_ms as number,
    completedAtMs: (row.completed_at_ms ?? undefined) as number | undefined,
  };
}

export interface SessionRecordWithMeta extends SessionRecord {
  logPath?: string;
  detachPid?: number;
  /** JSON WorkspaceFingerprint captured at the last quota pause (Bug 7). */
  fpAtQuota?: string;
}

function rowToSession(row: Record<string, unknown>): SessionRecord & SessionRecordWithMeta {
  return {
    id: row.id as string,
    provider: row.provider as string,
    providerVersion: (row.provider_version ?? undefined) as string | undefined,
    displayName: (row.display_name as string) ?? row.provider as string,
    sessionRef: (row.session_ref ?? undefined) as string | undefined,
    workspace: row.workspace as string,
    taskRef: (row.task_ref ?? undefined) as string | undefined,
    taskPrompt: (row.task_prompt ?? undefined) as string | undefined,
    resumeCount: Number(row.resume_count ?? 0),
    state: row.state as SessionState,
    stateReason: (row.state_reason ?? undefined) as string | undefined,
    lastKind: (row.last_kind ?? undefined) as EventKind | undefined,
    lastConfidence: (row.last_confidence ?? undefined) as number | undefined,
    resetAtMs: (row.reset_at_ms ?? undefined) as number | undefined,
    resetBasis: (row.reset_basis ?? undefined) as SessionRecord["resetBasis"],
    satisfiedResetAtMs: (row.satisfied_reset_at_ms ?? undefined) as number | undefined,
    retryCount: (row.retry_count as number) ?? 0,
    usageWindow: (row.usage_window as number) ?? 0,
    nextWakeAtMs: (row.next_wake_at_ms ?? undefined) as number | undefined,
    wakeReason: (row.wake_reason ?? undefined) as string | undefined,
    budgetExpiresAtMs: (row.budget_expires_at_ms ?? undefined) as number | undefined,
    unattendedStartedAtMs: (row.unattended_started_at_ms ?? undefined) as number | undefined,
    resumeOpId: (row.resume_op_id ?? undefined) as string | undefined,
    resumeOpState: (row.resume_op_state ?? undefined) as SessionRecord["resumeOpState"],
    lastError: (row.last_error ?? undefined) as string | undefined,
    masterArgv: (row.master_argv ?? undefined) as string | undefined,
    createdAtMs: row.created_at_ms as number,
    updatedAtMs: row.updated_at_ms as number,
    logPath: (row.log_path ?? undefined) as string | undefined,
    detachPid: (row.detach_pid ?? undefined) as number | undefined,
    fpAtQuota: (row.fp_at_quota ?? undefined) as string | undefined,
    manualWake: row.manual_wake === 1 || row.manual_wake === true,
    resumeAfterChildExit: row.resume_after_child_exit === 1 || row.resume_after_child_exit === true,
    archivedAtMs: (row.archived_at_ms ?? undefined) as number | undefined,
    adapterArgs: parseJsonStringArray(row.adapter_args as string | null | undefined),
    continuationMessage: (row.continuation_message ?? undefined) as string | undefined,
  };
}

function parseJsonStringArray(v: string | null | undefined): string[] | undefined {
  if (!v) return undefined;
  try {
    const parsed = JSON.parse(v) as unknown;
    if (Array.isArray(parsed) && parsed.every(x => typeof x === "string")) return parsed as string[];
    return undefined;
  } catch { return undefined; }
}

/**
 * True when a /proc/<pid>/stat line reports a zombie or a dead entry. A child
 * the kernel has not reaped yet still answers kill(pid, 0), so the signal check
 * alone would call a finished agent "still running". The comm field can hold
 * spaces and parentheses, so the state is read after the LAST ")".
 */
export function isZombieProcStat(stat: string): boolean {
  const close = stat.lastIndexOf(")");
  if (close < 0) return false;
  const state = stat.slice(close + 1).trim()[0];
  return state === "Z" || state === "X" || state === "x";
}

/** Windows-safe pid liveness (utils/process equivalent). */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
  // Linux: an exited-but-unreaped child (zombie) is not a running agent. This
  // is the normal state for a few milliseconds after a child exits, and the
  // quota wake can land inside that window. Treating it as alive made the
  // supervisor refuse the resume ("original agent process is STILL alive") and
  // park the session until the next heartbeat. macOS keeps the conservative
  // kill(0) answer because it has no /proc.
  if (process.platform === "linux") {
    try {
      if (isZombieProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"))) return false;
    } catch { /* no procfs entry: keep the kill(0) answer */ }
  }
  return true;
}
