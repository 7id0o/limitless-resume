import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { normalize, resolve, extname, join, relative, isAbsolute } from "node:path";
import { isPidAlive, type Store } from "../persist/store.ts";
import type { SessionRecord } from "../core/types.ts";
import { deriveSessionStatus } from "./sessionStatus.ts";
import { summarizeSessions } from "./sessionCounts.ts";
import { ConfigSchema, type AppConfig } from "../config/config.ts";
import { redactArgvSecrets, redactSecretShapes } from "../logging/logger.ts";
import { buildSupportBundle } from "./diagnostics.ts";
import { collectProjectContext } from "../prompt/projectContext.ts";
import { DRAFT_KIND_LABEL, enhancePrompt } from "../prompt/enhance.ts";
import { readTranscriptFacts } from "../prompt/transcript.ts";
import { guardianStatus } from "../daemon/guardian.ts";
import { readLastExit } from "../daemon/lifecycleState.ts";

/**
 * Control plane (release spec Part 4.2) — ONE authoritative supervisor:
 *
 * - Hosted ONLY inside the background daemon process (`limitless daemon
 *   run-internal`); the UI is a pure viewer/controller and never spawns a
 *   competing supervisor.
 * - Binds to 127.0.0.1 exclusively; never exposed on an external interface.
 * - Every request is authenticated with a locally generated token:
 *     • `Authorization: Bearer <token>` (desktop shell / scripting)
 *     • HttpOnly cookie `limitless_ctl` (browser), exchanged through a
 *       one-time, 60-second nonce (`/api/handoff` → `/auth?t=<nonce>`).
 *   The long-lived token therefore NEVER appears in a URL, log line or link.
 * - Host/Origin validation defeats cross-origin pages and DNS-rebinding from
 *   driving the control plane.
 * - Writes route through the SAME store/owner machinery as the CLI; ownership
 *   conflicts surface as errors — never silent takeovers.
 */

export interface RunSpecInput {
  provider: string;
  workspace: string;
  prompt?: string;
  interactive?: boolean;
  adapterArgs?: string[];
  budgetMs?: number;
}

export interface ControlPlaneDeps {
  store: Store;
  /** Directory that receives control-port.txt / control-token.txt. */
  controlDir: string;
  /** Shared config instance: mutations apply live (ctx.config is the same object). */
  getConfig(): AppConfig;
  configPath(): string;
  saveConfigInto(next: AppConfig): void;
  /** Launch a new supervised session INSIDE the owning process (the daemon). */
  launchSession(spec: RunSpecInput): Promise<{ sessionId: string; detail?: string }>;
  /** Control action routed by the owning manager; ownership conflicts are errors. */
  controlSession(id: string, action: "pause" | "resume" | "cancel"): Promise<{ ok: boolean; detail: string }>;
  /** Explicit user-provided reset deadline (never provider-confirmed). */
  setSessionResetTime(id: string, atMs: number, timezone?: string): Promise<{ ok: boolean; detail: string }>;
  /** Explicit, budget-only extension; never resumes or changes reset evidence. */
  extendSessionBudget(id: string, extendMs: number): Promise<{
    ok: boolean;
    detail: string;
    previousDeadlineMs: number;
    newDeadlineMs: number;
    state: string;
  }>;
  /** Safe archive of parked/terminal sessions; never kills or deletes. */
  archiveSession(id: string): { ok: boolean; detail: string };
  /** Provider diagnostics (probed live; never fabricated). `refresh` bypasses the short cache. */
  providerDiagnostics(refresh?: boolean): Promise<Array<Record<string, unknown>>>;
  daemonPid(): number | undefined;
  /** Build/runtime identity for the same-database diagnostic panel. */
  version?: string;
  statePath?: string;
  defaultStatePath?: string;
  /** Open the native provider CLI in a real terminal window (desktop launcher). */
  openTerminal?(spec: RunSpecInput): Promise<{ ok: boolean; detail: string }>;
  /** Open an existing session's workspace in the OS file manager (no shell exec). */
  openFolder?(workspace: string): Promise<{ ok: boolean; detail: string }>;
  /** Install/remove the explicit login-autostart entry (user-initiated). */
  setLoginAutostart?(enabled: boolean): Promise<{ ok: boolean; detail: string }>;
}

