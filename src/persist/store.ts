import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import type { EventKind, ResumeOp, ResumeOpState, SessionRecord, SessionState } from "../core/types.ts";

/**
 * Durable state (spec §8). node:sqlite with transactional writes. One active
 * supervisor *owner* per session; ownership uses pid+liveness+heartbeat so a
 * restart never yields two supervisors resuming the same task.
 */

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
  host TEXT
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

/** Cross-process control-plane request (CLI → owning supervisor, Phase 2). */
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
  private readOnly = false;
  private db: DatabaseSync;
  readonly host: string = os.hostname();

  private isClosed = false;

  constructor(file: string, opts: { readOnly?: boolean } = {}) {
    this.file = resolve(file);
    if (opts.readOnly) this.readOnly = true;
    mkdirSync(dirname(this.file), { recursive: true });
    this.db = new DatabaseSync(this.file);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("BEGIN");
    this.db.exec(SCHEMA);
    this.migrateColumns();
    this.db.exec("COMMIT");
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
      if (!have.has(col)) {
        try { this.db.exec(`ALTER TABLE sessions ADD COLUMN ${col} ${ddl}`); } catch { /* concurrent */ }
      }
    };
    add("task_prompt", "TEXT");
    add("resume_count", "INTEGER NOT NULL DEFAULT 0");
    add("fp_at_quota", "TEXT");
    add("manual_wake", "INTEGER NOT NULL DEFAULT 0");
    add("adapter_args", "TEXT");
    try {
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
    } catch { /* concurrent migration */ }
  }

  close(): void {
    this.isClosed = true;
    try { this.db.close(); } catch { /* already closed */ }
  }

  /** True when the database handle is usable. Late callbacks after close no-op silently. */
  private ensureOpen(): boolean {
    return !this.isClosed;
  }

  /* ---------- sessions ---------- */

  createSession(input: CreateSessionInput): SessionRecord {
    const id = randomUUID();
    const now = Date.now();
    this.db.exec("BEGIN");
    this.db.prepare(
      `INSERT INTO sessions (id, provider, provider_version, display_name, session_ref, workspace, task_ref, task_prompt, state, master_argv, log_path, host, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, input.provider, input.providerVersion ?? null, input.displayName, input.sessionRef ?? null,
      input.workspace, input.taskRef ?? null, input.taskPrompt ?? null, input.state ?? "INITIALIZING", input.masterArgv ?? null,
      input.logPath ?? null, this.host, now, now);
    this.db.exec("COMMIT");
    return this.getSession(id)!;
  }

  getSession(id: string): SessionRecord | undefined {
    if (!this.ensureOpen()) return undefined;
    const row = this.db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return rowToSession(row);
  }

  findSessions(filter: { provider?: string; state?: SessionState } = {}): SessionRecord[] {
    const clauses: string[] = []; const args: unknown[] = [];
    if (filter.provider) { clauses.push("provider = ?"); args.push(filter.provider); }
    if (filter.state) { clauses.push("state = ?"); args.push(filter.state); }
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
       WHERE state IN ('WAITING_FOR_RESET','INITIALIZING','RUNNING','RESUMING','CHECKING_AVAILABILITY','RATE_LIMITED')
       ORDER BY created_at_ms ASC`
    ).all() as Record<string, unknown>[];
    const now = Date.now();
    return rows.map(rowToSession).filter(s => {
      const o = this.db.prepare(`SELECT * FROM ownership WHERE session_id = ?`).get(s.id) as Record<string, unknown> | undefined;
      if (!o) return true;
      const alive = o.owner_host === this.host && isPidAlive(o.owner_pid as number);
      const fresh = now - (o.heartbeat_at_ms as number) < heartbeatMs * 3;
      return !(alive && fresh);
    });
  }

  updateSession(id: string, patch: Partial<SessionRecord>): SessionRecord {
    if (!this.ensureOpen()) {
      // Store already closed (e.g. supervisor stopped): late updates do not persist.
      return { ...patch, id, provider: (patch.provider ?? "unknown"), workspace: (patch.workspace ?? ""), state: (patch.state ?? "FAILED"), createdAtMs: 0, updatedAtMs: 0 } as SessionRecord;
    }
    const cur = this.getSession(id);
    if (!cur) throw new Error(`session not found: ${id}`);
    const merged = { ...cur, ...patch, id, createdAtMs: cur.createdAtMs, updatedAtMs: Date.now() };
    this.db.exec("BEGIN");
    this.db.prepare(
      `UPDATE sessions SET
        provider=?, provider_version=?, display_name=?, session_ref=?, workspace=?, task_ref=?,
        state=?, state_reason=?, last_kind=?, last_confidence=?, reset_at_ms=?, reset_basis=?,
        retry_count=?, usage_window=?, next_wake_at_ms=?, wake_reason=?, budget_expires_at_ms=?,
        unattended_started_at_ms=?,        resume_op_id=?, resume_op_state=?, last_error=?, master_argv=?,
        log_path=?, detach_pid=?, task_prompt=?, resume_count=?, updated_at_ms=?,
        manual_wake=?, adapter_args=?
       WHERE id=?`
    ).run(
      merged.provider, merged.providerVersion ?? null, merged.displayName, merged.sessionRef ?? null,
      merged.workspace, merged.taskRef ?? null, merged.state, merged.stateReason ?? null,
      merged.lastKind ?? null, merged.lastConfidence ?? null, merged.resetAtMs ?? null,
      merged.resetBasis ?? null, merged.retryCount, merged.usageWindow, merged.nextWakeAtMs ?? null,
      merged.wakeReason ?? null, merged.budgetExpiresAtMs ?? null, merged.unattendedStartedAtMs ?? null,
      merged.resumeOpId ?? null, merged.resumeOpState ?? null, merged.lastError ?? null,
      merged.masterArgv ?? null, merged.logPath ?? null, merged.detachPid ?? null,
      merged.taskPrompt ?? null, merged.resumeCount, merged.updatedAtMs,
      merged.manualWake === true ? 1 : 0,
      merged.adapterArgs === undefined ? null : JSON.stringify(merged.adapterArgs),
      id
    );
    this.db.exec("COMMIT");
    return merged;
  }

  /* ---------- events ---------- */

  appendEvent(e: { sessionId: string; kind: EventKind; confidence: number; source: string; summary: string; raw?: string; atMs?: number }): number {
    if (!this.ensureOpen()) return -1;
    const r = this.db.prepare(
      `INSERT INTO events (session_id, at_ms, kind, confidence, source, summary, raw) VALUES (?,?,?,?,?,?,?)`
    ).run(e.sessionId, e.atMs ?? Date.now(), e.kind, e.confidence, e.source, e.summary, e.raw ?? null);
    return Number(r.lastInsertRowid);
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
    this.db.exec("BEGIN");
    this.db.prepare(
      `INSERT INTO resume_ops (id, session_id, command, continuation_hash, state, committed_at_ms, delivered_at_ms, ack_at_ms, delivery_mode)
       VALUES (?,?,?,?,?,?,?,?,?)`
    ).run(full.id, full.sessionId, full.command, full.continuationHash, full.state, full.committedAtMs,
      full.deliveredAtMs ?? null, full.ackAtMs ?? null, full.deliveryMode);
    this.db.exec("COMMIT");
    return full;
  }

  updateResumeOp(id: string, patch: Partial<Pick<ResumeOp, "state" | "deliveredAtMs" | "ackAtMs">>): void {
    const cur = this.db.prepare(`SELECT * FROM resume_ops WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    if (!cur) throw new Error(`resume op not found: ${id}`);
    this.db.exec("BEGIN");
    this.db.prepare(`UPDATE resume_ops SET state=?, delivered_at_ms=?, ack_at_ms=? WHERE id=?`    ).run(
      (patch.state ?? (cur.state as ResumeOpState)),
      ((patch.deliveredAtMs ?? (cur.delivered_at_ms as number | undefined)) ?? null) as number | null,
      ((patch.ackAtMs ?? (cur.ack_at_ms as number | undefined)) ?? null) as number | null,
      id
    );
    this.db.exec("COMMIT");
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
    const row = this.db.prepare(
      `SELECT * FROM resume_ops WHERE session_id = ? AND state = 'sent-unconfirmed' ORDER BY committed_at_ms DESC LIMIT 1`
    ).get(sessionId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return this.resumeOp(row.id as string);
  }

  /* ---------- ownership ---------- */

  /**
   * Claim exclusive supervision of a session. Succeeds when unowned, owned by
   * this process, or the previous owner is dead (pid liveness) or stale (heartbeat).
   */
  claimSession(sessionId: string, opts: { heartbeatMs: number; host?: string }): boolean {
    if (!this.ensureOpen()) return false;
    const host = opts.host ?? this.host;
    const now = Date.now();
    const cur = this.db.prepare(`SELECT * FROM ownership WHERE session_id = ?`).get(sessionId) as Record<string, unknown> | undefined;
    if (cur) {
      const sameProc = cur.owner_host === host && cur.owner_pid === process.pid;
      if (sameProc) {
        this.db.prepare(`UPDATE ownership SET heartbeat_at_ms = ? WHERE session_id = ?`).run(now, sessionId);
        return true;
      }
      const alive = cur.owner_host === host && isPidAlive(cur.owner_pid as number);
      const fresh = (now - (cur.heartbeat_at_ms as number)) < opts.heartbeatMs * 3;
      if (alive && fresh) return false;
    }
    this.db.exec("BEGIN IMMEDIATE");
    this.db.prepare(
      `INSERT INTO ownership (session_id, owner_host, owner_pid, owner_pid_start_ms, heartbeat_at_ms)
       VALUES (?,?,?,?,?)
       ON CONFLICT(session_id) DO UPDATE SET owner_host=excluded.owner_host, owner_pid=excluded.owner_pid,
         owner_pid_start_ms=excluded.owner_pid_start_ms, heartbeat_at_ms=excluded.heartbeat_at_ms`
    ).run(sessionId, host, process.pid, Date.now(), now);
    this.db.exec("COMMIT");
    return true;
  }

  releaseSession(sessionId: string): void {
    if (!this.ensureOpen()) return;
    try { this.db.prepare(`DELETE FROM ownership WHERE session_id = ?`).run(sessionId); } catch { /* late release */ }
  }

  heartbeat(sessionId: string): void {
    if (!this.ensureOpen()) return;
    this.db.prepare(`UPDATE ownership SET heartbeat_at_ms = ? WHERE session_id = ? AND owner_pid = ?`).run(Date.now(), sessionId, process.pid);
  }

  /* ---------- audit ---------- */

  audit(action: string, detail?: string, actor = "supervisor"): void {
    if (!this.ensureOpen()) return;
    try {
      this.db.prepare(`INSERT INTO audit (at_ms, actor, action, detail) VALUES (?,?,?,?)`)
        .run(Date.now(), actor, action, detail ?? null);
    } catch { /* late audit after close */ }
  }

  tailAudit(limit = 50): Array<{ atMs: number; actor: string; action: string; detail?: string }> {
    const rows = this.db.prepare(`SELECT * FROM audit ORDER BY id DESC LIMIT ?`).all(limit) as unknown as Array<{ at_ms: number; actor: string; action: string; detail: string | null }>;
    return rows.reverse().map(r => ({ atMs: r.at_ms, actor: r.actor, action: r.action, detail: r.detail ?? undefined }));
  }

  /** Number of resume ops committed for a session (test/diagnostic helper). */
  countResumeOps(sessionId: string): number {
    const rows = this.db.prepare(`SELECT COUNT(*) AS n FROM resume_ops WHERE session_id = ?`).all(sessionId) as unknown as Array<{ n: number }>;
    return Number(rows[0]?.n ?? 0);
  }

  /** Count of confirmed automatic resumes (dashboard metric). */
  bumpResumeCount(sessionId: string): void {
    if (!this.ensureOpen()) return;
    try {
      this.db.prepare(`UPDATE sessions SET resume_count = resume_count + 1, updated_at_ms = ? WHERE id = ?`).run(Date.now(), sessionId);
    } catch { /* closed */ }
  }

  /* ---------- workspace fingerprint persistence (Bug 7) ---------- */

  setSessionFingerprint(sessionId: string, fp: string | null): void {
    if (!this.ensureOpen()) return;
    try {
      this.db.prepare(`UPDATE sessions SET fp_at_quota = ?, updated_at_ms = ? WHERE id = ?`).run(fp, Date.now(), sessionId);
    } catch { /* closed */ }
  }

  /* ---------- cross-process control channel (Bugs 3/4) ---------- */

  /** CLI asks the owning supervisor to stop a session. Returns the request id. */
  requestControl(sessionId: string, action: "cancel" | "pause" | "resume", byPid = process.pid): ControlRequest {
    if (!this.ensureOpen()) throw new Error("store closed");
    const id = randomUUID();
    const now = Date.now();
    this.db.exec("BEGIN");
    this.db.prepare(
      `INSERT INTO control_requests (id, session_id, action, by_pid, status, detail, created_at_ms, completed_at_ms)
       VALUES (?,?,?,?,?,?,?,?)`
    ).run(id, sessionId, action, byPid, "pending", null, now, null);
    this.db.exec("COMMIT");
    this.audit("control-request", `session=${sessionId} action=${action} by_pid=${byPid}`);
    return { id, sessionId, action, byPid, status: "pending", detail: undefined, createdAtMs: now, completedAtMs: undefined };
  }

  /** Owning supervisor (heartbeat tick, ≤5s cadence): oldest pending request. */
  takePendingControl(sessionId: string): ControlRequest | undefined {
    const row = this.db.prepare(
      `SELECT * FROM control_requests WHERE session_id = ? AND status = 'pending' ORDER BY created_at_ms ASC LIMIT 1`
    ).get(sessionId) as Record<string, unknown> | undefined;
    return row ? rowToControlRequest(row) : undefined;
  }

  completeControl(id: string, status: "done" | "failed", detail?: string): void {
    this.db.exec("BEGIN");
    this.db.prepare(`UPDATE control_requests SET status = ?, detail = ?, completed_at_ms = ? WHERE id = ?`)
      .run(status, detail ?? null, Date.now(), id);
    this.db.exec("COMMIT");
  }

  controlRequest(id: string): ControlRequest | undefined {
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
  seedOwnershipForTest(sessionId: string, pid: number, host = this.host): void {
    this.db.exec("BEGIN");
    this.db.prepare(
      `INSERT INTO ownership (session_id, owner_host, owner_pid, owner_pid_start_ms, heartbeat_at_ms)
       VALUES (?,?,?,?,?)
       ON CONFLICT(session_id) DO UPDATE SET owner_host=excluded.owner_host, owner_pid=excluded.owner_pid,
         owner_pid_start_ms=excluded.owner_pid_start_ms, heartbeat_at_ms=excluded.heartbeat_at_ms`
    ).run(sessionId, host, pid, Date.now(), Date.now());
    this.db.exec("COMMIT");
  }

  /** Raw ownership row (diagnostics/tests): who owns this session, if anyone. */
  ownerInfo(sessionId: string): { pid: number; host: string; heartbeatAtMs: number } | undefined {
    if (!this.ensureOpen()) return undefined;
    const o = this.db.prepare(`SELECT * FROM ownership WHERE session_id = ?`).get(sessionId) as Record<string, unknown> | undefined;
    return o ? { pid: Number(o.owner_pid), host: String(o.owner_host), heartbeatAtMs: Number(o.heartbeat_at_ms) } : undefined;
  }

  externalOwner(sessionId: string): { pid: number } | undefined {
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
    adapterArgs: parseJsonStringArray(row.adapter_args as string | null | undefined),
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

/** Windows-safe pid liveness (utils/process equivalent). */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
