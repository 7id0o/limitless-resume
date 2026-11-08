/**
 * Terminal-facing reset information.
 *
 * Pure formatting lives here so the supervising CLI (window/tab title + parked
 * countdown line) and `limitless status` (one-shot + `--watch`) describe the
 * same wake plan identically. Nothing here touches the state machine or the
 * provider; callers pass the latest persisted SessionRecord and `Date.now()`.
 */
import type { SessionRecord } from "../core/types.ts";
import { formatDuration, formatLocal } from "../time/resetTime.ts";

/** "2:32PM" (local) — short enough for a console title. */
function localClock(ms: number): string {
  return formatLocal(ms).replace(/ local$/, "");
}

function countdown(ms: number, now: number): string {
  const remaining = ms - now;
  if (remaining <= 0) return "due now";
  return `in ${formatDuration(remaining)}`;
}

function countdownDetail(ms: number, now: number): string {
  const remaining = ms - now;
  if (remaining <= 0) return `due now (${formatDuration(-remaining)} overdue)`;
  return `in ${formatDuration(remaining)}`;
}

function plural(n: number, singular: string, pluralForm = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : pluralForm}`;
}

/**
 * Window/tab title while THIS process supervises the session. Kept free of
 * event text (stateReason/lastError) so terminal titles never expose logs.
 */
export function sessionTitle(s: SessionRecord | undefined, now: number): string {
  if (!s) return "limitless — no session";
  switch (s.state) {
    case "INITIALIZING":
      return "limitless — starting";
    case "RUNNING":
      return s.resumeCount > 0
        ? `limitless — running · ${plural(s.resumeCount, "resume")}`
        : "limitless — running";
    case "RATE_LIMITED":
      return "limitless — rate limited · retrying";
    case "WAITING_FOR_RESET": {
      const reset = s.resetAtMs ? `reset ${localClock(s.resetAtMs)}` : "reset pending";
      const wake = s.nextWakeAtMs ? `resume ${countdown(s.nextWakeAtMs, now)}` : "resume pending";
      return `limitless — ${reset} · ${wake}`;
    }
    case "CHECKING_AVAILABILITY":
      return "limitless — checking availability";
    case "RESUMING":
      return "limitless — resuming";
    case "PAUSED":
      return "limitless — paused";
    case "WAITING_FOR_USER":
      return "limitless — waiting for you";
    case "COMPLETED":
      return "limitless — completed";
    case "FAILED":
      return "limitless — failed";
    case "CANCELLED":
      return "limitless — cancelled";
    default:
      return `limitless — ${String(s.state).toLowerCase()}`;
  }
}

/**
 * Live one-line countdown drawn while the CLI is parked between TUI
 * generations (safe: no child owns the terminal then).
 */
export function parkedLine(s: SessionRecord | undefined, now: number): string {
  if (!s) return "supervisor state unavailable";
  if (s.state === "WAITING_FOR_RESET") {
    const reset = s.resetAtMs ? formatLocal(s.resetAtMs) : "pending";
    const wake = s.nextWakeAtMs ? `${formatLocal(s.nextWakeAtMs)} (${countdown(s.nextWakeAtMs, now)})` : "pending";
    return `waiting for quota reset — reset ${reset} · resume ${wake} · ${plural(s.retryCount, "retry", "retries")}`;
  }
  if (s.state === "WAITING_FOR_USER") {
    return `waiting for you${s.stateReason ? ` — ${s.stateReason}` : ""}; supervision continues after the agent exits`;
  }
  if (s.state === "PAUSED") {
    return `paused${s.stateReason ? ` — ${s.stateReason}` : ""}; run \`limitless resume ${s.id.slice(0, 8)}\` to continue`;
  }
  if (s.state === "RESUMING" || s.state === "CHECKING_AVAILABILITY") return "resuming automatically…";
  if (s.state === "RUNNING") return "agent running…";
  if (s.state === "RATE_LIMITED") return "rate limited; retrying automatically…";
  return `state ${s.state}${s.stateReason ? ` — ${s.stateReason}` : ""}`;
}

