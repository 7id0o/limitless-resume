import { useEffect, useMemo, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import { api, fmtDateTime, type Health, type ProviderInfo, type SessionRecord } from "../api";
import {
  EmptyState, Icon, PageHeader, StateBadge, errorText,
  projectName, providerGlyph, providerName, useUI,
} from "../shared";
import { SessionRow, nextRecovery, shortCountdown } from "../components/SessionList";
import { isHistory } from "../sessionView";
import type { Nav } from "../app";

interface ResumeSettings { allow: boolean; message: string }

function plainReason(s: SessionRecord): string {
  switch (s.status?.needsKind) {
    case "budget": return "The local time limit is shorter than the wait";
    case "approval": return "Waiting for your approval in the agent window";
    case "auth": return "The agent needs you to sign in again";
    case "workspace": return "The project changed while waiting";
    case "identity": return "The conversation ID was not found";
    case "quota-time": return "The reset time is not known yet";
    case "live-child": return "The agent window is still open";
    default: return s.state === "PAUSED" ? "Supervision is stopped" : "Open the session for details";
  }
}

function focusSubtitle(s: SessionRecord, waiting: boolean, armed: boolean): string {
  if (waiting) {
    if (s.status?.recoveryNote && !armed) return "Automatic resume needs a quick check. Open the session to fix it.";
    return s.status?.estimatedNextCheck
      ? "Limitless will check the quota again around this time."
      : "Limitless will continue the same conversation for you.";
  }
  if (s.state === "RUNNING" || s.state === "RESUMING" || s.state === "CHECKING_AVAILABILITY") {
    return "The agent is working. Limitless is watching for a quota limit.";
  }
  if (s.state === "PAUSED") return "Supervision is stopped. You can resume it from the session.";
  return s.stateReason ?? "Open the session for details.";
}

function focusHeadline(s: SessionRecord): string {
  if (s.state === "RUNNING" || s.state === "RESUMING" || s.state === "CHECKING_AVAILABILITY") return "Running";
  if (s.state === "PAUSED") return "Paused";
  if (s.state === "WAITING_FOR_USER") return "Needs you";
  return "Watching";
}

export function Overview(props: { sessions: SessionRecord[]; sessionsReady: boolean; health?: Health; now: number; nav: Nav }) {
  const { sessions, health, now, nav } = props;
  const live = useMemo(() => sessions.filter(s => !isHistory(s)).sort((a, b) => b.updatedAtMs - a.updatedAtMs), [sessions]);
  const recovery = useMemo(() => nextRecovery(sessions), [sessions]);
  const running = useMemo(() => live.filter(s => s.status?.agentRunning), [live]);
  const attention = useMemo(() => live.filter(s => s.status?.needsUser || s.state === "WAITING_FOR_USER" || s.state === "PAUSED"), [live]);
  const primary = recovery ?? running[0] ?? live[0];
  const ui = useUI();
  const [resumeCfg, setResumeCfg] = useState<ResumeSettings>({ allow: false, message: "Continue" });
  const focusCfg = primary
    ? { ...resumeCfg, message: (primary.continuationMessage ?? "").trim() || resumeCfg.message }
    : resumeCfg;

  useEffect(() => {
    void api.settings().then(r => {
      const resume = (r.config as { resume?: { allowPtyInjection?: boolean; continuationMessage?: string } }).resume ?? {};
      setResumeCfg({
        allow: resume.allowPtyInjection === true,
        message: (resume.continuationMessage ?? "").trim() || "Continue",
      });
    }).catch(() => { /* defaults stay */ });
  }, []);

  return (
    <div class="page overview-page">
      <PageHeader
        title="Overview"
        subtitle="Limitless keeps your coding agent going after a quota reset."
        actions={
          <>
            {sessions.length > 0 && <button class="btn ghost" onClick={() => nav("sessions")}>All sessions</button>}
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

      {live.length === 0 ? (
        <EmptyState icon="terminal" title={sessions.length ? "No active sessions" : "Start your first session"}>
          {sessions.length
            ? "Your finished sessions are kept in Sessions. Start a new session to continue working with Limitless active."
            : <>Run <span class="mono">limitless codex</span> in a project folder, or open a new terminal here.</>}
          <button class="btn primary" onClick={() => nav("launcher")}><Icon name="plus" size={15} />New session</button>
        </EmptyState>
      ) : (
        <>
          {attention.length > 0 && (
            <div class="notice" role="status">
              <span class="notice-mark"><Icon name="alert" size={15} /></span>
              <div class="notice-copy">
                <b>{attention.length === 1 ? "1 session needs you" : `${attention.length} sessions need you`}</b>
                <span>{providerName(attention[0]!.provider, attention[0]!.displayName)} · {projectName(attention[0]!.workspace)} — {plainReason(attention[0]!)}</span>
              </div>
              <button class="btn sm" onClick={() => nav("session", attention[0]!.id)}>Open</button>
            </div>
          )}

          {primary && <FocusCard s={primary} now={now} nav={nav} cfg={focusCfg} />}

          <section class="section-block">
            <div class="section-head">
              <div><h2>Sessions</h2></div>
              <button class="link-btn" onClick={() => nav("sessions")}>View all <Icon name="chevron" size={12} /></button>
            </div>
            <div class="session-list">
              {live.slice(0, 6).map(s => (
                <SessionRow key={s.id} s={s} now={now} nav={nav} ui={ui} selectable={false} selected={false} toggle={() => {}} />
              ))}
            </div>
          </section>
        </>
      )}
    </div>
  );
}

function FocusCard(props: { s: SessionRecord; now: number; nav: Nav; cfg: ResumeSettings }) {
  const { s, now, nav, cfg } = props;
  const waiting = s.state === "WAITING_FOR_RESET" || s.state === "RATE_LIMITED";
  const armed = s.status?.recoveryArmed !== false;
  const wake = waiting ? s.nextWakeAtMs : undefined;
  const left = s.nextWakeAtMs !== undefined ? Math.max(0, s.nextWakeAtMs - now) : 0;
  const reset = s.status?.providerResetAtMs ?? s.resetAtMs;
  const headline = waiting
    ? (s.status?.recoveryArmed === false ? "Paused" : s.nextWakeAtMs !== undefined ? shortCountdown(left) : "Waiting")
    : focusHeadline(s);
  return (
    <section class="focus-card">
      <div class="focus-main">
        <div class="focus-provider">
          <span class="provider-glyph large">{providerGlyph(s.provider)}</span>
          <span><b>{providerName(s.provider, s.displayName)}</b><small>{projectName(s.workspace)}</small></span>
        </div>
        <div class="focus-count">{headline}</div>
        <p class="focus-sub">{waiting && s.status?.recoveryArmed === false ? "Automatic resume needs a quick check." : focusSubtitle(s, waiting, armed)}</p>
        <div class="focus-meta">
          {reset !== undefined && <div><span>Resets</span><b>{fmtDateTime(reset)}</b></div>}
          {waiting && s.status?.recoveryArmed !== false && wake !== undefined && <div><span>Continues</span><b>{fmtDateTime(wake)}</b></div>}
          {waiting && <div class="focus-message"><span>Next message</span><b class="message-chip">“{cfg.message}”</b></div>}
        </div>
      </div>
      <div class="focus-side">
        <StateBadge state={s.state} />
        <button class="btn" onClick={() => nav("session", s.id)}>Open session <Icon name="chevron" size={14} /></button>
        {waiting && !cfg.allow && <small class="focus-note">Send into the open window is off in Settings.</small>}
      </div>
    </section>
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
        <h2>Work normally. Keep the conversation.</h2>
        <p>Limitless runs beside your coding agent. When the agent hits a quota limit, Limitless waits for the reset and continues the <b>same</b> conversation for you.</p>
        <div class="welcome-steps">
          <Step n="1" title="Agent installed" ok={installed.length > 0}>{installed.length ? `${installed.length} CLI${installed.length === 1 ? "" : "s"} found` : "No supported CLI found on PATH"}</Step>
          <Step n="2" title="Daemon ready" ok={!!props.health?.ok}>{props.health ? `v${props.health.version ?? "?"}` : "Waiting for the daemon"}</Step>
          <Step n="3" title="State healthy" ok={props.health?.db.ok === true}>{props.health?.db.ok ? "Ready" : "Needs attention"}</Step>
        </div>
      </div>
      <div class="welcome-setup">
        <label class="field"><span>Default agent</span>
          <select value={provider} onInput={e => setProvider((e.target as HTMLSelectElement).value)}>
            {providers.filter(p => p.installed && p.enabled !== false).map(p => <option key={p.provider} value={p.provider}>{p.displayName}{p.version ? ` — ${p.version}` : ""}</option>)}
            {!installed.length && <option value="codex">Codex (not found)</option>}
          </select>
        </label>
        <label class="field"><span>Default project <em>optional</em></span>
          <input type="text" value={workspace} placeholder="C:\Projects\my-app" onInput={e => setWorkspace((e.target as HTMLInputElement).value)} />
        </label>
        <label class="check-row">
          <input type="checkbox" checked={autoResume} onChange={e => setAutoResume((e.target as HTMLInputElement).checked)} />
          <span><b>Continue automatically after a quota reset</b><small>Off by default. Turn it on when you want Limitless to act for you.</small></span>
        </label>
        <div class="welcome-actions">
          <button class="btn primary" disabled={busy} onClick={() => void save(true)}>Set up and start</button>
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
