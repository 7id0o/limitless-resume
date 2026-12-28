import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { api, fmtDateTime, fmtDuration, subscribe, type SessionRecord } from "../api";
import {
  PageHeader, StateBadge, copyText, errorText,
  modelFromArgs, projectName, providerName, useUI,
} from "../shared";
import { TERMINAL } from "../sessionView";
import { ImprovePrompt } from "../promptImprove";
import type { Nav } from "../app";

interface EventRow { id: number; atMs: number; kind: string; confidence: number; source: string; summary: string }
interface AuditRow { atMs: number; actor: string; action: string; detail?: string }

function plainNote(s: SessionRecord): string {
  if (s.status?.readiness === "waiting-original-tui") return "The agent window is still open. Close it, or let Limitless send the message there when the reset passes.";
  if (s.state === "WAITING_FOR_RESET" || s.state === "RATE_LIMITED") {
    if (s.status && !s.status.recoveryArmed) return "Automatic resume needs a check. Look at the reset time and local time limit below.";
    return s.resetAtMs ? "Limitless will continue the same conversation after the reset." : "No reset time was given. Limitless checks again later.";
  }
  if (s.state === "RUNNING" || s.state === "RESUMING" || s.state === "CHECKING_AVAILABILITY") return "Limitless is watching this session for a quota limit.";
  if (s.state === "PAUSED") return "Supervision stopped. Resume when you are ready.";
  if (s.state === "COMPLETED") return "The task finished.";
  if (s.state === "CANCELLED") return "This session was cancelled. The conversation stays in the agent's own history.";
  if (s.state === "FAILED") return s.stateReason ?? "The agent or recovery failed.";
  return s.stateReason ?? "";
}

