import { useEffect, useMemo, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import { api, fmtDateTime, type Health, type ProviderInfo, type SessionRecord } from "../api";
import {
  EmptyState, PageHeader, errorText,
  projectName, providerName, readinessLabel, useUI,
} from "../shared";
import { SessionRow, nextRecovery } from "../components/SessionList";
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

/** One short next step for the foot of the lead-session card. */
function focusHint(s: SessionRecord): string {
  if (s.state === "PAUSED") return "Open the session to resume supervision.";
  if (s.state === "COMPLETED") return "Open the session to read the history.";
  if (s.state === "WAITING_FOR_USER") return "Open the session to see what the agent needs.";
  return "Open the session for details.";
}

/** The action behind "Next action", in the same words as the session page. */
function nextActionLabel(s: SessionRecord): string {
  if (s.status?.needsKind === "approval") return "Reply";
  if (s.status?.needsKind === "auth") return "Sign in";
  if (s.status?.needsKind === "identity") return "Fix ID";
  if (s.status?.needsKind === "budget") return "Extend";
  if (s.state === "PAUSED") return "Resume";
  if (s.state === "WAITING_FOR_USER") return "Open";
  return "—";
}

function focusHeadline(s: SessionRecord): string {
  if (s.state === "RUNNING" || s.state === "RESUMING" || s.state === "CHECKING_AVAILABILITY") return "Agent running";
  if (s.state === "PAUSED") return "Supervision stopped";
  if (s.state === "WAITING_FOR_USER") return "Needs you";
  if (s.state === "FAILED") return "Failed";
  if (s.state === "COMPLETED") return "Completed";
  return "Supervising";
}

/** Split a countdown into a big value and a quiet unit, e.g. "2d 19h" + "09m". */
function splitCountdown(ms: number): { value: string; unit?: string } {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  const pad = (n: number) => String(n).padStart(2, "0");
  if (sec < 60) return { value: `${sec}`, unit: "sec" };
  const min = Math.floor(sec / 60);
  if (min < 60) return { value: `${min}`, unit: "min" };
  const hrs = Math.floor(min / 60);
  if (hrs < 48) return { value: `${hrs}h ${pad(min % 60)}`, unit: "min" };
  return { value: `${Math.floor(hrs / 24)}d ${pad(hrs % 24)}`, unit: `${pad(min % 60)}m` };
}

export function Overview(props: { sessions: SessionRecord[]; sessionsReady: boolean; health?: Health; now: number; nav: Nav }) {
  const { sessions, health, now, nav } = props;
  const live = useMemo(() => sessions.filter(s => !isHistory(s)).sort((a, b) => b.updatedAtMs - a.updatedAtMs), [sessions]);
  const recovery = useMemo(() => nextRecovery(sessions), [sessions]);
  const running = useMemo(() => live.filter(s => s.status?.agentRunning), [live]);
  const attention = useMemo(() => live.filter(s => s.status?.needsUser || s.state === "WAITING_FOR_USER" || s.state === "PAUSED"), [live]);
  const waitingCount = useMemo(() => live.filter(s => s.state === "WAITING_FOR_RESET" || s.state === "RATE_LIMITED").length, [live]);
  const primary = recovery ?? running[0] ?? live[0];
  const ui = useUI();
  const [resumeCfg, setResumeCfg] = useState<ResumeSettings>({ allow: true, message: "Continue" });
  // undefined = not loaded yet; do not warn before the real value is known.
  const [autoOn, setAutoOn] = useState<boolean | undefined>(undefined);
  const [enabling, setEnabling] = useState(false);
  const focusCfg = primary
    ? { ...resumeCfg, message: (primary.continuationMessage ?? "").trim() || resumeCfg.message }
    : resumeCfg;

  useEffect(() => {
    void api.settings().then(r => {
      const cfg = r.config as { autoResume?: boolean; manualOnly?: boolean; resume?: { allowPtyInjection?: boolean; continuationMessage?: string } };
      const resume = cfg.resume ?? {};
      setResumeCfg({
        allow: resume.allowPtyInjection === true,
        message: (resume.continuationMessage ?? "").trim() || "Continue",
      });
      setAutoOn(cfg.manualOnly === true ? false : cfg.autoResume !== false);
    }).catch(() => { /* defaults stay */ });
  }, []);

  const turnOn = async () => {
    setEnabling(true);
    try {
      await api.patchSettings({ autoResume: true, manualOnly: false, resume: { allowPtyInjection: true } });
      setAutoOn(true);
      setResumeCfg(c => ({ ...c, allow: true }));
      ui.notify("ok", "Automatic resume is on. Limitless will continue the same conversation after a quota reset.");
    } catch (e) {
      ui.notify("err", errorText(e));
    } finally {
      setEnabling(false);
    }
  };

  return (
    <div class="page overview-page">
      <PageHeader
        title="Overview"
        actions={
          <>
            {sessions.length > 0 && <button class="btn ghost" onClick={() => nav("sessions")}>All sessions</button>}
            <button class="btn primary" onClick={() => nav("launcher")}>New session</button>
          </>
        }
      />

      {health && !health.db.ok && (
        <div class="banner banner-error" role="alert">
          <div><b>State database degraded.</b> Recovery plans remain persisted, but continuations are held until writes recover. {health.db.detail}</div>
        </div>
      )}

      {autoOn === false && (
        <div class="banner banner-warn" role="alert">
          <div>
            <b>Automatic resume is off.</b> At a quota limit Limitless waits for the reset, but it never continues by itself. Nothing resumes until you turn this on.
          </div>
          <button class="btn primary sm" disabled={enabling} onClick={() => void turnOn()}>
            {enabling ? "Turning on…" : "Turn on automatic resume"}
          </button>
        </div>
      )}

      <Onboarding health={health} sessions={sessions} ready={props.sessionsReady} nav={nav} />

      {live.length === 0 ? (
        <EmptyState title={sessions.length ? "No active sessions" : "Start your first session"}>
          {sessions.length
            ? "Your finished sessions are kept in Sessions. Start a new session to continue working with Limitless active."
            : <>Run <span class="mono">limitless codex</span> in a project folder, or open a new terminal here.</>}
          <button class="btn primary" onClick={() => nav("launcher")}>New session</button>
        </EmptyState>
      ) : (
        <>
          <div class="metrics">
            <div class="metric live"><span>Running</span><b>{running.length}</b></div>
            <div class="metric wait"><span>Waiting</span><b>{waitingCount}</b></div>
            <div class="metric needs"><span>Needs you</span><b>{attention.length}</b></div>
            <div class="metric"><span>History</span><b>{sessions.length - live.length}</b></div>
          </div>

          {attention.length > 0 && (
            <div class="notice" role="status">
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
              <button class="link-btn" onClick={() => nav("sessions")}>View all</button>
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
  const countdown = waiting && armed && s.nextWakeAtMs !== undefined ? splitCountdown(left) : undefined;
  const tone = waiting ? (armed ? "wait" : "paused") : s.state === "RUNNING" || s.state === "RESUMING" ? "live" : "idle";

  return (
    <section class="focus-card">
      <span class="dial" aria-hidden="true" />
      <div class="focus-head">
        <div>
          <span class="eyebrow">Lead session</span>
          <h2>{providerName(s.provider, s.displayName)} <span class="project-tail">{projectName(s.workspace)}</span></h2>
          <p class="focus-status">{
            waiting
              ? (armed ? (s.nextWakeAtMs !== undefined ? "Waiting for the quota reset" : "Waiting") : "Automatic resume needs a check")
              : focusHeadline(s)
          }</p>
          <p class="focus-sub">{waiting && !armed ? "Automatic resume needs a quick check. Open the session to fix it." : focusSubtitle(s, waiting, armed)}</p>
        </div>
        <div class={"readout tone-" + tone}>
          {countdown ? (
            <>
              <span class="readout-label">Continues in</span>
              <b class="readout-value">{countdown.value}{countdown.unit && <small>{countdown.unit}</small>}</b>
              <span class="readout-note">{wake !== undefined ? fmtDateTime(wake) : ""}</span>
            </>
          ) : (
            <>
              <span class="readout-label">{waiting ? "Supervision" : "Next action"}</span>
              <b class="readout-value word">{waiting ? "Paused" : s.state === "RUNNING" ? "Live" : nextActionLabel(s)}</b>
              <span class="readout-note">{s.status?.readiness ? readinessLabel(s.status.readiness) : ""}</span>
            </>
          )}
        </div>
      </div>

      {waiting && (
        <ol class="rail" aria-label="Recovery timeline">
          <li class="now">
            <span class="rail-tag">Now</span>
            <span class="rail-value">{fmtDateTime(now)}</span>
          </li>
          <li class={"reset" + (reset === undefined ? " unknown" : "")}>
            <span class="rail-tag">Quota resets</span>
            <span class="rail-value">{reset !== undefined ? fmtDateTime(reset) : "Not reported"}</span>
          </li>
          <li class={"continue" + (wake === undefined || !armed ? " unknown" : "")}>
            <span class="rail-tag">Continues</span>
            <span class="rail-value">{wake !== undefined && armed ? fmtDateTime(wake) : "Needs a check"}</span>
          </li>
        </ol>
      )}

      <div class="focus-foot">
        <span class="hint">
          {waiting
            ? <>Next message: <b class="mono">“{cfg.message}”</b>{!cfg.allow && " · sending into the open window is off in Settings"}</>
            : focusHint(s)}
        </span>
        <div class="focus-actions">
          <button class="btn sm" onClick={() => nav("session", s.id)}>Open session</button>
        </div>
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
  const [autoResume, setAutoResume] = useState(true);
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
        <h2>Set up Limitless</h2>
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
          <span><b>Continue automatically after a quota reset</b><small>On by default. Turn it off if you want to resume by hand.</small></span>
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
    <div class={"setup-step " + (props.ok ? "ok" : "")}>
      <span class="step-number">{props.n}</span>
      <span><b>{props.title}</b><small>{props.children}</small></span>
    </div>
  );
}
