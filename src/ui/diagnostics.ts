import type { BudgetCoverage } from "../core/unattended.ts";
import { redactSecretShapes } from "../logging/logger.ts";

/**
 * Sanitized support export.
 *
 * This is intentionally a projection, not a database dump. It tells a
 * maintainer what the supervisor believed and which transitions happened,
 * while excluding the material that is most likely to be sensitive:
 * prompts, provider argv, workspace paths, raw transcripts, logs, tokens and
 * exact provider conversation identifiers. Free-form reason/audit text is
 * still useful for diagnosis, so paths and secret shapes are redacted rather
 * than dropping the message.
 */

export interface DiagnosticSession {
  id: string;
  provider: string;
  displayName?: string;
  state: string;
  stateReason?: string;
  lastError?: string;
  workspace?: string;
  sessionRef?: string;
  archivedAtMs?: number;
  createdAtMs?: number;
  updatedAtMs?: number;
  resetAtMs?: number;
  resetBasis?: string;
  nextWakeAtMs?: number;
  budgetExpiresAtMs?: number;
  resumeCount?: number;
  retryCount?: number;
  usageWindow?: number;
  resumeOpState?: string;
  status?: {
    agentRunning?: boolean;
    recoveryArmed?: boolean;
    needsUser?: boolean;
    needsKind?: string;
    readiness?: string;
    budgetCoverage?: BudgetCoverage;
  };
}

export interface DiagnosticAuditRow {
  atMs: number;
  actor: string;
  action: string;
  detail?: string;
}

export interface DiagnosticSupervisor {
  uptimeSeconds: number;
  guardian: {
    running: boolean;
    pid?: number;
    installed: boolean;
    phase?: string;
    restarts?: number;
    lastRestartAtMs?: number;
    detail?: string;
  };
  lastExit?: {
    atMs: number;
    reason: string;
    unexpected: boolean;
    detail?: string;
  };
}

export interface SupportBundleInput {
  generatedAtMs: number;
  version: string;
  daemonPid?: number;
  daemonRunning?: boolean;
  platform: string;
  arch: string;
  nodeVersion: string;
  uptimeSeconds: number;
  profile: "default" | "isolated";
  database: { ok: boolean; detail: string };
  supervision: { autoResume: boolean; manualOnly: boolean; dryRun: boolean };
  supervisor?: DiagnosticSupervisor;
  sessions: DiagnosticSession[];
  activity: DiagnosticAuditRow[];
}

export interface SupportBundle {
  schema: "limitless-resume.support/1";
  generatedAt: string;
  app: {
    name: "limitless-resume";
    version: string;
    profile: "default" | "isolated";
  };
  runtime: {
    platform: string;
    arch: string;
    node: string;
    uptimeSeconds: number;
    daemonPid?: number;
    daemonRunning?: boolean;
  };
  database: { ok: boolean; detail: string };
  supervision: { autoResume: boolean; manualOnly: boolean; dryRun: boolean };
  supervisor?: DiagnosticSupervisor;
  counts: {
    total: number;
    active: number;
    running: number;
    scheduled: number;
    needsUser: number;
    completed: number;
    failedOrCancelled: number;
    archived: number;
  };
  sessions: Array<Record<string, unknown>>;
  recentActivity: Array<{ at: string; actor: string; action: string; detail?: string }>;
  exclusions: string[];
}

const MAX_SESSIONS = 250;
const MAX_ACTIVITY = 150;
const MAX_TEXT = 2_000;

/**
 * Remove paths and secret-shaped values from free-form diagnostics text.
 * Workspace paths are removed by exact substitution before the generic path
 * pattern, so the project name itself never survives a partial match.
 */