export function SessionDetail(props: { id: string; now: number; nav: Nav; onChange: () => void }) {
  const [s, setS] = useState<SessionRecord | null>(null);
  const [events, setEvents] = useState<EventRow[]>([]);
  const [audit, setAudit] = useState<AuditRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [showLogs, setShowLogs] = useState(false);
  const [showReset, setShowReset] = useState(false);
  const [resetLocal, setResetLocal] = useState("");
  const [showBudget, setShowBudget] = useState(false);
  const [budgetHours, setBudgetHours] = useState("24");
  const [message, setMessage] = useState({ text: "Continue", allow: false });
  const [editingMessage, setEditingMessage] = useState(false);
  const [messageDraft, setMessageDraft] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const ui = useUI();

  const load = () => {
    void api.session(props.id).then(r => { setS(r.session); setError(null); }).catch(e => setError(errorText(e)));
    void api.sessionEvents(props.id).then(r => setEvents(r.events)).catch(() => {});
    void api.sessionAudit(props.id).then(r => setAudit(r.audit)).catch(() => {});
  };

  useEffect(() => {
    load();
    void api.settings().then(r => {
      const resume = (r.config as { resume?: { continuationMessage?: string; allowPtyInjection?: boolean } }).resume ?? {};
      setMessage({ text: (resume.continuationMessage ?? "").trim() || "Continue", allow: resume.allowPtyInjection === true });
    }).catch(() => {});
    return subscribe(name => { if (name === "sessions-changed") load(); }, () => {});
  }, [props.id]);

  if (error) return <div class="page"><PageHeader title="Session unavailable" /><div class="banner banner-error"><div>{error}</div></div><button class="btn" onClick={() => props.nav("overview")}>Back to overview</button></div>;
  if (!s) return <div class="page"><div class="detail-skeleton"><span /><span /><span /></div></div>;

  const terminal = TERMINAL.has(s.state);
  const status = s.status;
  const budgetBlocked = status?.budgetCoverage === "expires-before-wake";
  const canResume = !terminal && !status?.agentRunning && s.state !== "RESUMING" && status?.readiness !== "waiting-original-tui" && !budgetBlocked;
  const canStop = !terminal && s.state !== "PAUSED";
  const canArchive = !s.status?.agentRunning && !s.archivedAtMs && !["INITIALIZING", "RUNNING", "RESUMING", "CHECKING_AVAILABILITY", "RATE_LIMITED", "WAITING_FOR_RESET"].includes(s.state);
  const reconnect = `limitless resume ${s.id}`;
  const mode = s.taskPrompt || s.masterArgv?.includes("--headless") ? "Background task" : s.masterArgv ? "Terminal window" : "Not recorded";
  const waiting = s.state === "WAITING_FOR_RESET" || s.state === "RATE_LIMITED";
  const customMessage = (s.continuationMessage ?? "").trim();
  const effectiveMessage = customMessage || message.text;

  const act = async (action: "pause" | "resume" | "cancel" | "archive") => {
    if (action === "cancel" || action === "pause") {
      const ok = await ui.confirm(action === "cancel" ? {
        title: "Cancel this session?",
        body: <><p>This stops the supervised agent and marks the session <b>CANCELLED</b>. The conversation stays in the agent's own history, but Limitless stops recovering it.</p><p class="hint">Choose <b>Stop supervision</b> instead to keep it resumable.</p></>,
        confirmLabel: "Cancel session", danger: true,
      } : {
        title: "Stop supervision?",
        body: <><p>The agent process will be stopped and the timer cancelled. The session stays resumable later.</p></>,
        confirmLabel: "Stop supervision",
      });
      if (!ok) return;
    }
    setBusy(action);
    try {
      const r = action === "archive" ? await api.archive(s.id) : await api.act(s.id, action);
      ui.notify("ok", r.detail);
      if (action === "archive") { props.nav("overview"); return; }
      load();
      props.onChange();
    } catch (e) {
      ui.notify("err", errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const saveReset = async () => {
    const atMs = new Date(resetLocal).getTime();
    if (!Number.isFinite(atMs)) { ui.notify("err", "Choose a date and time."); return; }
    try {
      const r = await api.setResetTime(s.id, atMs);
      ui.notify("ok", r.detail);
      setShowReset(false);
      load();
    } catch (e) { ui.notify("err", errorText(e)); }
  };

  const requiredCoverage = status?.requiredBudgetDeadlineMs
    ?? (s.nextWakeAtMs !== undefined ? s.nextWakeAtMs + 6 * 3_600_000 : undefined);
  const shortfallMs = s.budgetExpiresAtMs !== undefined && requiredCoverage !== undefined
    ? Math.max(0, requiredCoverage - s.budgetExpiresAtMs)
    : status?.budgetShortfallMs ?? 0;
  const suggestedHours = shortfallMs > 0 ? Math.max(1, Math.ceil(shortfallMs / 3_600_000)) : 24;
  const proposedDeadline = s.budgetExpiresAtMs !== undefined && Number.isFinite(Number(budgetHours)) && Number(budgetHours) > 0
    ? s.budgetExpiresAtMs + Math.round(Number(budgetHours) * 3_600_000)
    : undefined;
  const stillBeforeWake = proposedDeadline !== undefined && s.nextWakeAtMs !== undefined && proposedDeadline <= s.nextWakeAtMs;
  const stillShortOfRecovery = proposedDeadline !== undefined && requiredCoverage !== undefined && proposedDeadline < requiredCoverage;

  const openBudget = () => {
    setShowBudget(v => {
      if (!v) setBudgetHours(String(suggestedHours));
      return !v;
    });
  };

  const saveBudget = async () => {
    if (!s.budgetExpiresAtMs) return;
    const hours = Number(budgetHours);
    const extendMs = Math.round(hours * 3_600_000);
    if (!Number.isFinite(hours) || extendMs < 60_000 || extendMs > 30 * 24 * 3_600_000) {
      ui.notify("err", "Choose an extension between 1 minute and 720 hours.");
      return;
    }
    const proposed = s.budgetExpiresAtMs + extendMs;
    const ok = await ui.confirm({
      title: "Extend the local time limit?",
      body: <><p>Current local limit: <b>{fmtDateTime(s.budgetExpiresAtMs)}</b></p><p>New local limit: <b>{fmtDateTime(proposed)}</b></p>{stillBeforeWake && <p class="text-warn"><b>The new limit is still before the reset. Recovery will pause instead of running.</b></p>}{!stillBeforeWake && stillShortOfRecovery && <p class="text-warn"><b>This covers the reset but not the full recovery window ({fmtDateTime(requiredCoverage)} recommended).</b></p>}<p>The provider reset time, follow-up time, and retries stay the same. This does not start work{s.state === "PAUSED" ? "; the session stays paused until you resume it" : ""}.</p></>,
      confirmLabel: "Extend limit",
    });
    if (!ok) return;
    setBusy("budget");
    try {
      const r = await api.extendBudget(s.id, extendMs);
      ui.notify("ok", r.detail);
      setShowBudget(false);
      load();
      props.onChange();
    } catch (e) { ui.notify("err", errorText(e)); }
    finally { setBusy(null); }
  };

  const copy = async (text: string, label: string) => {
    try { await copyText(text); ui.notify("ok", `${label} copied.`); }
    catch (e) { ui.notify("err", errorText(e)); }
  };

  const openFolder = async () => {
    try { const r = await api.openFolder(s.id); ui.notify("ok", r.detail); }
    catch (e) { ui.notify("err", errorText(e)); }
  };

  const saveMessage = async () => {
    setBusy("message");
    try {
      const r = await api.setSessionMessage(s.id, messageDraft);
      ui.notify("ok", r.detail);
      setEditingMessage(false);
      load();
      props.onChange();
    } catch (e) { ui.notify("err", errorText(e)); }
    finally { setBusy(null); }
  };

  return (
    <div class="page detail-page">
      <button class="back-link" onClick={() => props.nav("sessions")}>All sessions</button>
      <PageHeader
        title={projectName(s.workspace)}
        subtitle={<span class="detail-sub"><span>{providerName(s.provider, s.displayName)}</span><span class="mono">{s.id.slice(0, 8)}</span><StateBadge state={s.state} /><span class="mono path">{s.workspace}</span></span>}
        actions={<>
          <button class="btn" onClick={() => void openFolder()}>Open folder</button>
          <button class="btn" onClick={() => void copy(reconnect, "Command")}>Copy command</button>
        </>}
      />

      <section class="detail-hero">
        <div class="detail-hero-main">
          <div>
            <div class="detail-next">{nextAction(s, props.now)}</div>
            <p>{plainNote(s)}</p>
          </div>
        </div>
        <div class="detail-hero-actions">
          {canResume && <button class="btn primary" disabled={!!busy} onClick={() => void act("resume")}>Resume now</button>}
          {canStop && <button class="btn" disabled={!!busy} onClick={() => void act("pause")}>Stop</button>}
          {!terminal && <button class="btn danger" disabled={!!busy} onClick={() => void act("cancel")}>Cancel</button>}
          {canArchive && <button class="btn ghost" disabled={!!busy} onClick={() => void act("archive")}>Archive</button>}
        </div>
      </section>

      {!terminal && (
        <section class="card detail-plan">
          <div class="card-head"><div><h2>Next step</h2></div></div>
          <div class="plan-grid">
            <div><span>Resets</span><b>{s.resetAtMs ? fmtDateTime(s.resetAtMs) : waiting ? "Not known yet" : "—"}</b></div>
            <div><span>Continues</span><b>{waiting && s.nextWakeAtMs ? `${fmtDateTime(s.nextWakeAtMs)} · in ${fmtDuration(s.nextWakeAtMs - props.now)}` : "—"}</b></div>
            <div class="plan-message">
              <span>Message</span>
              <b>“{effectiveMessage}”</b>
              <small>{customMessage ? "Custom for this window" : "Default from Settings"}{message.allow ? " · typed in the agent window" : ""}</small>
              {!editingMessage && <button class="link-btn" onClick={() => { setMessageDraft(customMessage); setEditingMessage(true); }}>Change for this window</button>}
            </div>
          </div>
          {editingMessage && (
            <div class="message-editor">
              <label class="field"><span>Message for this window</span>
                <textarea rows={2} maxLength={2000} value={messageDraft} placeholder={message.text}
                  onInput={e => setMessageDraft((e.target as HTMLTextAreaElement).value)} />
                <small class="hint">Limitless types this into this window after the reset. Leave empty to use the Settings default (“{message.text}”).</small>
              </label>
              <ImprovePrompt draft={messageDraft} workspace={s.workspace} mode="continuation" sessionId={s.id}
                label="Improve message" onUse={text => setMessageDraft(text)} />
              <div class="message-actions">
                <button class="btn sm primary" disabled={busy === "message"} onClick={() => void saveMessage()}>{busy === "message" ? "Saving…" : "Save message"}</button>
                <button class="btn sm" onClick={() => setEditingMessage(false)}>Cancel</button>
              </div>
            </div>
          )}
          {waiting && !showReset && (
            <button class="btn sm" onClick={() => setShowReset(true)}>Set reset time</button>
          )}
          {showReset && (
            <div class="inline-form">
              <label class="field"><span>Reset time in {Intl.DateTimeFormat().resolvedOptions().timeZone}</span>
                <input type="datetime-local" value={resetLocal} onInput={e => setResetLocal((e.target as HTMLInputElement).value)} />
              </label>
              <button class="btn primary" onClick={() => void saveReset()}>Save time</button>
              <button class="btn" onClick={() => setShowReset(false)}>Cancel</button>
            </div>
          )}
          {budgetBlocked && (
            <div class="notice">
              <div class="notice-copy"><b>The local time limit ends before the reset</b><span>Extend it if you want recovery to run on its own.</span></div>
              <button class="btn sm" onClick={openBudget}>Extend time</button>
            </div>
          )}
          {showBudget && s.budgetExpiresAtMs && (
            <div class="budget-form">
              <label class="field"><span>Extra time (hours)</span>
                <input type="number" min="0.0167" max="720" step="1" value={budgetHours} onInput={e => setBudgetHours((e.target as HTMLInputElement).value)} />
              </label>
              <div class="budget-preview">
                <span>Current limit: <b>{fmtDateTime(s.budgetExpiresAtMs)}</b></span>
                <span>New limit: <b>{fmtDateTime(proposedDeadline)}</b></span>
                <span>Still before reset: <b>{stillBeforeWake ? "Yes" : "No"}</b></span>
              </div>
              <div class="budget-actions">
                {shortfallMs > 0 && <button class="btn sm" onClick={() => setBudgetHours(String(suggestedHours))}>Use suggested ({suggestedHours}h)</button>}
                <button class="btn sm" onClick={() => setShowBudget(false)}>Close</button>
                <button class="btn sm primary" disabled={!!busy} onClick={() => void saveBudget()}>Extend</button>
              </div>
            </div>
          )}
        </section>
      )}

      <details class="card advanced-card">
        <summary><div><b>Session details</b><span>{providerName(s.provider, s.displayName)} · {mode}</span></div></summary>
        <div class="advanced-body">
          <dl class="facts">
            <dt>Conversation ID</dt><dd>{s.sessionRef ? <button class="copy-value" onClick={() => void copy(s.sessionRef!, "Conversation ID")}>{s.sessionRef}</button> : "Not found — automatic resume cannot start without it"}</dd>
            <dt>Provider</dt><dd>{providerName(s.provider, s.displayName)}{s.providerVersion ? ` · v${s.providerVersion}` : ""}</dd>
            <dt>Session ID</dt><dd><button class="copy-value" onClick={() => void copy(s.id, "Session ID")}>{s.id}</button></dd>
            <dt>Mode</dt><dd>{mode}</dd>
            <dt>Model</dt><dd>{modelFromArgs(s.adapterArgs) ?? "Agent default"}</dd>
            <dt>Agent process</dt><dd>{s.status?.agentRunning ? `Running${s.status.childPid ? ` · pid ${s.status.childPid}` : ""}` : "Not running"}</dd>
            <dt>Agent arguments</dt><dd>{s.adapterArgs?.length ? s.adapterArgs.join(" ") : "Default"}</dd>
            <dt>Resumes</dt><dd>{s.resumeCount} · {s.retryCount} retries · window {s.usageWindow ?? 0}</dd>
            <dt>Local time limit</dt><dd>{s.budgetExpiresAtMs ? fmtDateTime(s.budgetExpiresAtMs) : "None"}</dd>
            <dt>Created</dt><dd>{fmtDateTime(s.createdAtMs)}</dd>
            <dt>Last activity</dt><dd>{fmtDateTime(s.updatedAtMs)}</dd>
            {s.lastError && <><dt>Last error</dt><dd class="text-danger">{s.lastError}</dd></>}
            {s.archivedAtMs && <><dt>Archived</dt><dd>{fmtDateTime(s.archivedAtMs)}</dd></>}
          </dl>
          {!terminal && s.budgetExpiresAtMs && !showBudget && (
            <button class="btn sm" disabled={!!busy} onClick={openBudget}>Extend local time limit</button>
          )}
        </div>
      </details>

      <details class="card advanced-card">
        <summary><div><b>Activity</b><span>{events.length} event{events.length === 1 ? "" : "s"}</span></div></summary>
        <div class="advanced-body">
          {events.length === 0 ? <p class="hint">No events yet for this session.</p> : (
            <ol class="timeline">
              {events.slice().reverse().slice(0, 40).map(e => (
                <li key={e.id}>
                  <div class="timeline-body">
                    <div><b>{humanKind(e.kind)}</b><span class="event-confidence">{Math.round(e.confidence * 100)}%</span></div>
                    <p>{e.summary}</p>
                    <small>{fmtDateTime(e.atMs)} · {e.source}</small>
                  </div>
                </li>
              ))}
            </ol>
          )}
        </div>
      </details>

      <details class="card advanced-card">
        <summary><div><b>Agent log</b><span>{s.logPath ? "Available" : "Not saved"}</span></div></summary>
        <div class="advanced-body">
          {s.logPath ? (
            <>
              <button class="btn sm" onClick={() => setShowLogs(v => !v)}>{showLogs ? "Hide log" : "Show log"}</button>
              {showLogs && <LogViewer id={s.id} />}
            </>
          ) : <p class="hint">Terminal sessions share the terminal stream. A saved log exists only for background or detached runs.</p>}
        </div>
      </details>

      <details class="card advanced-card">
        <summary><div><b>History</b><span>{audit.length} record{audit.length === 1 ? "" : "s"}</span></div></summary>
        <div class="advanced-body">
          {audit.length === 0 ? <p class="hint">No history for this session.</p> : (
            <ul class="audit-list">
              {audit.slice().reverse().map((a, i) => (
                <li key={i}><span>{fmtDateTime(a.atMs)}</span><b>{a.action}</b><p>{a.detail ?? a.actor}</p></li>
              ))}
            </ul>
          )}
        </div>
      </details>
    </div>
  );
}

function nextAction(s: SessionRecord, now: number): string {
  if (s.status?.readiness === "waiting-original-tui") return "Waiting for the open window";
  if (s.state === "WAITING_FOR_RESET" && s.nextWakeAtMs) {
    if (!s.status?.recoveryArmed) return "Automatic resume needs a check";
    const left = s.nextWakeAtMs - now;
    return left > 0 ? `Continues in ${fmtDuration(left)}` : "Ready to continue";
  }
  if (s.state === "RUNNING" || s.state === "RESUMING" || s.state === "CHECKING_AVAILABILITY") return "Agent is running";
  if (s.state === "PAUSED") return "Supervision stopped";
  if (s.state === "WAITING_FOR_USER") return "Needs your input";
  if (s.state === "COMPLETED") return "Task completed";
  if (s.state === "CANCELLED") return "Session cancelled";
  if (s.state === "FAILED") return "Something failed";
  return s.stateReason ?? "No next action";
}

function humanKind(kind: string): string {
  const text = kind.toLowerCase().replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function LogViewer(props: { id: string }) {
  const [lines, setLines] = useState<string[]>([]);
  const [path, setPath] = useState<string | null>(null);
  const [following, setFollowing] = useState(true);
  const offset = useRef(0);
  const box = useRef<HTMLDivElement>(null);
  const follow = useRef(true);

  useEffect(() => {
    let cancelled = false;
    // The FIRST request opens at the end of the log (newest 1000 lines).
    // Paging from line one meant a long-running session opened on old output
    // and crawled forward 300 lines every two seconds.
    let first = true;
    const pull = async () => {
      try {
        const r = first ? await api.logs(props.id, 0, 1000, true) : await api.logs(props.id, offset.current);
        first = false;
        if (cancelled) return;
        setPath(r.path);
        if (r.lines.length) {
          offset.current = r.nextOffset;
          setLines(prev => [...prev.slice(-2000), ...r.lines]);
        }
        if (r.total < offset.current) { offset.current = 0; setLines([]); }
      } catch { /* transient */ }
      if (!cancelled) window.setTimeout(() => void pull(), 2000);
    };
    void pull();
    return () => { cancelled = true; };
  }, [props.id]);

  // Pin the view to the newest line AFTER the lines are in the DOM. Scrolling
  // inside pull() used the old height, so the browser then fired a scroll event
  // with a big gap, turned follow off, and left the viewer in the middle of the
  // log whenever output arrived in more than one chunk.
  useLayoutEffect(() => {
    const el = box.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [lines]);

  const onScroll = () => {
    const el = box.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    follow.current = atBottom;
    if (following !== atBottom) setFollowing(atBottom);
  };

  const jumpToLatest = () => {
    follow.current = true;
    setFollowing(true);
    const el = box.current;
    if (el) el.scrollTop = el.scrollHeight;
  };

  return (
    <>
      <div class="log-head">
        <p class="hint mono">{path ?? "The log becomes available when the agent writes to it."}</p>
        {!following && lines.length > 0 && <button class="btn sm" onClick={jumpToLatest}>Jump to latest ↓</button>}
      </div>
      <div class="logviewer" ref={box} onScroll={onScroll} aria-label="Agent log output">
        {lines.length === 0 ? "(no output captured yet)" : lines.map((line, i) => <span key={i}><span class="ln">{i + 1}</span>{line}{"\n"}</span>)}
      </div>
    </>
  );
}