export interface ControlPlaneHandle {
  port: number;
  close(): Promise<void>;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
function badRequest(msg: string): HttpError { return new HttpError(400, msg); }
function forbidden(msg: string): HttpError { return new HttpError(403, msg); }

const COOKIE = "limitless_ctl";
/**
 * Enforced on every static asset, including the document itself. The daemon
 * serves the UI over plain HTTP to the Tauri webview, so the webview's real
 * policy comes from THIS header — `tauri.conf.json`'s CSP only covers bundled
 * assets. Keep both in sync (tests assert it).
 *
 * The bundle needs no inline scripts, no eval, no remote origins and no
 * workers: `connect-src 'self'` covers the JSON API and the SSE stream.
 */
export const UI_CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join("; ");
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function loopbackHost(host?: string): boolean {
  if (!host) return false;
  const bare = host.toLowerCase().split(":")[0] ?? "";
  return bare === "127.0.0.1" || bare === "[::1]" || bare === "localhost";
}

function originAllowed(origin: string | undefined, port: number): boolean {
  if (!origin) return true; // absence = non-browser client; Bearer auth still applies
  try {
    const u = new URL(origin);
    return (u.hostname === "127.0.0.1" || u.hostname === "localhost") && (u.port === String(port) || u.port === "");
  } catch {
    return false;
  }
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    const raw = part.slice(i + 1).trim();
    let value = raw;
    try { value = decodeURIComponent(raw); } catch { /* keep the raw value */ }
    out[part.slice(0, i).trim()] = value;
  }
  return out;
}

let TOKEN_HASH = "";
function tokenMatches(given: string): boolean {
  if (!TOKEN_HASH) return false;
  return hashToken(given) === TOKEN_HASH;
}
function hashToken(t: string): string {
  return createHash("sha256").update(t, "utf8").digest("hex");
}

/** Single-use / 60s handoff nonces. They are NOT the long-lived control token. */
const handoffs = new Map<string, number>();
export function resetHandoffTableForTest(): void { handoffs.clear(); }

/**
 * Incremental line index for session logs. The log viewer polls every two
 * seconds; re-reading and splitting a multi-megabyte log on every poll made
 * the daemon copy the whole file each time. The index keeps only the byte
 * offset where each line starts, reads appended bytes once, and serves a
 * requested slice from disk. A shrunk or replaced file rebuilds the index.
 */
interface LogIndex {
  size: number;
  mtimeMs: number;
  ino: number;
  /** Byte offset of the start of each line; the last entry marks the final (possibly empty) line. */
  lineStarts: number[];
  /** Last bytes before `size`; a change means the file was rewritten, not appended. */
  fingerprint: Buffer;
}
const LOG_INDEX_MAX = 32;
const LOG_FINGERPRINT_BYTES = 64;
const logIndexes = new Map<string, LogIndex>();

function readTailBytes(path: string, size: number): Buffer {
  const len = Math.min(LOG_FINGERPRINT_BYTES, size);
  if (len <= 0) return Buffer.alloc(0);
  const buf = Buffer.alloc(len);
  const fd = openSync(path, "r");
  try {
    const read = readSync(fd, buf, 0, len, size - len);
    return read === len ? buf : buf.subarray(0, Math.max(0, read));
  } finally { closeSync(fd); }
}

function logIndexFor(path: string, st: { size: number; mtimeMs: number; ino: number }): LogIndex {
  const cached = logIndexes.get(path);
  let replaced = !cached
    || st.size < cached.size
    || (st.ino !== 0 && cached.ino !== 0 && st.ino !== cached.ino)
    || (st.size === cached.size && st.mtimeMs !== cached.mtimeMs);
  if (!replaced && cached && st.size > cached.size) {
    replaced = !readTailBytes(path, cached.size).equals(cached.fingerprint);
  }
  let idx: LogIndex;
  if (replaced || !cached) {
    if (!cached && logIndexes.size >= LOG_INDEX_MAX) {
      const oldest = logIndexes.keys().next().value;
      if (oldest !== undefined) logIndexes.delete(oldest);
    }
    idx = { size: 0, mtimeMs: st.mtimeMs, ino: st.ino, lineStarts: [0], fingerprint: Buffer.alloc(0) };
    logIndexes.set(path, idx);
  } else {
    idx = cached;
  }
  if (st.size > idx.size) {
    const buf = Buffer.alloc(st.size - idx.size);
    const fd = openSync(path, "r");
    let read = 0;
    try { read = readSync(fd, buf, 0, buf.length, idx.size); } finally { closeSync(fd); }
    for (let i = 0; i < read; i++) {
      if (buf[i] === 0x0a) idx.lineStarts.push(idx.size + i + 1);
    }
    idx.size += read;
    idx.mtimeMs = st.mtimeMs;
    idx.fingerprint = readTailBytes(path, idx.size);
  }
  return idx;
}

function logTotalLines(idx: LogIndex): number {
  if (idx.size === 0) return 0;
  return idx.lineStarts[idx.lineStarts.length - 1] === idx.size
    ? idx.lineStarts.length - 1
    : idx.lineStarts.length;
}