/** Compact row for `status --watch` when several sessions are shown. */
export function watchRow(s: SessionRecord, now: number): string {
  const reset = s.resetAtMs ? localClock(s.resetAtMs) : "—";
  const wake = s.nextWakeAtMs ? `${localClock(s.nextWakeAtMs)} ${countdown(s.nextWakeAtMs, now)}` : "—";
  return `${s.id.slice(0, 8)}  ${s.provider.padEnd(7)} ${s.state.padEnd(20)} reset ${reset.padEnd(7)} resume ${wake}`;
}

/** Full status block for one session (shared by `status` and `status --watch`). */
export function statusBlock(s: SessionRecord, now: number): string {
  const reset = s.resetAtMs
    ? `${new Date(s.resetAtMs).toISOString()}${s.resetBasis ? ` (${s.resetBasis})` : ""} · ${formatLocal(s.resetAtMs)} · ${countdownDetail(s.resetAtMs, now)}`
    : "—";
  const wake = s.nextWakeAtMs
    ? `${new Date(s.nextWakeAtMs).toISOString()} · ${formatLocal(s.nextWakeAtMs)} · ${countdownDetail(s.nextWakeAtMs, now)}`
    : "—";
  return `${s.id}
  provider:    ${s.displayName} (${s.provider}${s.providerVersion ? ` ${s.providerVersion}` : ""})
  workspace:   ${s.workspace}
  state:       ${s.state}${s.stateReason ? ` — ${s.stateReason}` : ""}
  session ref: ${s.sessionRef ?? "(none yet)"}
  reset:       ${reset}
  next wake:   ${wake}
  retries:     ${s.retryCount} (windows used: ${s.usageWindow})
  last error:  ${s.lastError ?? "—"}
  resume op:   ${s.resumeOpId ? `${s.resumeOpId} (${s.resumeOpState})` : "—"}`;
}

export interface ResetTicker {
  /** Toggle between TUI-owned terminal (title only) and parked (title + line). */
  setAttached(attached: boolean): void;
  stop(): void;
}

export interface ResetTickerOptions {
  intervalMs?: number;
  out?: NodeJS.WritableStream;
  title?: boolean;
  /** Defaults to true so a live TUI is never written over. */
  startAttached?: boolean;
}

/**
 * Periodically refresh the console title (Node uses SetConsoleTitleW on
 * Windows, so the TUI is untouched). When parked, also redraw one stderr line
 * in place; `setAttached(true)` clears it before a new TUI takes over.
 */
export function startResetTicker(
  getSession: () => SessionRecord | undefined,
  opts: ResetTickerOptions = {},
): ResetTicker {
  const out = opts.out ?? process.stderr;
  const originalTitle = process.title;
  let attached = opts.startAttached ?? true;
  let lineOpen = false;
  let lastTitle = "";
  let stopped = false;

  const clearLine = (): void => {
    if (!lineOpen) return;
    out.write("\r\x1b[K");
    lineOpen = false;
  };

  const tick = (): void => {
    if (stopped) return;
    let s: SessionRecord | undefined;
    try { s = getSession(); } catch { s = undefined; }
    const now = Date.now();
    if (opts.title !== false) {
      const title = sessionTitle(s, now);
      if (title !== lastTitle) {
        lastTitle = title;
        try { process.title = title; } catch { /* non-fatal */ }
      }
    }
    if (!attached) {
      out.write(`\r${parkedLine(s, now)}\x1b[K`);
      lineOpen = true;
    }
  };

  tick();
  const timer = setInterval(tick, opts.intervalMs ?? 1_000);

  return {
    setAttached(next: boolean): void {
      if (stopped || attached === next) return;
      attached = next;
      if (next) clearLine();
      else tick();
    },
    stop(): void {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      clearLine();
      if (opts.title !== false) {
        try { process.title = originalTitle; } catch { /* non-fatal */ }
      }
    },
  };
}
