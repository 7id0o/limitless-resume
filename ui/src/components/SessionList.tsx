import { useMemo, useState } from "preact/hooks";
import { api, fmtDuration, fmtTime, type SessionRecord } from "../api";
import {
  EmptyState, Icon, ReadinessBadge, StateBadge, copyText, errorText,
  modelFromArgs, projectName, providerGlyph, providerName, useUI,
} from "../shared";
import { filterSessions, isHistory, isRunning, TERMINAL, type DashboardFilter } from "../sessionView";
import { summarizeSessions } from "../../../src/ui/sessionCounts.ts";
import type { Nav } from "../app";

export const SESSION_FILTERS: Array<{ id: DashboardFilter; label: string }> = [
  { id: "all", label: "Active" },
  { id: "running", label: "Running" },
  { id: "waiting", label: "Waiting" },
  { id: "needs", label: "Needs attention" },
  { id: "history", label: "History" },
];

export function SessionExplorer(props: {
  sessions: SessionRecord[];
  now: number;
  nav: Nav;
  initialFilter?: DashboardFilter;
  compact?: boolean;
}) {
  const [filter, setFilter] = useState<DashboardFilter>(props.initialFilter ?? "all");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const counts = useMemo(() => summarizeSessions(props.sessions), [props.sessions]);
  const visible = useMemo(() => filterSessions(props.sessions, filter, query), [props.sessions, filter, query]);
  const selectableHistory = visible.filter(s => isHistory(s) && !isRunning(s) && !s.archivedAtMs && !s.status?.archived);
  const liveCount = props.sessions.filter(s => !isHistory(s)).length;
  const ui = useUI();

  const toggle = (id: string) => setSelected(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const archiveSelected = async () => {
    if (!selected.size) return;
    try {
      const r = await api.archiveMany([...selected]);
      setSelected(new Set());
      ui.notify(r.rejected.length ? "err" : "ok",
        `Archived ${r.archived.length} session${r.archived.length === 1 ? "" : "s"}.${r.rejected.length ? ` ${r.rejected.length} refused: ${r.rejected[0]!.detail}` : " Provider conversations and logs were not deleted."}`);
    } catch (e) {
      ui.notify("err", errorText(e));
    }
  };

  const countsFor = (id: DashboardFilter): number => ({
    all: liveCount,
    running: counts.running,
    waiting: counts.scheduled,
    needs: counts.needsUser,
    history: counts.history,
  } as Record<DashboardFilter, number>)[id];

  return (
    <div class={"session-explorer" + (props.compact ? " compact" : "")}>
      <div class="section-head">
        <div>
          <h2>Sessions</h2>
          <p class="section-note">
            {counts.running
              ? `${counts.running} verified process${counts.running === 1 ? "" : "es"} running now.`
              : "No verified agent process is running right now."}
          </p>
        </div>
        <div class="search-field">
          <Icon name="search" size={15} />
          <input type="search" value={query} placeholder="Search provider, project, id…" aria-label="Search sessions"
            onInput={e => setQuery((e.target as HTMLInputElement).value)} />
          {query && <button aria-label="Clear search" onClick={() => setQuery("")}><Icon name="x" size={13} /></button>}
        </div>
      </div>

      <div class="filter-bar" role="tablist" aria-label="Session filters">
        {SESSION_FILTERS.map(f => {
          const count = countsFor(f.id);
          return (
            <button key={f.id} role="tab" aria-selected={filter === f.id}
              class={"filter-btn" + (filter === f.id ? " active" : "")}
              onClick={() => { setFilter(f.id); setSelected(new Set()); }}>
              {f.label}{count > 0 && <span>{count}</span>}
            </button>
          );
        })}
        <span class="filter-spacer" />
        {filter === "history" && selectableHistory.length > 0 && (
          <button class="btn sm" disabled={!selected.size} onClick={() => void archiveSelected()}>
            <Icon name="archive" size={13} />Archive selected ({selected.size})
          </button>
        )}
      </div>

      {visible.length === 0 ? (
        <EmptyState icon={props.sessions.length ? "search" : "terminal"}
          title={props.sessions.length ? "No matching sessions" : "No sessions yet"}>
          {props.sessions.length
            ? "Try a different filter or clear the search."
            : <>Launch a native provider terminal under <b>New session</b>, or run <span class="mono">limitless codex</span> from a project directory.</>}
          {!props.sessions.length && (
            <button class="btn primary" onClick={() => props.nav("launcher")}>
              <Icon name="plus" size={15} />Open a session
            </button>
          )}
        </EmptyState>
      ) : (
        <div class="session-list">
          {visible.map(s => (
            <SessionRow key={s.id} s={s} now={props.now} nav={props.nav} ui={ui}
              selectable={filter === "history" && isHistory(s) && !isRunning(s) && !s.archivedAtMs}
              selected={selected.has(s.id)} toggle={() => toggle(s.id)} />
          ))}
        </div>
      )}
    </div>
  );
}

export function SessionRow(props: {
  s: SessionRecord; now: number; nav: Nav;
  ui: ReturnType<typeof useUI>; selectable: boolean; selected: boolean; toggle: () => void;
}) {
  const { s, nav, ui } = props;
  const status = s.status;
  const model = modelFromArgs(s.adapterArgs);
  const needs = status?.needsUser && !TERMINAL.has(s.state);
  const canStop = !TERMINAL.has(s.state) && s.state !== "PAUSED";
  const canArchive = !isRunning(s) && !s.status?.archived && ![
    "INITIALIZING", "RUNNING", "RESUMING", "CHECKING_AVAILABILITY", "RATE_LIMITED", "WAITING_FOR_RESET",
  ].includes(s.state);
  const readiness = status?.readiness;
  const [busy, setBusy] = useState<string | null>(null);

  const act = async (action: "pause" | "resume" | "cancel" | "archive", e: MouseEvent) => {
    e.stopPropagation();
    if (busy) return;
    if (action === "cancel" || action === "pause") {
      const ok = await ui.confirm(action === "cancel" ? {
        title: "Cancel this session?",
        body: <><p>This explicitly terminates the supervised process tree and marks the session <b>CANCELLED</b>. The provider conversation remains in the provider's own history, but recovery will stop.</p><p class="hint">Use <b>Stop supervision</b> instead if you want the session to remain resumable.</p></>,
        confirmLabel: "Cancel session", danger: true,
      } : {
        title: "Stop supervision?",
        body: <><p>The supervised agent process will be stopped and its wake timer cancelled. The session remains <b>PAUSED</b> and can be resumed later with the same conversation.</p></>,
        confirmLabel: "Stop supervision",
      });
      if (!ok) return;
    }
    setBusy(action);
    try {
      const result = action === "archive" ? await api.archive(s.id) : await api.act(s.id, action);
      ui.notify("ok", result.detail);
    } catch (err) {
      ui.notify("err", errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const copy = async (text: string) => {
    try { await copyText(text); ui.notify("ok", "Copied. No process was touched."); }
    catch (e) { ui.notify("err", errorText(e)); }
  };

  return (
    <article class={"session-row" + (props.selected ? " selected" : "") + (needs ? " needs" : "")}>
      {props.selectable && (
        <label class="row-check" onClick={e => e.stopPropagation()}>
          <input type="checkbox" checked={props.selected} onChange={props.toggle} aria-label={`Select ${s.displayName} session`} />
        </label>
      )}
      <button class="session-open" onClick={() => nav("session", s.id)}>
        <span class="provider-glyph" data-provider={s.provider} aria-hidden="true">{providerGlyph(s.provider)}</span>
        <span class="session-title">
          <span class="session-name">{providerName(s.provider, s.displayName)} <span class="project-tail">{projectName(s.workspace)}</span></span>
          <span class="session-sub">
            <span class="mono">{s.id.slice(0, 8)}</span>
            {model && <> · {model}</>}
            {status?.agentRunning && <span class="process-live"><span class="pulse" />process {status.childPid ? `pid ${status.childPid}` : "running"}</span>}
          </span>
        </span>
        <span class="session-state">
          <StateBadge state={s.state} />
          {readiness && <ReadinessBadge readiness={readiness} />}
        </span>
        <span class="session-next">
          <span>{nextSummary(s, props.now)}</span>
          <small>{s.status?.recoveryArmed ? `${s.resumeCount} resume${s.resumeCount === 1 ? "" : "s"} · ${s.retryCount} retr${s.retryCount === 1 ? "y" : "ies"}` : lastActivity(s)}</small>
        </span>
        <span class="session-chevron"><Icon name="chevron" size={15} /></span>
      </button>

      <div class="session-actions" onClick={e => e.stopPropagation()}>
        {needs && readiness !== "waiting-original-tui" && (
          <button class="btn sm accent" disabled={!!busy} onClick={e => void act("resume", e)} title="Resume this exact conversation now">
            <Icon name="play" size={12} />Resume
          </button>
        )}
        {canStop && <IconAction label="Stop supervision" icon="pause" busy={busy === "pause"} onClick={e => void act("pause", e)} />}
        <IconAction label="Copy reconnect command" icon="copy" onClick={e => { e.stopPropagation(); void copy(`limitless resume ${s.id}`); }} />
        {canArchive && <IconAction label="Archive from active list" icon="archive" busy={busy === "archive"} onClick={e => void act("archive", e)} />}
        {!TERMINAL.has(s.state) && <IconAction label="Cancel session" icon="x" danger busy={busy === "cancel"} onClick={e => void act("cancel", e)} />}
      </div>
    </article>
  );
}

function IconAction(props: {
  label: string; icon: Parameters<typeof Icon>[0]["name"]; onClick: (e: MouseEvent) => void;
  busy?: boolean; danger?: boolean;
}) {
  return (
    <button class={"icon-btn" + (props.danger ? " danger" : "")} title={props.label} aria-label={props.label}
      disabled={props.busy} onClick={props.onClick}>
      <Icon name={props.busy ? "refresh" : props.icon} size={14} class={props.busy ? "spin" : undefined} />
    </button>
  );
}

export function nextSummary(s: SessionRecord, now: number): string {
  if (s.status?.readiness === "waiting-original-tui") return "Waiting for the original TUI to exit";
  if (s.state === "WAITING_FOR_RESET" && s.nextWakeAtMs) {
    if (s.status && !s.status.recoveryArmed) return s.status.recoveryNote;
    const left = s.nextWakeAtMs - now;
    if (left > 0) {
      const estimated = s.resetBasis === "conservative-policy" || s.status?.estimatedNextCheck;
      return `${estimated ? "Estimated check" : "Continuation"} ${formatCountdown(left)}`;
    }
    return "Ready to continue";
  }
  if (s.state === "RUNNING") return "Agent is running normally";
  if (s.state === "PAUSED") return "Supervision stopped";
  if (s.status?.needsUser) return s.status.recoveryNote;
  if (s.state === "COMPLETED") return "Task completed";
  if (s.state === "CANCELLED") return "Explicitly cancelled";
  return s.stateReason ?? "No next action";
}

export function lastActivity(s: SessionRecord): string {
  const reason = s.stateReason ?? "No recent event";
  return reason.length > 86 ? reason.slice(0, 83) + "…" : reason;
}

export function formatCountdown(ms: number): string {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  if (sec < 60) return `in ${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `in ${min}m`;
  const hrs = Math.floor(min / 60);
  if (hrs < 48) return `in ${hrs}h ${min % 60}m`;
  return `in ${Math.floor(hrs / 24)}d ${hrs % 24}h`;
}

export function shortCountdown(ms: number): string {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  const hrs = Math.floor(min / 60);
  if (hrs < 48) return `${hrs}h ${min % 60}m`;
  return `${Math.floor(hrs / 24)}d ${hrs % 24}h`;
}

export function nextRecovery(sessions: SessionRecord[]): SessionRecord | undefined {
  return sessions
    .filter(s => !s.archivedAtMs && !s.status?.archived && s.nextWakeAtMs !== undefined && !TERMINAL.has(s.state))
    .sort((a, b) => (a.nextWakeAtMs ?? Infinity) - (b.nextWakeAtMs ?? Infinity))[0];
}

export { fmtDuration, fmtTime };