/** Read line indexes [from, from + count) and return them without newlines. */
function readLogLines(path: string, idx: LogIndex, from: number, count: number): string[] {
  if (count <= 0) return [];
  const startByte = idx.lineStarts[from];
  if (startByte === undefined) return [];
  const nextMarker = idx.lineStarts[from + count];
  const endByte = nextMarker === undefined ? idx.size : Math.min(nextMarker, idx.size);
  if (endByte <= startByte) return [""];
  const buf = Buffer.alloc(endByte - startByte);
  const fd = openSync(path, "r");
  let read = 0;
  try { read = readSync(fd, buf, 0, buf.length, startByte); } finally { closeSync(fd); }
  const lines = buf.subarray(0, read).toString("utf8").split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export function startControlPlane(
  deps: ControlPlaneDeps,
  opts: { port: number; staticDir?: string; log?: (line: string) => void },
): Promise<ControlPlaneHandle> {
  const token = randomBytes(32).toString("hex");
  TOKEN_HASH = hashToken(token);
  const dir = resolve(deps.controlDir);
  mkdirSync(dir, { recursive: true }); // tolerant: caller may pass a fresh control dir
  const tokenFile = join(dir, "control-token.txt");
  writeFileSync(tokenFile, token + "\n", { mode: 0o600 });

  const sseClients: Array<ServerResponse> = [];
  // Live change feed without polling: the store coalesces write bursts and
  // calls this once per burst; subscribers fetch details quantized by need.
  const stopChangePush = deps.store.onChange(() => ssePush("sessions-changed", {}));
  const server = createServer((req, res) => { void route(req, res).catch(err => fail(res, err, opts.log, url(req).pathname)); });

  function url(req: IncomingMessage): URL {
    const port = (server.address() as { port: number }).port;
    return new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  }

  function serverPort(): number {
    const a = server.address();
    return typeof a === "object" && a ? a.port : 0;
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const u = url(req);
    const basePath = u.pathname.replace(/\/+$/, "") || "/";
    try {
      if (!loopbackHost(req.headers.host)) throw forbidden("loopback only");
      if (!originAllowed(req.headers.origin, serverPort())) throw forbidden("cross-origin forbidden");

      if (req.method === "GET" && basePath === "/auth") return exchangeAuth(res, u);

      if (basePath === "/api/handoff" && req.method === "POST") {
        requireBearer(req);
        const nonce = randomBytes(16).toString("hex");
        handoffs.set(nonce, Date.now());
        return json(res, 200, { nonce, port: serverPort() });
      }

      if (basePath.startsWith("/api/")) {
        requireBearer(req);
        return await api(req, res, basePath, u);
      }

      if (req.method === "GET") return staticOrIndex(res, basePath);
      throw badRequest("unsupported method");
    } catch (e) {
      fail(res, e, opts.log, basePath);
    }
  }

  function requireBearer(req: IncomingMessage): void {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "");
    const c = parseCookies(req.headers.cookie)[COOKIE];
    const given = m?.[1] ?? c;
    if (!given || !tokenMatches(given)) throw new HttpError(401, "unauthorized: Bearer token or control-plane cookie required");
  }

  /** Server-computed status: the UI does not guess whether recovery is armed. */
  function decorateSession(rec: SessionRecord): SessionRecord & { status: ReturnType<typeof deriveSessionStatus> } {
    const cfg = deps.getConfig();
    const childAlive = rec.detachPid ? isPidAlive(rec.detachPid) : false;
    return {
      ...rec,
      // Persisted argv must stay exact for relaunch, but the API/UI never need
      // the credential entries the user supplied to the provider.
      masterArgv: rec.masterArgv ? redactSecretShapes(rec.masterArgv) : rec.masterArgv,
      adapterArgs: rec.adapterArgs ? redactArgvSecrets(rec.adapterArgs) : rec.adapterArgs,
      status: deriveSessionStatus(rec, {
        autoResume: cfg.autoResume,
        manualOnly: cfg.manualOnly,
        dryRun: cfg.dryRun,
        noResetAutomatic: cfg.retry.autoResumeWithoutReset,
        handoffOpenTui: cfg.resume.handoffOpenTui,
        recoveryWindowMs: cfg.unattendedRecoveryWindowMs,
      }, childAlive),
    };
  }

  function supervisorSnapshot(cfg: AppConfig) {
    const g = guardianStatus(cfg);
    return {
      uptimeSeconds: Math.round(process.uptime()),
      guardian: {
        running: g.running,
        pid: g.pid,
        installed: cfg.background.loginAutostart === true,
        phase: g.health?.phase,
        restarts: g.health?.restarts ?? 0,
        lastRestartAtMs: g.health?.lastRestartAtMs,
        detail: g.health?.detail ?? g.detail,
      },
      lastExit: readLastExit(deps.controlDir),
    };
  }

  async function api(req: IncomingMessage, res: ServerResponse, path: string, u: URL): Promise<void> {
    if (req.method === "GET" && path === "/api/health") {
      // Persistence health is a REAL probe: a degraded/closed database must be
      // visible in the UI instead of looking identical to a healthy daemon.
      let sessions: SessionRecord[] = [];
      let db: { ok: boolean; detail: string };
      const t0 = Date.now();
      try {
        // Diagnostics and history counters must include archived rows; the
        // dashboard's live counters still exclude them inside summarizeSessions.
        sessions = deps.store.findSessions({ includeArchived: true });
        db = { ok: true, detail: `sqlite responsive (${Date.now() - t0} ms)` };
      } catch (e) {
        db = { ok: false, detail: e instanceof Error ? e.message : String(e) };
      }
      const cfg = deps.getConfig();
      const statePath = deps.statePath ?? deps.store.file;
      const defaultStatePath = deps.defaultStatePath;
      return json(res, 200, {
        ok: true,
        daemonPid: deps.daemonPid() ?? process.pid,
        version: deps.version ?? "unknown",
        statePath,
        defaultStatePath,
        profile: defaultStatePath && resolve(statePath) !== resolve(defaultStatePath) ? "isolated" : "default",
        configPath: deps.configPath(),
        daemonExecutable: process.execPath,
        daemonScript: process.argv[1] ?? null,
        uiPort: serverPort(),
        totalSessions: sessions.length,
        db,
        supervision: { autoResume: cfg.autoResume, manualOnly: cfg.manualOnly, dryRun: cfg.dryRun },
        supervisor: supervisorSnapshot(cfg),
        counts: summarizeSessions(sessions.map(decorateSession)),
      });
    }

    if (req.method === "GET" && path === "/api/sessions") {
      const includeArchived = u.searchParams.get("includeArchived") === "1";
      const sessions = deps.store.findSessions({ includeArchived });
      return json(res, 200, { sessions: sessions.map(decorateSession), nowMs: Date.now() });
    }

    if (req.method === "POST" && path === "/api/sessions") {
      const r = await deps.launchSession(normalizeLaunchInput(await body(req)));
      ssePush("sessions-changed", {});
      return json(res, 200, r);
    }

    if (req.method === "POST" && path === "/api/launch-terminal") {
      if (!deps.openTerminal) throw new HttpError(501, "native-terminal launch is not available in this daemon build");
      const spec = normalizeLaunchInput(await body(req));
      const r = await deps.openTerminal(spec);
      return json(res, r.ok ? 200 : 409, r);
    }

    /**
     * Prompt enhancer. Read-only: it scans the workspace for facts (stack,
     * commands, folders, git state, the first lines of the project's own
     * instruction files), adds a start rule, a done check and the project's
     * safety limits around the user's own words, and returns the text for
     * review. With `readChat` it also reads the last lines of the session log.
     * Nothing is sent to a provider and nothing is written.
     */
    if (req.method === "POST" && path === "/api/prompt/enhance") {
      const input = await body(req);
      const draft = typeof input.draft === "string" ? input.draft : "";
      if (!draft.trim()) throw badRequest("draft must be text");
      if (draft.length > 20_000) throw badRequest("draft is too long (20,000 characters max)");
      const mode = input.mode === "continuation" ? "continuation" : input.mode === "short" ? "short" : "task";
      const session = typeof input.sessionId === "string" ? deps.store.getSession(input.sessionId) : undefined;
      const requested = typeof input.workspace === "string" && input.workspace.trim() ? input.workspace.trim() : session?.workspace;
      if (!requested) throw badRequest("workspace is required (or pass a sessionId that has a workspace)");
      const workspace = resolve(requested);
      const context = collectProjectContext(workspace);
      const transcript = input.readChat === true ? readTranscriptFacts(session?.logPath) : undefined;
      const result = enhancePrompt({
        draft,
        mode,
        context: context.exists ? context : undefined,
        transcript,
        session: session
          ? {
              provider: session.provider,
              state: session.state,
              taskRef: session.taskRef,
              resumeCount: session.resumeCount,
              resetAtMs: session.resetAtMs,
              lastError: session.lastError,
            }
          : undefined,
      });
      return json(res, 200, {
        prompt: result.prompt,
        kind: result.kind,
        kindLabel: DRAFT_KIND_LABEL[result.kind],
        findings: result.findings,
        files: result.files,
        rules: result.rules,
        transcript: result.transcript,
        context: {
          workspace,
          exists: context.exists,
          facts: result.facts,
          fileCount: context.fileCount,
          stack: context.stack,
          commands: context.commands,
          conventions: context.conventions,
          truncated: context.truncated,
        },
      });
    }

    if (req.method === "POST" && path === "/api/open-folder") {
      if (!deps.openFolder) throw new HttpError(501, "folder access is not available in this daemon build");
      const input = await body(req) as { sessionId?: unknown };
      const rec = typeof input.sessionId === "string" ? deps.store.getSession(input.sessionId) : undefined;
      if (!rec) throw new HttpError(404, "session not found");
      const r = await deps.openFolder(rec.workspace);
      return json(res, r.ok ? 200 : 409, r);
    }

    if (req.method === "GET" && path === "/api/settings") {
      return json(res, 200, { config: deps.getConfig(), path: deps.configPath() });
    }

    if (req.method === "PATCH" && path === "/api/settings") {
      const next = applySettings(deps.getConfig(), await body(req)); // validated inside
      deps.saveConfigInto(next);
      ssePush("settings-changed", {});
      return json(res, 200, { ok: true, note: "stateFile/background.logDir/controlPlane.port changes need a daemon restart" });
    }

    if (req.method === "POST" && path === "/api/autostart") {
      if (!deps.setLoginAutostart) throw new HttpError(501, "login autostart is not available in this host");
      const input = await body(req) as { enabled?: unknown };
      if (typeof input.enabled !== "boolean") throw badRequest("enabled must be a boolean");
      const r = await deps.setLoginAutostart(input.enabled);
      return json(res, r.ok ? 200 : 409, r);
    }

    if (req.method === "GET" && path === "/api/providers") {
      const refresh = u.searchParams.get("refresh") === "1";
      return json(res, 200, { providers: await deps.providerDiagnostics(refresh), nowMs: Date.now() });
    }

    if (req.method === "GET" && path === "/api/activity") {
      const limit = Math.min(500, Math.max(1, Number(u.searchParams.get("limit") ?? 150) || 150));
      return json(res, 200, {
        nowMs: Date.now(),
        activity: deps.store.tailAudit(limit).map(row => ({
          ...row,
          detail: row.detail ? redactSecretShapes(row.detail) : undefined,
        })),
      });
    }

    if (req.method === "GET" && path === "/api/diagnostics") {
      const all = deps.store.findSessions({ includeArchived: true });
      const statePath = deps.statePath ?? deps.store.file;
      const defaultStatePath = deps.defaultStatePath;
      const cfg = deps.getConfig();
      const bundle = buildSupportBundle({
        generatedAtMs: Date.now(),
        version: deps.version ?? "unknown",
        daemonPid: deps.daemonPid(),
        daemonRunning: true,
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.versions.node,
        uptimeSeconds: process.uptime(),
        profile: defaultStatePath && resolve(statePath) !== resolve(defaultStatePath) ? "isolated" : "default",
        database: { ok: true, detail: "sqlite probe completed through the control plane" },
        supervision: { autoResume: cfg.autoResume, manualOnly: cfg.manualOnly, dryRun: cfg.dryRun },
        supervisor: supervisorSnapshot(cfg),
        sessions: all.map(decorateSession),
        activity: deps.store.tailAudit(200),
      });
      if (u.searchParams.get("download") === "1") {
        const stamp = new Date(bundle.generatedAt).toISOString().replace(/[:.]/g, "-");
        res.setHeader("content-disposition", `attachment; filename="limitless-resume-diagnostics-${stamp}.json"`);
      }
      return json(res, 200, bundle);
    }

    if (req.method === "GET" && path === "/api/stream") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      res.write(": stream open\n\n");
      sseClients.push(res);
      req.on("close", () => {
        const i = sseClients.indexOf(res);
        if (i >= 0) sseClients.splice(i, 1);
      });
      const ka = setInterval(() => { try { res.write(": keepalive\n\n"); } catch { clearInterval(ka); } }, 30_000);
      ka.unref();
      return;
    }

    const logMatch = /^\/api\/logs\/([0-9a-f-]{10,})$/.exec(path);
    if (logMatch && req.method === "GET") {
      const rec = deps.store.getSession(logMatch[1]!);
      if (!rec) return json(res, 404, { error: `session not found: ${logMatch[1]}` });
      const p = rec.logPath;
      if (!p || !existsSync(p)) return json(res, 200, { path: p ?? null, lines: [], nextOffset: 0, total: 0 });
      const after = Math.max(0, Number(u.searchParams.get("after") ?? 0) || 0);
      const limit = Math.min(1000, Math.max(1, Number(u.searchParams.get("limit") ?? 200) || 200));
      // `tail=1` opens a long log on its newest output: the last `limit` lines,
      // with nextOffset = total so the next poll continues from the end.
      const tail = u.searchParams.get("tail") === "1";
      let st;
      try { st = statSync(p); } catch { return json(res, 200, { path: p, lines: [], nextOffset: 0, total: 0 }); }
      if (!st.isFile()) return json(res, 200, { path: p, lines: [], nextOffset: 0, total: 0 });
      const index = logIndexFor(p, { size: st.size, mtimeMs: st.mtimeMs, ino: Number(st.ino) || 0 });
      const total = logTotalLines(index);
      const from = tail ? Math.max(0, total - limit) : Math.min(after, total);
      const items = readLogLines(p, index, from, Math.min(limit, total - from));
      return json(res, 200, { path: p, lines: items.map(redactSecretShapes), nextOffset: from + items.length, total });
    }

    if (req.method === "GET" && path === "/api/sessions/history") {
      const all = deps.store.findSessions({ includeArchived: true }).map(decorateSession);
      return json(res, 200, { sessions: all, nowMs: Date.now() });
    }

    if (req.method === "POST" && path === "/api/sessions/archive") {
      const bodyIn = await body(req);
      const ids = Array.isArray(bodyIn.ids) ? bodyIn.ids.filter((x): x is string => typeof x === "string") : [];
      if (!ids.length) throw badRequest("ids must contain at least one session id");
      const archived: string[] = [];
      const rejected: Array<{ id: string; detail: string }> = [];
      for (const id of ids) {
        const r = deps.archiveSession(id);
        if (r.ok) archived.push(id); else rejected.push({ id, detail: r.detail });
      }
      ssePush("sessions-changed", {});
      return json(res, 200, { archived, rejected });
    }

    const sessMatch = /^\/api\/session\/([0-9a-f-]{10,})(?:\/(events|audit|pause|resume|cancel|archive|reset-time|budget|message))?$/.exec(path);
    if (sessMatch) {
      const id = sessMatch[1]!;
      const sub = sessMatch[2];
      if (req.method === "GET") {
        if (sub === "events") return json(res, 200, { events: deps.store.eventsFor(id, 200) });
        if (sub === "audit") return json(res, 200, { audit: deps.store.tailAudit(100).filter(a => (a.detail ?? "").includes(id)) });
        const rec = deps.store.getSession(id);
        if (!rec) return json(res, 404, { error: `session not found: ${id}` });
        return json(res, 200, { session: decorateSession(rec), nowMs: Date.now() });
      }
      if (req.method === "POST") {
        if (sub === "archive") {
          const r = deps.archiveSession(id);
          ssePush("sessions-changed", {});
          return json(res, r.ok ? 200 : 409, r);
        }
        if (sub === "reset-time") {
          const bodyIn = await body(req);
          const atMs = Number(bodyIn.atMs);
          if (!Number.isFinite(atMs)) throw badRequest("atMs must be an explicit epoch-ms reset time");
          const tz = typeof bodyIn.timezone === "string" ? bodyIn.timezone.slice(0, 80) : undefined;
          const r = await deps.setSessionResetTime(id, atMs, tz);
          ssePush("sessions-changed", {});
          return json(res, r.ok ? 200 : 409, r);
        }
        if (sub === "budget") {
          const bodyIn = await body(req);
          const extendMs = Number(bodyIn.extendMs);
          if (!Number.isFinite(extendMs)) throw badRequest("extendMs must be an explicit positive duration");
          const r = await deps.extendSessionBudget(id, extendMs);
          ssePush("sessions-changed", {});
          return json(res, r.ok ? 200 : 409, r);
        }
        if (sub === "message") {
          const bodyIn = await body(req);
          if (typeof bodyIn.message !== "string") throw badRequest("message must be text (empty clears the per-window override)");
          try {
            const r = deps.store.setSessionContinuationMessage(id, bodyIn.message, "user");
            ssePush("sessions-changed", {});
            return json(res, 200, r);
          } catch (e) {
            return json(res, 409, { ok: false, detail: e instanceof Error ? e.message : String(e) });
          }
        }
        if (!sub) throw badRequest("POST needs an action: pause|resume|cancel|archive|reset-time|budget|message");
        const r = await deps.controlSession(id, sub as "pause" | "resume" | "cancel");
        ssePush("sessions-changed", {});
        return json(res, r.ok ? 200 : 409, r);
      }
    }

    throw new HttpError(404, `no such endpoint: ${path}`);
  }

  /** One-time nonce → HttpOnly cookie. The URL never carries the token itself. */
  function exchangeAuth(res: ServerResponse, u: URL): void {
    const t = u.searchParams.get("t") ?? "";
    const granted = handoffs.get(t);
    for (const [k, v] of handoffs) if (Date.now() - v > 60_000) handoffs.delete(k); // lazy sweep
    if (!granted || Date.now() - granted > 60_000) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end("handoff nonce invalid or expired — open the UI through `limitless ui`");
      return;
    }
    handoffs.delete(t);
    const token = readFileSync(tokenFile, "utf8").trim();
    // Chromium can commit the next document before the Set-Cookie it arrived
    // with is visible to the renderer. The app's first API and SSE requests
    // then 401 and the UI looks empty until its 5s reconcile. Prove the cookie
    // is live before entering the app; the retry is bounded and always falls
    // through to the UI so a broken cookie cannot trap the user here.
    const scriptNonce = randomBytes(12).toString("base64");
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "set-cookie": `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`,
      "content-security-policy": `default-src 'none'; script-src 'nonce-${scriptNonce}'; style-src 'unsafe-inline'; connect-src 'self'`,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    });
    res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8">` +
      `<meta name="robots" content="noindex"><title>Opening LIMITLESS RESUME</title>` +
      `<style>body{margin:0;display:grid;place-items:center;min-height:100vh;background:#0b0d0c;color:#e8ece9;font:15px system-ui,sans-serif}a{color:#57e0a0}</style>` +
      `</head><body><p>Opening LIMITLESS RESUME… <a href="/">Continue</a></p>` +
      `<script nonce="${scriptNonce}">(async()=>{for(let i=0;i<100;i++){` +
      `try{if((await fetch("/api/health",{cache:"no-store"})).ok)break}catch{}` +
      `await new Promise(r=>setTimeout(r,50))}location.replace("/")})()` +
      `</script></body></html>`);
  }

  function staticOrIndex(res: ServerResponse, path: string): void {
    const root = opts.staticDir;
    if (!root) { res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }); res.end("UI static files not configured"); return; }
    const rel = path === "/" ? "index.html" : path.slice(1);
    const rootResolved = resolve(root);
    const candidate = resolveStaticTarget(rootResolved, rel);
    if (!candidate) { res.writeHead(403, { "content-type": "text/plain; charset=utf-8" }); res.end("forbidden"); return; }
    let target = candidate;
    if (!existsSync(target) || !statSync(target).isFile()) {
      // SPA fallback ONLY for navigational requests without a file extension;
      // a missing asset (.js/.css/...) must 404, never masquerade as index.html.
      if (extname(rel)) { res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }); res.end("not found"); return; }
      target = join(resolve(root), "index.html");
      if (!existsSync(target)) { res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }); res.end("no UI build found"); return; }
    }
    res.writeHead(200, {
      "content-type": MIME[extname(target)] ?? "application/octet-stream",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": UI_CONTENT_SECURITY_POLICY,
      "referrer-policy": "no-referrer",
    });
    res.end(readFileSync(target));
  }

  /** Coalesced push: bursts of writes produce ONE stream data event each. */
  let pushQueued = false;
  function ssePush(event: string, data: unknown): void {
    if (sseClients.length === 0) return;
    if (pushQueued) return;
    pushQueued = true;
    setTimeout(() => {
      pushQueued = false;
      const payload = JSON.stringify(data);
      for (const c of [...sseClients]) {
        try { c.write(`event: ${event}\ndata: ${payload}\n\n`); }
        catch {
          const i = sseClients.indexOf(c);
          if (i >= 0) sseClients.splice(i, 1);
        }
      }
    }, 25);
  }

  // NOTE: placed LAST so every let binding above is initialized before any
  // listen callback or store-change subscriber can fire (TDZ-safe start).
  return new Promise((resolveStart, rejectStart) => {
    server.once("error", rejectStart);
    server.listen(opts.port, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      writeFileSync(join(dir, "control-port.txt"), String(port) + "\n", { mode: 0o600 });
      resolveStart({
        port,
        close: () => new Promise<void>(done => {
          stopChangePush();
          for (const c of sseClients) { try { c.end(); } catch { /* gone */ } }
          sseClients.length = 0;
          server.close(() => done());
        }),
      });
    });
  });
}