export function sanitizeDiagnosticText(value: string | undefined, paths: readonly string[] = []): string | undefined {
  if (!value) return undefined;
  let out = value;
  for (const path of paths) {
    if (path && path.length > 3) out = out.split(path).join("<workspace>");
  }
  out = redactSecretShapes(out);
  // Session/provider UUIDs are identifiers, not diagnostic prose. Support
  // exports keep the short prefix on structured fields and replace full ids
  // wherever they appear inside free-form messages.
  out = out.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>");
  // Windows absolute paths, including UNC paths.
  out = out.replace(/(?:\\\\[^\\\s"'<>]+\\[^\s"'<>]*|[A-Za-z]:\\(?:[^\\\s"'<>]+\\)*[^\\\s"'<>]*)/g, "<path>");
  // POSIX home/project and temporary paths. /tmp is included because the
  // tests and the daemon isolate their state under it on Linux and macOS.
  // The lookbehind keeps a URL's own path (https://host/home/x) intact.
  out = out.replace(/(?<![\w:])\/(?:home|Users|tmp|private|var|root|opt|srv|mnt|media|run)\/[^\s"'<>]+/g, "<path>");
  return out.length > MAX_TEXT ? out.slice(0, MAX_TEXT - 1) + "…" : out;
}

function shortRef(ref: string | undefined): string | undefined {
  if (!ref) return undefined;
  if (ref.length <= 8) return ref;
  return `${ref.slice(0, 4)}…${ref.slice(-4)}`;
}

function projectSession(s: DiagnosticSession): Record<string, unknown> {
  const paths = s.workspace ? [s.workspace] : [];
  return {
    idPrefix: s.id.slice(0, 8),
    provider: s.provider,
    displayName: s.displayName,
    state: s.state,
    stateReason: sanitizeDiagnosticText(s.stateReason, paths),
    lastError: sanitizeDiagnosticText(s.lastError, paths),
    archived: s.archivedAtMs !== undefined,
    createdAtMs: s.createdAtMs,
    updatedAtMs: s.updatedAtMs,
    resetAtMs: s.resetAtMs,
    resetBasis: s.resetBasis,
    nextWakeAtMs: s.nextWakeAtMs,
    budgetExpiresAtMs: s.budgetExpiresAtMs,
    resumeCount: s.resumeCount,
    retryCount: s.retryCount,
    usageWindow: s.usageWindow,
    resumeOpState: s.resumeOpState,
    hasSessionRef: !!s.sessionRef,
    // A truncated reference is useful when matching logs across machines,
    // while remaining insufficient to resume or address the conversation.
    conversationRefHint: shortRef(s.sessionRef),
    agentRunning: s.status?.agentRunning === true,
    recoveryArmed: s.status?.recoveryArmed === true,
    needsUser: s.status?.needsUser === true,
    needsKind: s.status?.needsKind,
    readiness: s.status?.readiness,
    budgetCoverage: s.status?.budgetCoverage,
  };
}

export function buildSupportBundle(input: SupportBundleInput): SupportBundle {
  const sessions = input.sessions
    .slice()
    .sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0))
    .slice(0, MAX_SESSIONS);
  const live = input.sessions.filter(s => s.archivedAtMs === undefined);
  const counts = {
    total: input.sessions.length,
    active: live.length,
    running: live.filter(s => s.status?.agentRunning === true).length,
    scheduled: live.filter(s => s.status?.recoveryArmed === true).length,
    needsUser: live.filter(s => s.status?.needsUser === true).length,
    completed: live.filter(s => s.state === "COMPLETED").length,
    failedOrCancelled: live.filter(s => s.state === "FAILED" || s.state === "CANCELLED").length,
    archived: input.sessions.filter(s => s.archivedAtMs !== undefined).length,
  };

  return {
    schema: "limitless-resume.support/1",
    generatedAt: new Date(input.generatedAtMs).toISOString(),
    app: { name: "limitless-resume", version: input.version, profile: input.profile },
    runtime: {
      platform: input.platform,
      arch: input.arch,
      node: input.nodeVersion,
      uptimeSeconds: Math.max(0, Math.round(input.uptimeSeconds)),
      daemonPid: input.daemonPid,
      daemonRunning: input.daemonRunning,
    },
    database: {
      ok: input.database.ok,
      detail: sanitizeDiagnosticText(input.database.detail) ?? "",
    },
    supervision: input.supervision,
    ...(input.supervisor ? {
      supervisor: {
        uptimeSeconds: Math.max(0, Math.round(input.supervisor.uptimeSeconds)),
        guardian: {
          ...input.supervisor.guardian,
          detail: sanitizeDiagnosticText(input.supervisor.guardian.detail),
        },
        lastExit: input.supervisor.lastExit
          ? { ...input.supervisor.lastExit, detail: sanitizeDiagnosticText(input.supervisor.lastExit.detail) }
          : undefined,
      },
    } : {}),
    counts,
    sessions: sessions.map(projectSession),
    recentActivity: input.activity.slice(-MAX_ACTIVITY).map(row => ({
      at: new Date(row.atMs).toISOString(),
      actor: row.actor,
      action: row.action,
      detail: sanitizeDiagnosticText(row.detail),
    })),
    exclusions: [
      "provider prompts and transcripts",
      "provider argv and credentials",
      "workspace paths and project contents",
      "log file contents",
      "control-plane tokens and cookies",
      "full provider conversation identifiers",
    ],
  };
}
