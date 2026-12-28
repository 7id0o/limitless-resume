/** Control-plane client: same-origin JSON + SSE. Cookie auth is set by /auth. */

export interface SessionStatus {
  /** A verified agent child process exists right now. */
  agentRunning: boolean;
  childPid?: number;
  /** Automatic continuation is possible with current policy. */
  recoveryArmed: boolean;
  readiness?: "armed" | "waiting-original-tui" | "agent-running" | "quota-wait" | "needs-action" | "terminal";
  recoveryNote: string;
  needsUser: boolean;
  needsKind?: "quota-time" | "live-child" | "identity" | "auth" | "approval" | "billing" | "workspace" | "budget" | "other";
  estimatedNextCheck?: boolean;
  nextWakeConfirmed?: boolean;
  archived?: boolean;
  providerResetAtMs?: number;
  providerSafeWakeAtMs?: number;
  localBudgetDeadlineMs?: number;
  requiredBudgetDeadlineMs?: number;
  budgetShortfallMs?: number;
  budgetCoverage?: "no-wake" | "no-budget" | "expires-before-wake" | "short-recovery-window" | "covered";
}

export interface SessionRecord {
  id: string;
  status?: SessionStatus;
  provider: string;
  displayName: string;
  workspace: string;
  state: string;
  stateReason?: string;
  sessionRef?: string;
  resetAtMs?: number;
  resetBasis?: string;
  nextWakeAtMs?: number;
  wakeReason?: string;
  resumeCount: number;
  retryCount: number;
  lastError?: string;
  createdAtMs: number;
  updatedAtMs: number;
  masterArgv?: string;
  adapterArgs?: string[];
  continuationMessage?: string;
  logPath?: string;
  taskRef?: string;
  taskPrompt?: string;
  providerVersion?: string;
  archivedAtMs?: number;
  usageWindow?: number;
  satisfiedResetAtMs?: number;
  budgetExpiresAtMs?: number;
  resumeOpState?: string;
}

export interface PromptFinding {
  level: "info" | "warn";
  text: string;
}

export interface PromptRule {
  file: string;
  lines: string[];
}

export interface PromptTranscript {
  read: boolean;
  lines: string[];
  notices: string[];
}

export interface EnhancedPrompt {
  prompt: string;
  kind: string;
  kindLabel: string;
  findings: PromptFinding[];
  files: string[];
  rules: PromptRule[];
  transcript: PromptTranscript;
  context: {
    workspace: string;
    exists: boolean;
    facts: string[];
    fileCount: number;
    stack: string[];
    commands: Array<{ name: string; command: string }>;
    conventions: string[];
    truncated: boolean;
  };
}

export interface Health {
  ok: boolean;
  daemonPid: number;
  version?: string;
  statePath?: string;
  defaultStatePath?: string;
  profile?: "default" | "isolated";
  configPath?: string;
  daemonExecutable?: string;
  daemonScript?: string | null;
  uiPort?: number;
  totalSessions?: number;
  db: { ok: boolean; detail: string };
  supervision: { autoResume: boolean; manualOnly: boolean; dryRun: boolean };
  supervisor?: SupervisorHealth;
  counts: { running: number; scheduled: number; needsUser: number; completed: number; failed: number; history: number };
}

export interface SupervisorHealth {
  uptimeSeconds: number;
  guardian: {
    running: boolean; pid?: number; installed: boolean; phase?: string;
    restarts?: number; lastRestartAtMs?: number; detail?: string;
  };
  lastExit?: {
    atMs: number; reason: string; unexpected: boolean; detail?: string;
  };
}

export interface ActivityRow {
  atMs: number;
  actor: string;
  action: string;
  detail?: string;
}

export interface DiagnosticBundle {
  schema: string;
  generatedAt: string;
  app: { name: string; version: string; profile: "default" | "isolated" };
  runtime: {
    platform: string; arch: string; node: string; uptimeSeconds: number;
    daemonPid?: number; daemonRunning?: boolean;
  };
  database: { ok: boolean; detail: string };
  supervision: { autoResume: boolean; manualOnly: boolean; dryRun: boolean };
  supervisor?: SupervisorHealth;
  counts: {
    total: number; active: number; running: number; scheduled: number;
    needsUser: number; completed: number; failedOrCancelled: number; archived: number;
  };
  sessions: Array<Record<string, unknown>>;
  recentActivity: Array<{ at: string; actor: string; action: string; detail?: string }>;
  exclusions: string[];
}

export interface ProviderInfo {
  provider: string;
  displayName: string;
  enabled: boolean;
  installed?: boolean;
  version?: string;
  binPath?: string;
  detail?: string;
  capabilities?: Record<string, unknown>;
  /** Per-capability verified status from the server matrix. */
  matrix?: Record<string, string>;
  limitations?: string[];
  evidence?: string[];
  verifiedAt?: string;
  docsUrl?: string;
  note?: string;
  error?: string;
}

interface RequestOptions extends Omit<RequestInit, "body"> { body?: unknown }