/**
 * Resolve a static request against the UI root, rejecting any path that escapes
 * it. A raw `startsWith` check is insufficient: `C:\app\ui-secret` starts with
 * `C:\app\ui` even though it is a sibling. `relative()` gives the boundary
 * check Windows and POSIX both understand.
 */
export function resolveStaticTarget(root: string, rel: string): string | undefined {
  const base = resolve(root);
  const target = normalize(join(base, rel));
  const relToRoot = relative(base, target);
  if (relToRoot === "" || isAbsolute(relToRoot) || relToRoot === ".." || relToRoot.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)) {
    return target === base ? target : undefined;
  }
  return target;
}

function fail(res: ServerResponse, e: unknown, log: ((line: string) => void) | undefined, ctxPath: string): void {
  const status = e instanceof HttpError ? e.status : 500;
  const msg = e instanceof Error ? e.message : String(e);
  if (status >= 500) log?.(`control-plane 500 ${ctxPath}: ${msg}`);
  if (res.headersSent) { try { res.end(); } catch { /* gone */ } return; }
  try {
    res.writeHead(status, {
      "content-type": "application/json",
      "cache-control": "no-store",
      // Error bodies are JSON too; never let a browser re-interpret one.
      "x-content-type-options": "nosniff",
    });
    res.end(JSON.stringify({ error: msg }));
  } catch { /* socket gone */ }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cross-origin-resource-policy": "same-origin",
  });
  res.end(JSON.stringify(body));
}

