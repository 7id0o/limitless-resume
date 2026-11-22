/**
 * Terminal-facing reset information.
 *
 * Pure formatting lives here so the supervising CLI (window/tab title + parked
 * countdown line) and `limitless status` (one-shot + `--watch`) describe the
 * same wake plan identically. Nothing here touches the state machine or the
 * provider; callers pass the latest persisted SessionRecord and `Date.now()`.
 */
import type { SessionRecord } from "../core/types.ts";
import { assessUnattendedBudget, DEFAULT_UNATTENDED_RECOVERY_WINDOW_MS } from "../core/unattended.ts";
import { formatDuration, formatLocal } from "../time/resetTime.ts";

/** "2:32PM" (local) — short enough for a console title. */
function localClock(ms: number): string {
  return formatLocal(ms).replace(/ local$/, "");
}

/**
 * "14:05:23" (local, 24h) — the live clock in the console title. Built from
 * date components (not Intl) so it stays fixed-width and test-stable across
 * locales; the user's timezone is still respected.
 */
export function formatClock(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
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
 * Always starts with a live HH:MM:SS clock: it doubles as the in-terminal
 * timer (Codex only owns the prompt box, not the window title) and lets the
 * ticker re-assert our title after the TUI overwrites it.
 */
export function sessionTitle(s: SessionRecord | undefined, now: number): string {
  const clock = formatClock(now);
  if (!s) return `limitless — ${clock} · no session`;
  switch (s.state) {
    case "INITIALIZING":
      return `limitless — ${clock} · starting`;
    case "RUNNING":
      return s.resumeCount > 0
        ? `limitless — ${clock} · running · ${plural(s.resumeCount, "resume")}`
        : `limitless — ${clock} · running`;
    case "RATE_LIMITED":
      return `limitless — ${clock} · rate limited · retrying`;
    case "WAITING_FOR_RESET": {
      const reset = s.resetAtMs
        ? `reset ${localClock(s.resetAtMs)}${s.resetBasis === "conservative-policy" ? " est" : s.resetBasis === "user-provided" ? " user" : ""}`
        : "reset pending";
      const wake = s.nextWakeAtMs ? `resume ${countdown(s.nextWakeAtMs, now)}` : "resume pending";
      return `limitless — ${clock} · ${reset} · ${wake}`;
    }
    case "CHECKING_AVAILABILITY":
      return `limitless — ${clock} · checking availability`;
    case "RESUMING":
      return `limitless — ${clock} · resuming`;
    case "PAUSED":
      return `limitless — ${clock} · paused`;
    case "WAITING_FOR_USER":
      return `limitless — ${clock} · waiting for you`;
    case "COMPLETED":
      return `limitless — ${clock} · completed`;
    case "FAILED":
      return `limitless — ${clock} · failed`;
    case "CANCELLED":
      return `limitless — ${clock} · cancelled`;
    default:
      return `limitless — ${clock} · ${String(s.state).toLowerCase()}`;
  }
}

/**
 * Live one-line countdown drawn while the CLI is parked between TUI
 * generations (safe: no child owns the terminal then). Prefixed with the same
 * HH:MM:SS clock as the title so the parked view keeps a live timer.
 */
export function parkedLine(s: SessionRecord | undefined, now: number): string {
  const clock = formatClock(now);
  if (!s) return `${clock} · supervisor state unavailable`;
  if (s.state === "WAITING_FOR_RESET") {
    const reset = s.resetAtMs
      ? `${formatLocal(s.resetAtMs)}${s.resetBasis === "conservative-policy" ? " (ESTIMATED)" : s.resetBasis === "user-provided" ? " (user-provided)" : ""}`
      : "no provider timestamp";
    const wake = s.nextWakeAtMs ? `${formatLocal(s.nextWakeAtMs)} (${countdown(s.nextWakeAtMs, now)})` : "pending";
    return `${clock} · waiting for quota reset — ${reset} · resume ${wake} · ${plural(s.retryCount, "retry", "retries")}`;
  }
  if (s.state === "WAITING_FOR_USER") {
    return `${clock} · waiting for you${s.stateReason ? ` — ${s.stateReason}` : ""}; supervision continues after the agent exits`;
  }
  if (s.state === "PAUSED") {
    return `${clock} · paused${s.stateReason ? ` — ${s.stateReason}` : ""}; run \`limitless resume ${s.id.slice(0, 8)}\` to continue`;
  }
  if (s.state === "RESUMING" || s.state === "CHECKING_AVAILABILITY") return `${clock} · resuming automatically…`;
  if (s.state === "RUNNING") return `${clock} · agent running…`;
  if (s.state === "RATE_LIMITED") return `${clock} · rate limited; retrying automatically…`;
  return `${clock} · state ${s.state}${s.stateReason ? ` — ${s.stateReason}` : ""}`;
}

/** Compact row for `status --watch` when several sessions are shown. */
export function watchRow(s: SessionRecord, now: number): string {
  const reset = s.resetAtMs ? localClock(s.resetAtMs) : "—";
  const wake = s.nextWakeAtMs ? `${localClock(s.nextWakeAtMs)} ${countdown(s.nextWakeAtMs, now)}` : "—";
  return `${s.id.slice(0, 8)}  ${s.provider.padEnd(7)} ${s.state.padEnd(20)} reset ${reset.padEnd(7)} resume ${wake}`;
}

/** Full status block for one session (shared by `status` and `status --watch`). */
export function statusBlock(s: SessionRecord, now: number, recoveryWindowMs = DEFAULT_UNATTENDED_RECOVERY_WINDOW_MS): string {
  const reset = s.resetAtMs
    ? `${new Date(s.resetAtMs).toISOString()}${s.resetBasis ? ` (${s.resetBasis})` : ""} · ${formatLocal(s.resetAtMs)} · ${countdownDetail(s.resetAtMs, now)}`
    : s.resetBasis === "conservative-policy" ? "no provider timestamp — bounded ESTIMATED checks authorized" : "—";
  const wake = s.nextWakeAtMs
    ? `${new Date(s.nextWakeAtMs).toISOString()}${s.resetBasis === "conservative-policy" ? " (estimated)" : s.resetBasis === "user-provided" ? " (user-provided)" : ""} · ${formatLocal(s.nextWakeAtMs)} · ${countdownDetail(s.nextWakeAtMs, now)}`
    : "—";
  const budget = assessUnattendedBudget({ nowMs: now, budgetExpiresAtMs: s.budgetExpiresAtMs, resetAtMs: s.resetAtMs, wakeAtMs: s.nextWakeAtMs, recoveryWindowMs });
  const local = s.budgetExpiresAtMs
    ? `${new Date(s.budgetExpiresAtMs).toISOString()} · ${formatLocal(s.budgetExpiresAtMs)} · local supervision cap, NOT the provider quota deadline`
    : "No local supervision budget";
  const coverage = budget.requiredBudgetDeadlineMs === undefined
    ? budget.coverage
    : `${budget.coverage}${budget.shortfallMs > 0 ? ` (${formatDuration(budget.shortfallMs)} short of wake + ${formatDuration(recoveryWindowMs)} recovery window)` : ""}`;
  return `${s.id}
  provider:    ${s.displayName} (${s.provider}${s.providerVersion ? ` ${s.providerVersion}` : ""})
  workspace:   ${s.workspace}
  state:       ${s.state}${s.stateReason ? ` — ${s.stateReason}` : ""}
  session ref: ${s.sessionRef ?? "(none yet)"}
  provider quota reset: ${reset}
  provider-safe wake:   ${wake}
  local budget:         ${local}
  budget coverage:      ${coverage}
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
    // Re-assert the title every tick: interactive providers (Codex) also set
    // the console title, and a de-dupe guard would let their title stick until
    // our next state change. One assignment per second is free on all OSes.
    if (opts.title !== false) {
      try { process.title = sessionTitle(s, now); } catch { /* non-fatal */ }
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
      const leavingTui = attached && !next;
      attached = next;
      if (next) clearLine();
      else {
        // The TUI's last line may be unterminated when the PTY closes; start
        // the parked line on a fresh row instead of overprinting it.
        if (leavingTui) out.write("\n");
        tick();
      }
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