async function req<T>(path: string, init?: RequestOptions): Promise<T> {
  const { body, headers, signal, ...rest } = init ?? {};
  const opts: RequestInit = { ...rest, headers: { "content-type": "application/json", ...(headers ?? {}) } };
  if (body !== undefined) opts.body = JSON.stringify(body);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  opts.signal = signal ?? controller.signal;
  let r: Response;
  try {
    r = await fetch(path, opts);
  } catch (e) {
    if (controller.signal.aborted) throw new Error("The daemon did not answer within 20 seconds. It may have stopped. Check the connection status, then retry.");
    throw e;
  } finally {
    clearTimeout(timer);
  }
  const text = await r.text();
  const data: unknown = text ? JSON.parse(text) : {};
  if (!r.ok) {
    const msg = (data as { error?: string }).error ?? `HTTP ${r.status}`;
    throw new Error(msg);
  }
  return data as T;
}

export const api = {
  health: () => req<Health>("/api/health"),
  sessions: () => req<{ sessions: SessionRecord[]; nowMs: number }>("/api/sessions?includeArchived=1"),
  session: (id: string) => req<{ session: SessionRecord }>("/api/session/" + id),
  sessionEvents: (id: string) => req<{ events: Array<{ id: number; atMs: number; kind: string; confidence: number; source: string; summary: string }> }>("/api/session/" + id + "/events"),
  sessionAudit: (id: string) => req<{ audit: Array<{ atMs: number; actor: string; action: string; detail?: string }> }>("/api/session/" + id + "/audit"),
  act: (id: string, action: "pause" | "resume" | "cancel") => req<{ ok: boolean; detail: string }>("/api/session/" + id + "/" + action, { method: "POST" }),
  setResetTime: (id: string, atMs: number) => req<{ ok: boolean; detail: string }>("/api/session/" + id + "/reset-time", {
    method: "POST",
    body: { atMs, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone },
  }),
  extendBudget: (id: string, extendMs: number) => req<{ ok: boolean; detail: string; previousDeadlineMs: number; newDeadlineMs: number; state: string }>("/api/session/" + id + "/budget", {
    method: "POST",
    body: { extendMs },
  }),
  setSessionMessage: (id: string, message: string) => req<{ ok: boolean; detail: string; message: string }>("/api/session/" + id + "/message", {
    method: "POST",
    body: { message },
  }),
  archive: (id: string) => req<{ ok: boolean; detail: string }>("/api/session/" + id + "/archive", { method: "POST" }),
  archiveMany: (ids: string[]) => req<{ archived: string[]; rejected: Array<{ id: string; detail: string }> }>("/api/sessions/archive", { method: "POST", body: { ids } }),
  launch: (spec: { provider: string; workspace: string; prompt?: string; adapterArgs?: string[]; budgetMs?: number }) =>
    req<{ sessionId: string; detail?: string }>("/api/sessions", { method: "POST", body: spec }),
  openTerminal: (spec: { provider: string; workspace: string; adapterArgs?: string[] }) =>
    req<{ ok: boolean; detail: string }>("/api/launch-terminal", { method: "POST", body: spec }),
  openFolder: (sessionId: string) =>
    req<{ ok: boolean; detail: string }>("/api/open-folder", { method: "POST", body: { sessionId } }),
  settings: () => req<{ config: Record<string, unknown>; path: string }>("/api/settings"),
  patchSettings: (patch: Record<string, unknown>) => req<{ ok: boolean; note?: string }>("/api/settings", { method: "PATCH", body: patch }),
  setAutostart: (enabled: boolean) => req<{ ok: boolean; detail: string }>("/api/autostart", { method: "POST", body: { enabled } }),
  providers: (refresh = false) => req<{ providers: ProviderInfo[]; nowMs: number }>("/api/providers" + (refresh ? "?refresh=1" : "")),
  activity: (limit = 200) => req<{ activity: ActivityRow[]; nowMs: number }>("/api/activity?limit=" + Math.max(1, Math.min(500, limit))),
  diagnostics: () => req<DiagnosticBundle>("/api/diagnostics"),
  logs: (id: string, after: number, limit = 300, tail = false) => req<{ path: string | null; lines: string[]; nextOffset: number; total: number }>(`/api/logs/${id}?after=${after}&limit=${limit}${tail ? "&tail=1" : ""}`),
  enhancePrompt: (input: {
    draft: string; workspace: string; mode?: "task" | "continuation" | "short"; sessionId?: string; readChat?: boolean;
  }) => req<EnhancedPrompt>("/api/prompt/enhance", { method: "POST", body: input }),
};

/** Single SSE connection; consumers re-quantize their own data. */
export function subscribe(onEvent: (name: string) => void, onStatus: (live: boolean) => void): () => void {
  const es = new EventSource("/api/stream");
  let live = false;
  es.onopen = () => { live = true; onStatus(true); };
  es.onerror = () => { if (live) onStatus(false); live = false; /* EventSource auto-reconnects */ };
  es.addEventListener("sessions-changed", () => onEvent("sessions-changed"));
  es.addEventListener("settings-changed", () => onEvent("settings-changed"));
  return () => es.close();
}

export function fmtTime(ms?: number): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}
export function fmtDateTime(ms?: number): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleString(undefined, { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" });
}
export function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms)) return "—";
  const s = Math.max(0, Math.ceil(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60), r = s % 60;
  if (m < 60) return `${m}m ${r}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}