async function body(req: IncomingMessage, max = 512 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) throw new HttpError(413, "body too large");
    chunks.push(c as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return {};
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw badRequest("expected JSON object body");
  return parsed as Record<string, unknown>;
}

/**
 * PATCH semantics: shallow-merge the scalar knobs and known sub-objects.
 * Live application works because the daemon shares ONE AppConfig instance with
 * every running supervisor (SupervisorContext.config is that same object).
 * Requires-restart fields are documented in the response note.
 */
export function applySettings(current: AppConfig, patch: Record<string, unknown>): AppConfig {
  const merged = mergeSettings(current, patch);
  try {
    return ConfigSchema.parse(merged); // zod problems map to 400 by the caller's HttpError conversion
  } catch (e) {
    throw new HttpError(400, `invalid settings patch: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function mergeSettings(current: AppConfig, patch: Record<string, unknown>): Record<string, unknown> {
  const next = structuredClone(current) as unknown as Record<string, unknown>;
  for (const k of ["autoResume", "manualOnly", "dryRun", "resumeSafetyMarginMs", "postResetExtraDelayMs", "maxUnattendedMs", "unattendedExtendedMaxMs", "unattendedRecoveryWindowMs"] as const) {
    if (k in patch) next[k] = patch[k];
  }
  for (const k of ["retry", "resume", "notifications", "logging", "concurrency", "ui", "defaults", "providers"] as const) {
    if (!(k in patch)) continue;
    const inc = patch[k] as Record<string, unknown> | undefined;
    if (!inc || typeof inc !== "object" || Array.isArray(inc)) throw new HttpError(400, `${k}: expected object`);
    const cur = (next[k] ?? {}) as Record<string, unknown>;
    next[k] = { ...cur };
    const asProviders = next[k] as Record<string, unknown>;
    for (const [sk, sv] of Object.entries(inc)) {
      if (k === "providers") {
        // providers is a MAP: per-key merge, never wholesale replacement.
        const pv = sv;
        const curEntry = cur[sk] ?? {};
        if (pv === null) asProviders[sk] = { enabled: false, adapterArgs: [] };
        else if (typeof pv === "object" && !Array.isArray(pv)) asProviders[sk] = { ...curEntry, ...(pv as Record<string, unknown>) };
        else asProviders[sk] = pv;
      } else {
        if (sv === undefined) throw new HttpError(400, `${k}.${sk}: cannot be unset`);
        (next[k] as Record<string, unknown>)[sk] = sv;
      }
    }
  }
  return next as unknown as AppConfig;
}

function isTerminalState(state: string): boolean {
  return state === "COMPLETED" || state === "FAILED" || state === "CANCELLED";
}

export function normalizeLaunchInput(bodyIn: Record<string, unknown>): RunSpecInput {
  const provider = typeof bodyIn.provider === "string" ? bodyIn.provider : "";
  if (!provider) throw new HttpError(400, "provider is required");
  const workspace = typeof bodyIn.workspace === "string" && bodyIn.workspace.trim() ? bodyIn.workspace : "";
  if (!workspace) throw new HttpError(400, "workspace is required");
  return {
    provider,
    workspace,
    prompt: typeof bodyIn.prompt === "string" && bodyIn.prompt.trim() ? bodyIn.prompt : undefined,
    interactive: bodyIn.interactive === true,
    adapterArgs: Array.isArray(bodyIn.adapterArgs) ? bodyIn.adapterArgs.filter((a): a is string => typeof a === "string") : undefined,
    budgetMs: typeof bodyIn.budgetMs === "number" && Number.isFinite(bodyIn.budgetMs) ? bodyIn.budgetMs : undefined,
  };
}

