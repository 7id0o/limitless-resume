import { useEffect, useMemo, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import { api, fmtDateTime, type Health, type ProviderInfo, type SessionRecord } from "../api";
import {
  EmptyState, Icon, PageHeader, ReadinessBadge, StateBadge, errorText,
  projectName, providerGlyph, providerName, useUI,
} from "../shared";
import { summarizeSessions } from "../../../src/ui/sessionCounts.ts";
import { SessionRow, lastActivity, nextRecovery, nextSummary, shortCountdown } from "../components/SessionList";
import { TERMINAL, isHistory } from "../sessionView";
import type { Nav } from "../app";

export function Overview(props: { sessions: SessionRecord[]; sessionsReady: boolean; health?: Health; now: number; nav: Nav }) {
  const { sessions, health, now, nav } = props;
  const counts = useMemo(() => summarizeSessions(sessions), [sessions]);
  const live = useMemo(() => sessions.filter(s => !isHistory(s)), [sessions]);
  const recovery = useMemo(() => nextRecovery(sessions), [sessions]);
  const running = useMemo(() => live.filter(s => s.status?.agentRunning), [live]);
  const attention = useMemo(() => live.filter(s => s.status?.needsUser || s.state === "WAITING_FOR_USER" || s.state === "PAUSED"), [live]);
  const recent = useMemo(() => live.slice().sort((a, b) => b.updatedAtMs - a.updatedAtMs).slice(0, 4), [live]);
  const ui = useUI();

  return (
    <div class="page overview-page">
      <PageHeader
        eyebrow="Command center"
        title="Overview"
        subtitle="Native terminals stay primary. This is the verified control plane for live processes, durable recovery plans, and work that needs a human."
        actions={
          <>
            <button class="btn" onClick={() => nav("sessions")}><Icon name="sessions" size={15} />All sessions</button>
            <button class="btn primary" onClick={() => nav("launcher")}><Icon name="plus" size={15} />New session</button>
          </>
        }
      />

      {health && !health.db.ok && (
        <div class="banner banner-error" role="alert">
          <Icon name="alert" size={17} />
          <div><b>State database degraded.</b> Recovery plans remain persisted, but continuations are held until writes recover. {health.db.detail}</div>
        </div>
      )}

      <Onboarding health={health} sessions={sessions} ready={props.sessionsReady} nav={nav} />

      <section class="metric-grid" aria-label="Session summary">
        <Metric label="Running agents" value={counts.running} tone="live" icon="activity" onClick={() => nav("sessions")} />
        <Metric label="Recovery scheduled" value={counts.scheduled} tone="wait" icon="clock" onClick={() => nav("sessions")} />
        <Metric label="Needs intervention" value={counts.needsUser} tone={counts.needsUser ? "attention" : "quiet"} icon="alert" onClick={() => nav("sessions")} />
        <Metric label="Completed" value={counts.completed} tone="quiet" icon="check" onClick={() => nav("sessions")} />
        <Metric label="Failed / cancelled" value={counts.failed} tone={counts.failed ? "danger" : "quiet"} icon="stop" onClick={() => nav("sessions")} />
      </section>

      <section class="ops-grid" aria-label="Operational state">
        <RecoveryFocus session={recovery} now={now} nav={nav} autoResume={health?.supervision.autoResume} />

        <div class="attention-panel">
          <div class="section-label">
            <span><Icon name="alert" size={14} />Needs attention</span>
            <span class="section-count">{attention.length}</span>
          </div>
          {attention.length === 0 ? (
            <div class="quiet-state">
              <span class="quiet-mark"><Icon name="shield" size={18} /></span>
              <div><b>Nothing needs you</b><p>No parked sessions, approval prompts, or budget conflicts.</p></div>
            </div>
          ) : (
            <div class="attention-list">
              {attention.slice(0, 4).map(s => (
                <button class="attention-item" key={s.id} onClick={() => nav("session", s.id)}>
                  <span class={"attention-mark state-" + s.state}><Icon name={s.status?.needsKind === "budget" ? "clock" : s.status?.needsKind === "identity" ? "alert" : "pause"} size={14} /></span>
                  <span class="attention-copy">
                    <b>{providerName(s.provider, s.displayName)} <span>{projectName(s.workspace)}</span></b>
                    <small>{s.status?.recoveryNote ?? s.stateReason ?? "Open the session for the exact reason."}</small>
                  </span>
                  <Icon name="chevron" size={14} />
                </button>
              ))}
              {attention.length > 4 && <button class="link-btn attention-more" onClick={() => nav("sessions")}>+{attention.length - 4} more needing attention</button>}
            </div>
          )}
        </div>
      </section>

      <section class="agent-section">
        <div class="section-head">
          <div>
            <h2>Live agents</h2>
            <p class="section-note">{running.length ? "Verified by OS process identity, not by a stale state label." : "No verified agent process is running right now."}</p>
          </div>
          <button class="link-btn" onClick={() => nav("sessions")}>Open workspace <Icon name="chevron" size={12} /></button>
        </div>
        {running.length === 0 ? (
          <EmptyState icon="terminal" title="No live agent">
            {sessions.length
              ? "Scheduled recovery and history remain available in Sessions."
              : <>Run <span class="mono">limitless codex</span> in a project, or open a native terminal from New session.</>}
            <button class="btn" onClick={() => nav("launcher")}><Icon name="terminal" size={14} />Open a terminal</button>
          </EmptyState>
        ) : (
          <div class="agent-grid">
            {running.slice(0, 3).map(s => <AgentCard key={s.id} s={s} now={now} nav={nav} />)}
          </div>
        )}
      </section>

      <section class="recent-section">
        <div class="section-head">
          <div><h2>Recent work</h2><p class="section-note">The latest active sessions, with their real readiness state.</p></div>
          <button class="link-btn" onClick={() => nav("sessions")}>All sessions <Icon name="chevron" size={12} /></button>
        </div>
        {recent.length === 0 ? (
          <EmptyState icon="activity" title="No active session history">New sessions appear here as soon as a provider terminal registers.</EmptyState>
        ) : (
          <div class="session-list">
            {recent.map(s => <SessionRow key={s.id} s={s} now={now} nav={nav} ui={ui} selectable={false} selected={false} toggle={() => {}} />)}
          </div>
        )}
      </section>

      {health && <RuntimeCard health={health} />}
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

function RecoveryFocus(props: { session?: SessionRecord; now: number; nav: Nav; autoResume?: boolean }) {
  const { session: s, now, nav } = props;
  if (!s) {
    return (
      <section class="recovery-focus idle">
        <div class="section-label"><span><Icon name="clock" size={14} />Next recovery</span><span class="policy-tag">{props.autoResume ? "Auto recovery on" : "Manual"}</span></div>
        <div class="recovery-idle">
          <span class="recovery-glyph"><Icon name="shield" size={22} /></span>
          <div><b>No recovery scheduled</b><p>When a provider reports a genuine quota interruption, the exact conversation and its wake plan appear here.</p></div>
        </div>
        <div class="recovery-actions">
          <button class="btn" onClick={() => nav("sessions")}>Review sessions</button>
        </div>
      </section>
    );
  }

  const left = s.nextWakeAtMs !== undefined ? s.nextWakeAtMs - now : 0;
  const reset = s.status?.providerResetAtMs ?? s.resetAtMs;
  const budget = s.budgetExpiresAtMs;
  const armed = s.status?.recoveryArmed === true;
  return (
    <section class={"recovery-focus" + (armed ? " armed" : " blocked")}>
      <div class="section-label">
        <span><Icon name="clock" size={14} />Next recovery</span>
        <span class={"policy-tag " + (armed ? "ok" : "warn")}>{armed ? "Recovery armed" : "Needs review"}</span>
      </div>
      <button class="recovery-identity" onClick={() => nav("session", s.id)}>
        <span class="provider-glyph large" data-provider={s.provider}>{providerGlyph(s.provider)}</span>
        <span><b>{providerName(s.provider, s.displayName)} <em>{projectName(s.workspace)}</em></b><small>{s.id.slice(0, 8)} · {nextSummary(s, now)}</small></span>
        <Icon name="chevron" size={15} />
      </button>
      <div class="recovery-count">
        <b>{shortCountdown(left)}</b>
        <span>{s.status?.estimatedNextCheck ? "until the next estimated check" : "until the provider-safe wake"}</span>
      </div>
      <div class="recovery-meta">
        <div><span>Provider reset</span><b>{fmtDateTime(reset)}</b></div>
        <div><span>Local supervision cap</span><b>{fmtDateTime(budget)}</b></div>
      </div>
      {!armed && s.status?.recoveryNote && <p class="recovery-note">{s.status.recoveryNote}</p>}
      <div class="recovery-actions">
        <button class="btn primary" onClick={() => nav("session", s.id)}>Review plan <Icon name="chevron" size={13} /></button>
        <ReadinessBadge readiness={s.status?.readiness} />
      </div>
    </section>
  );
}

function AgentCard(props: { s: SessionRecord; now: number; nav: Nav }) {
  const { s, now, nav } = props;
  return (
    <button class="agent-card" onClick={() => nav("session", s.id)}>
      <span class="agent-card-head">
        <span class="provider-glyph" data-provider={s.provider}>{providerGlyph(s.provider)}</span>
        <span class="agent-name"><b>{providerName(s.provider, s.displayName)}</b><small>{projectName(s.workspace)}</small></span>
        <span class="agent-live"><span class="pulse" />Live</span>
      </span>
      <span class="agent-card-foot">
        <span><span class="mono">{s.id.slice(0, 8)}</span>{s.status?.childPid ? ` · pid ${s.status.childPid}` : ""}</span>
        <span>{s.nextWakeAtMs ? nextSummary(s, now) : lastActivity(s)}</span>
      </span>
    </button>
  );
}

function formatUptime(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds)) return "—";
  const s = Math.max(0, Math.round(seconds));
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3_600);
  const m = Math.floor((s % 3_600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m`;
}

function RuntimeCard(props: { health: Health }) {
  const { health } = props;
  return (
    <details class="runtime-card">
      <summary>
        <span><Icon name="database" size={15} />Runtime identity</span>
        <span>{health.profile === "isolated" ? "Isolated profile" : "Default profile"} · {health.totalSessions ?? 0} persisted sessions</span>
      </summary>
      <dl class="facts">
        <dt>Daemon</dt><dd>pid {health.daemonPid} · v{health.version ?? "unknown"} · up {formatUptime(health.supervisor?.uptimeSeconds)}</dd>
        <dt>Crash guardian</dt><dd>{health.supervisor?.guardian.running
          ? `active · pid ${health.supervisor.guardian.pid}${health.supervisor.guardian.restarts ? ` · ${health.supervisor.guardian.restarts} restart(s)` : ""}`
          : health.supervisor?.guardian.installed ? "enabled but not running" : "not installed (opt-in)"}</dd>
        <dt>Last supervisor exit</dt><dd>{health.supervisor?.lastExit
          ? `${health.supervisor.lastExit.reason}${health.supervisor.lastExit.unexpected ? " (recovered)" : ""} · ${fmtDateTime(health.supervisor.lastExit.atMs)}`
          : "none recorded"}</dd>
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
  );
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
