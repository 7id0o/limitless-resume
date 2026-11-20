import { useEffect, useMemo, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import { api, fmtDateTime, type Health, type ProviderInfo, type SessionRecord } from "../api";
import {
  EmptyState, Icon, PageHeader, ReadinessBadge, StateBadge, copyText, errorText,
  modelFromArgs, projectName, providerGlyph, providerName, useUI,
} from "../shared";
import { filterSessions, isHistory, isRunning, TERMINAL, type DashboardFilter } from "../sessionView";
import { summarizeSessions } from "../../../src/ui/sessionCounts.ts";
import type { Nav } from "../app";

const FILTERS: Array<{ id: DashboardFilter; label: string }> = [
  { id: "all", label: "Active" },
  { id: "running", label: "Running" },
  { id: "waiting", label: "Waiting" },
  { id: "needs", label: "Needs attention" },
  { id: "history", label: "History" },
];

export function Overview(props: { sessions: SessionRecord[]; sessionsReady: boolean; health?: Health; now: number; nav: Nav }) {
  const { sessions, health, now, nav } = props;
  const [filter, setFilter] = useState<DashboardFilter>("all");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const counts = useMemo(() => summarizeSessions(sessions), [sessions]);
  const visible = useMemo(() => filterSessions(sessions, filter, query), [sessions, filter, query]);
  const selectableHistory = visible.filter(s => isHistory(s) && !isRunning(s) && !s.archivedAtMs && !s.status?.archived);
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
    all: 0, running: counts.running, waiting: counts.scheduled, needs: counts.needsUser, history: counts.history,
  } as Record<DashboardFilter, number>)[id];

  return (
    <div class="page">
      <PageHeader
        eyebrow="Supervision"
        title="Overview"
        subtitle="Your coding agents keep their native terminal. This view reports only verified processes, durable recovery plans, and work that needs a human."
        actions={<button class="btn primary" onClick={() => nav("launcher")}><Icon name="plus" size={15} />New session</button>}
      />

      {health && !health.db.ok && (
        <div class="banner banner-error" role="alert">
          <Icon name="alert" size={17} />
          <div><b>State database degraded.</b> Recovery plans remain persisted, but continuations are held until writes recover. {health.db.detail}</div>
        </div>
      )}

      <Onboarding health={health} sessions={sessions} ready={props.sessionsReady} nav={nav} />

      <section class="metric-grid" aria-label="Session summary">
        <Metric label="Running agents" value={counts.running} tone="live" icon="activity" onClick={() => setFilter("running")} />
        <Metric label="Recovery scheduled" value={counts.scheduled} tone="wait" icon="clock" onClick={() => setFilter("waiting")} />
        <Metric label="Needs intervention" value={counts.needsUser} tone={counts.needsUser ? "attention" : "quiet"} icon="alert" onClick={() => setFilter("needs")} />
        <Metric label="Completed" value={counts.completed} tone="quiet" icon="check" onClick={() => setFilter("history")} />
        <Metric label="Failed / cancelled" value={counts.failed} tone={counts.failed ? "danger" : "quiet"} icon="stop" onClick={() => setFilter("history")} />
      </section>

      <section class="session-section">
        <div class="section-head">
          <div>
            <h2>Sessions</h2>
            <p class="section-note">{counts.running ? `${counts.running} verified process${counts.running === 1 ? "" : "es"} running now.` : "No verified agent process is running right now."}</p>
          </div>
          <div class="search-field">
            <Icon name="search" size={15} />
            <input type="search" value={query} placeholder="Search provider, project, id…" aria-label="Search sessions"
              onInput={e => setQuery((e.target as HTMLInputElement).value)} />
            {query && <button aria-label="Clear search" onClick={() => setQuery("")}><Icon name="x" size={13} /></button>}
          </div>
        </div>

        <div class="filter-bar" role="tablist" aria-label="Session filters">
          {FILTERS.map(f => {
            const count = countsFor(f.id);
            return (
              <button key={f.id} role="tab" aria-selected={filter === f.id} class={"filter-btn" + (filter === f.id ? " active" : "")}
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
          <EmptyState icon={sessions.length ? "search" : "terminal"} title={sessions.length ? "No matching sessions" : "No sessions yet"}>
            {sessions.length
              ? <>Try a different filter or clear the search.</>
              : <>Launch a native provider terminal under <b>New session</b>, or run <span class="mono">limitless codex</span> from a project directory.</>}
            {!sessions.length && <button class="btn primary" onClick={() => nav("launcher")}><Icon name="plus" size={15} />Open a session</button>}
          </EmptyState>
        ) : (
          <div class="session-list">
            {visible.map(s => (
              <SessionRow key={s.id} s={s} now={now} nav={nav} ui={ui}
                selectable={filter === "history" && isHistory(s) && !isRunning(s) && !s.archivedAtMs}
                selected={selected.has(s.id)} toggle={() => toggle(s.id)} />
            ))}
          </div>
        )}
      </section>

      {health && (
        <details class="runtime-card">
          <summary>
            <span><Icon name="database" size={15} />Runtime identity</span>
            <span>{health.profile === "isolated" ? "Isolated profile" : "Default profile"} · {health.totalSessions ?? 0} persisted sessions</span>
          </summary>
          <dl class="facts">
            <dt>Daemon</dt><dd>pid {health.daemonPid} · v{health.version ?? "unknown"}</dd>
            <dt>Control plane</dt><dd>127.0.0.1:{health.uiPort ?? "?"}</dd>
            <dt>State database</dt><dd>{health.statePath ?? "unknown"} · {health.db.ok ? "healthy" : "degraded"}</dd>
            <dt>Configuration</dt><dd>{health.configPath || "(default)"}</dd>
            <dt>Executable</dt><dd>{health.daemonExecutable ?? "unknown"}</dd>
            <dt>Daemon script</dt><dd>{health.daemonScript ?? "—"}</dd>
          </dl>
          {health.profile === "isolated" && (
            <div class="banner banner-warn"><Icon name="alert" size={16} /><div><b>This is an isolated state database.</b> Sessions and counts here are temporary and will not appear in the default CLI profile.</div></div>
          )}
        </details>
      )}
    </div>
  );
}

function Metric(props: { label: string; value: number; tone: string; icon: Parameters<typeof Icon>[0]["name"]; onClick: () => void }) {
  return (
    <button class={"metric metric-" + props.tone} onClick={props.onClick}>
      <span class="metric-icon"><Icon name={props.icon} size={16} /></span>
      <span class="metric-value">{props.value}</span>
      <span class="metric-label">{props.label}</span>
    </button>
  );
}

function SessionRow(props: {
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
        <span class="provider-glyph" aria-hidden="true">{providerGlyph(s.provider)}</span>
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
          <button class="btn sm primary" disabled={!!busy} onClick={e => void act("resume", e)} title="Resume this exact conversation now">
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
    <button class={"icon-btn" + (props.danger ? " danger" : "")} title={props.label} aria-label={props.label} disabled={props.busy} onClick={props.onClick}>
      <Icon name={props.busy ? "refresh" : props.icon} size={14} class={props.busy ? "spin" : undefined} />
    </button>
  );
}

function nextSummary(s: SessionRecord, now: number): string {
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

function lastActivity(s: SessionRecord): string {
  const reason = s.stateReason ?? "No recent event";
  return reason.length > 86 ? reason.slice(0, 83) + "…" : reason;
}

function formatCountdown(ms: number): string {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  if (sec < 60) return `in ${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `in ${min}m`;
  const hrs = Math.floor(min / 60);
  return `in ${hrs}h ${min % 60}m`;
}

/* --------------------------------------------------------------- welcome */

function Onboarding(props: { health?: Health; sessions: SessionRecord[]; ready: boolean; nav: Nav }) {
  const [visible, setVisible] = useState(() => {
    try { return localStorage.getItem("limitless.onboarded") !== "1"; } catch { return false; }
  });
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [provider, setProvider] = useState("codex");
  const [workspace, setWorkspace] = useState("");
  const [autoResume, setAutoResume] = useState(false);
  const [busy, setBusy] = useState(false);
  const ui = useUI();

  useEffect(() => {
    if (!visible) return;
    // History means this machine has already been used; do not replay
    // onboarding over an existing installation.
    if (props.sessions.length > 0) {
      try { localStorage.setItem("limitless.onboarded", "1"); } catch { /* ignore */ }
      setVisible(false);
      return;
    }
    if (providers.length) return;
    void api.providers().then(r => {
      setProviders(r.providers);
      const first = r.providers.find(p => p.installed && p.enabled !== false);
      if (first) setProvider(first.provider);
    }).catch(() => {});
  }, [visible, props.sessions.length, providers.length]);

  if (!visible || !props.ready) return null;

  const dismiss = (launch: boolean) => {
    try { localStorage.setItem("limitless.onboarded", "1"); } catch { /* ignore */ }
    setVisible(false);
    if (launch) props.nav("launcher");
  };

  const save = async (launch: boolean) => {
    setBusy(true);
    try {
      await api.patchSettings({ defaults: { provider, workspace, mode: "native" }, autoResume });
      dismiss(launch);
      ui.notify("ok", launch ? "Defaults saved. Choose the project folder and open your first terminal." : "Setup saved. You can change every option in Settings.");
    } catch (e) {
      ui.notify("err", errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const installed = providers.filter(p => p.installed && p.enabled !== false);
  return (
    <section class="welcome">
      <div class="welcome-main">
        <div class="eyebrow"><Icon name="spark" size={14} />Welcome</div>
        <h2>Work normally. Keep the conversation.</h2>
        <p>LIMITLESS RESUME runs beside your coding agent, detects a genuine quota interruption, waits for the provider's reset, and restores the <b>same</b> conversation. It does not bypass quotas or approve tools for you.</p>
        <div class="welcome-steps">
          <Step n="01" title="Agent installed" ok={installed.length > 0}>{installed.length ? `${installed.length} CLI${installed.length === 1 ? "" : "s"} detected` : "No supported CLI detected on PATH"}</Step>
          <Step n="02" title="Daemon ready" ok={!!props.health?.ok}>{props.health ? `pid ${props.health.daemonPid} · v${props.health.version ?? "?"}` : "Waiting for the daemon"}</Step>
          <Step n="03" title="State healthy" ok={props.health?.db.ok === true}>{props.health?.db.ok ? "SQLite is responsive" : "Database needs attention"}</Step>
        </div>
      </div>
      <div class="welcome-setup">
        <label class="field"><span>Default agent</span>
          <select value={provider} onInput={e => setProvider((e.target as HTMLSelectElement).value)}>
            {providers.filter(p => p.installed && p.enabled !== false).map(p => <option key={p.provider} value={p.provider}>{p.displayName}{p.version ? ` — ${p.version}` : ""}</option>)}
            {!installed.length && <option value="codex">Codex (not detected)</option>}
          </select>
        </label>
        <label class="field"><span>Default project <em>optional</em></span>
          <input type="text" value={workspace} placeholder="C:\Projects\my-app" onInput={e => setWorkspace((e.target as HTMLInputElement).value)} />
        </label>
        <label class="check-row">
          <input type="checkbox" checked={autoResume} onChange={e => setAutoResume((e.target as HTMLInputElement).checked)} />
          <span><b>Resume automatically after a verified quota reset</b><small>Explicit opt-in. Without it, sessions wait for you.</small></span>
        </label>
        <div class="welcome-actions">
          <button class="btn primary" disabled={busy} onClick={() => void save(true)}>Set up and open session</button>
          <button class="btn ghost" disabled={busy} onClick={() => void save(false)}>Save only</button>
        </div>
        <button class="link-btn" onClick={() => dismiss(false)}>Skip for now</button>
      </div>
    </section>
  );
}

function Step(props: { n: string; title: string; ok: boolean; children: ComponentChildren }) {
  return (
    <div class="setup-step">
      <span class={"step-dot " + (props.ok ? "ok" : "")}>{props.ok ? <Icon name="check" size={12} /> : props.n}</span>
      <span><b>{props.title}</b><small>{props.children}</small></span>
    </div>
  );
}
