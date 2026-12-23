import { useEffect, useRef, useState } from "preact/hooks";
import { api, fmtDateTime, fmtDuration, subscribe, type SessionRecord } from "../api";
import {
  EmptyState, Icon, PageHeader, ReadinessBadge, StateBadge, copyText, errorText,
  modelFromArgs, projectName, providerGlyph, providerName, useUI, type IconName,
} from "../shared";
import { TERMINAL } from "../sessionView";
import type { Nav } from "../app";

interface EventRow { id: number; atMs: number; kind: string; confidence: number; source: string; summary: string }
interface AuditRow { atMs: number; actor: string; action: string; detail?: string }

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
  const [busy, setBusy] = useState<string | null>(null);
  const ui = useUI();

  const load = () => {
    void api.session(props.id).then(r => { setS(r.session); setError(null); }).catch(e => setError(errorText(e)));
    void api.sessionEvents(props.id).then(r => setEvents(r.events)).catch(() => {});
    void api.sessionAudit(props.id).then(r => setAudit(r.audit)).catch(() => {});
  };

  useEffect(() => {
    load();
    return subscribe(name => { if (name === "sessions-changed") load(); }, () => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.id]);

  if (error) return <div class="page"><PageHeader title="Session unavailable" /><div class="banner banner-error"><Icon name="alert" size={17} /><div>{error}</div></div><button class="btn" onClick={() => props.nav("overview")}>Back to overview</button></div>;
  if (!s) return <div class="page"><div class="detail-skeleton"><span /><span /><span /></div></div>;

  const terminal = TERMINAL.has(s.state);
  const status = s.status;
  const budgetBlocked = status?.budgetCoverage === "expires-before-wake";
  const canResume = !terminal && !status?.agentRunning && s.state !== "RESUMING" && status?.readiness !== "waiting-original-tui" && !budgetBlocked;
  const canStop = !terminal && s.state !== "PAUSED";
  const canArchive = !s.status?.agentRunning && !s.archivedAtMs && !["INITIALIZING", "RUNNING", "RESUMING", "CHECKING_AVAILABILITY", "RATE_LIMITED", "WAITING_FOR_RESET"].includes(s.state);
  const reconnect = `limitless resume ${s.id}`;
  const mode = s.taskPrompt || s.masterArgv?.includes("--headless") ? "Headless task" : s.masterArgv ? "Native interactive" : "Not recorded";

  const act = async (action: "pause" | "resume" | "cancel" | "archive") => {
    if (action === "cancel" || action === "pause") {
      const ok = await ui.confirm(action === "cancel" ? {
        title: "Cancel this session?",
        body: <><p>This explicitly terminates the supervised process tree and writes <b>CANCELLED</b>. The provider conversation remains in provider history, but LIMITLESS RESUME will stop recovering it.</p><p class="hint">Choose <b>Stop supervision</b> instead to keep the session resumable.</p></>,
        confirmLabel: "Cancel session", danger: true,
      } : {
        title: "Stop supervision?",
        body: <><p>The agent process will be stopped and the wake timer cancelled. The session is parked as <b>PAUSED</b>; you can resume the same conversation later.</p></>,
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
    if (!Number.isFinite(atMs)) { ui.notify("err", "Choose a future date and time."); return; }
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
      title: "Extend this session's LOCAL supervision budget?",
      body: <><p>Provider quota reset: <b>{fmtDateTime(status?.providerResetAtMs ?? s.resetAtMs)}</b> (provider schedule, unchanged)</p><p>Provider-safe wake: <b>{fmtDateTime(status?.providerSafeWakeAtMs ?? s.nextWakeAtMs)}</b></p><p>Current local budget: <b>{fmtDateTime(s.budgetExpiresAtMs)}</b></p><p>Proposed local budget: <b>{fmtDateTime(proposed)}</b></p>{stillBeforeWake && <p class="text-warn"><b>The proposed LOCAL deadline is still before the provider-safe wake; that wake will pause rather than resume. This is not a provider reset.</b></p>}{!stillBeforeWake && stillShortOfRecovery && <p class="text-warn"><b>This covers the wake but not the full recovery window ({fmtDateTime(requiredCoverage)} recommended). The continuation may have little time after waking.</b></p>}<p>The provider conversation, provider reset time, wake time and retry counters are unchanged. This does not start or resume work{s.state === "PAUSED" ? "; the session stays paused until you resume it" : ""}.</p></>,
      confirmLabel: "Extend local budget",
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

  return (
    <div class="page detail-page">
      <button class="back-link" onClick={() => props.nav("overview")}><Icon name="arrow-left" size={14} />All sessions</button>
      <PageHeader
        eyebrow={`${providerName(s.provider, s.displayName)} · ${s.id.slice(0, 8)}`}
        title={projectName(s.workspace)}
        subtitle={<span class="detail-sub"><StateBadge state={s.state} />{status?.readiness && <ReadinessBadge readiness={status.readiness} />}<span class="mono path">{s.workspace}</span></span>}
        actions={<>
          <button class="btn" onClick={() => void openFolder()}><Icon name="folder" size={14} />Open folder</button>
          <button class="btn" onClick={() => void copy(reconnect, "Reconnect command")}><Icon name="copy" size={14} />Copy reconnect</button>
        </>}
      />

      <section class="detail-hero">
        <div class="detail-hero-main">
          <span class="provider-glyph large" data-provider={s.provider}>{providerGlyph(s.provider)}</span>
          <div>
            <div class="detail-next">{nextAction(s, props.now)}</div>
            <p>{status?.recoveryNote ?? s.stateReason ?? "No supervision note is available."}</p>
          </div>
        </div>
        <div class="detail-hero-actions">
          {canResume && <button class="btn primary" disabled={!!busy} onClick={() => void act("resume")}><Icon name="play" size={14} />Resume now</button>}
          {canStop && <button class="btn" disabled={!!busy} onClick={() => void act("pause")}><Icon name="pause" size={14} />Stop supervision</button>}
          {terminal
            ? <span class="terminal-note"><Icon name={s.state === "COMPLETED" ? "check" : "stop"} size={14} />{s.state === "COMPLETED" ? "Task completed" : s.state === "CANCELLED" ? "Explicitly cancelled" : "Failed"}</span>
            : <button class="btn danger" disabled={!!busy} onClick={() => void act("cancel")}><Icon name="x" size={14} />Cancel</button>}
        </div>
      </section>

      {(s.state === "WAITING_FOR_RESET" || status?.needsKind === "quota-time") && !terminal && (
        <div class="banner banner-warn">
          <Icon name="clock" size={17} />
          <div><b>Quota reset evidence.</b> {s.resetAtMs
            ? `${fmtDateTime(s.resetAtMs)} (${s.resetBasis === "user-provided" ? "provided by you — not provider-confirmed" : s.resetBasis ?? "provider-reported"}).`
            : "No provider timestamp was supplied. Any automatic check is an estimate, never a fabricated reset."}</div>
          <button class="btn sm" onClick={() => setShowReset(v => !v)}>Set verified time</button>
        </div>
      )}
      {status?.budgetCoverage === "expires-before-wake" && !terminal && (
        <div class="banner banner-warn">
          <Icon name="alert" size={17} />
          <div><b>Local supervision budget does not reach the provider-safe wake.</b> Provider quota reset {fmtDateTime(status.providerResetAtMs ?? s.resetAtMs)} · provider-safe wake {fmtDateTime(status.providerSafeWakeAtMs ?? s.nextWakeAtMs)} · local budget {fmtDateTime(s.budgetExpiresAtMs)}. These are separate deadlines; no automatic extension was made.</div>
          <button class="btn sm" onClick={openBudget}>Cover reset + recovery</button>
        </div>
      )}
      {showReset && (
        <div class="card inline-form">
          <label class="field"><span>Verified reset time in {Intl.DateTimeFormat().resolvedOptions().timeZone}</span>
            <input type="datetime-local" value={resetLocal} onInput={e => setResetLocal((e.target as HTMLInputElement).value)} />
          </label>
          <button class="btn primary" onClick={() => void saveReset()}>Record time</button>
          <button class="btn" onClick={() => setShowReset(false)}>Cancel</button>
        </div>
      )}

      <section class="detail-stats">
        <Stat label="Resume attempts" value={String(s.resumeCount)} />
        <Stat label="Retries this window" value={String(s.retryCount)} />
        <Stat label="Usage windows" value={String(s.usageWindow ?? 0)} />
        <Stat label="Provider version" value={s.providerVersion ? `v${s.providerVersion}` : "Unknown"} />
        <Stat label="Model" value={modelFromArgs(s.adapterArgs) ?? "Provider default"} />
      </section>

      <div class="detail-grid">
        <div class="detail-column">
          <section class="card">
            <div class="card-head"><div><h2>Recovery plan</h2><p>What will happen, and what is deliberately blocked.</p></div><Icon name="clock" size={17} /></div>
            <dl class="facts">
              <dt>Automatic recovery</dt><dd class={status?.recoveryArmed ? "text-ok" : ""}>{status?.recoveryNote ?? "Status unavailable"}</dd>
              <dt>Next eligible continuation</dt><dd>{status?.recoveryArmed && s.nextWakeAtMs ? `${fmtDateTime(s.nextWakeAtMs)} · in ${fmtDuration(s.nextWakeAtMs - props.now)}` : "Not armed"}</dd>
              <dt>Provider quota reset</dt><dd>{s.resetAtMs ? `${fmtDateTime(s.resetAtMs)} (${s.resetBasis ?? "provider"})` : s.resetBasis === "conservative-policy" ? "No timestamp — bounded estimate only" : "None recorded"}</dd>
              <dt>Provider-safe wake</dt><dd>{fmtDateTime(status?.providerSafeWakeAtMs ?? s.nextWakeAtMs)}</dd>
              <dt>Wake reason</dt><dd>{s.wakeReason ?? "—"}</dd>
              <dt>Local supervision budget</dt><dd>{s.budgetExpiresAtMs ? `${fmtDateTime(s.budgetExpiresAtMs)} — local cap, not the provider quota deadline` : "No local cap configured"}</dd>
              <dt>Budget coverage</dt><dd class={status?.budgetCoverage === "expires-before-wake" ? "text-warn" : status?.budgetCoverage === "short-recovery-window" ? "text-warn" : ""}>{status?.budgetCoverage === "covered" ? `Covered through ${fmtDateTime(status.requiredBudgetDeadlineMs)}` : status?.budgetCoverage === "expires-before-wake" ? `Short ${fmtDuration(shortfallMs)} before the wake` : status?.budgetCoverage === "short-recovery-window" ? `Covers the wake; ${fmtDuration(shortfallMs)} short of the recovery window` : status?.budgetCoverage === "no-budget" ? "No local cap recorded (legacy/unlimited policy)" : "Not scheduled"}</dd>
              <dt>Exact conversation ID</dt><dd>{s.sessionRef ?? <span class="text-warn">Not captured. Automatic continuation cannot be armed without it.</span>}</dd>
            </dl>
            {!terminal && s.budgetExpiresAtMs && (
              <div class="budget-actions">
                <button class="btn sm" disabled={!!busy} onClick={openBudget}>
                  {showBudget ? "Hide budget extension" : "Extend local budget"}
                </button>
              </div>
            )}
            {showBudget && s.budgetExpiresAtMs && (
              <div class="inline-form budget-form">
                <label class="field"><span>Extension in hours</span>
                  <input type="number" min="0.0167" max="720" step="1" value={budgetHours} onInput={e => setBudgetHours((e.target as HTMLInputElement).value)} />
                </label>
                <div class="budget-preview">
                  <span>Provider reset: <b>{fmtDateTime(status?.providerResetAtMs ?? s.resetAtMs)}</b></span>
                  <span>Provider-safe wake: <b>{fmtDateTime(status?.providerSafeWakeAtMs ?? s.nextWakeAtMs)}</b></span>
                  <span>Current local: <b>{fmtDateTime(s.budgetExpiresAtMs)}</b></span>
                  <span>Proposed local: <b>{fmtDateTime(proposedDeadline)}</b></span>
                  <span>Coverage target: <b>{fmtDateTime(requiredCoverage)}</b></span>
                  {shortfallMs > 0 && <span>Shortfall: <b>{fmtDuration(shortfallMs)}</b></span>}
                </div>
                {shortfallMs > 0 && <button class="btn sm" disabled={!!busy} onClick={() => setBudgetHours(String(suggestedHours))}>Use coverage target ({suggestedHours}h)</button>}
                {stillBeforeWake && (
                  <p class="text-warn">The proposed LOCAL deadline is still before the provider-safe wake; that wake will pause rather than resume.</p>
                )}
                {!stillBeforeWake && stillShortOfRecovery && (
                  <p class="text-warn">The proposed LOCAL deadline covers the wake but not the full recovery window.</p>
                )}
                <p class="hint">Explicit authorization is required. This changes only the local runtime cap; the provider quota reset, wake time, conversation ID and retry state stay unchanged. A paused session stays paused.</p>
                <button class="btn primary" disabled={!!busy} onClick={() => void saveBudget()}>Review and extend</button>
                <button class="btn" disabled={!!busy} onClick={() => setShowBudget(false)}>Cancel</button>
              </div>
            )}
          </section>

          <section class="card">
            <div class="card-head"><div><h2>Activity</h2><p>Structured events from the provider stream and supervisor.</p></div><span class="count-chip">{events.length}</span></div>
            {events.length === 0 ? <EmptyState icon="activity" title="No events yet">The agent has not produced a classified event for this session.</EmptyState> : (
              <ol class="timeline">
                {events.slice().reverse().slice(0, 40).map(e => (
                  <li key={e.id}>
                    <span class={"timeline-dot kind-" + e.kind.replace(/_/g, "-").toLowerCase()} />
                    <div class="timeline-body">
                      <div><b>{humanKind(e.kind)}</b><span class="event-confidence">{Math.round(e.confidence * 100)}%</span></div>
                      <p>{e.summary}</p>
                      <small>{fmtDateTime(e.atMs)} · {e.source}</small>
                    </div>
                  </li>
                ))}
              </ol>
            )}
            {events.length > 40 && <p class="hint">Showing the 40 most recent events.</p>}
          </section>

          <section class="card">
            <div class="card-head">
              <div><h2>Agent log</h2><p>Live tail with secret redaction. Rendering is bounded to 2,000 lines.</p></div>
              <button class="btn sm" onClick={() => setShowLogs(v => !v)}>{showLogs ? "Hide" : "View logs"}</button>
            </div>
            {showLogs ? s.logPath ? <LogViewer id={s.id} /> : <EmptyState icon="terminal" title="No log file">Interactive sessions inherit the terminal stream; a persistent log exists only for headless or detached runs.</EmptyState> : <p class="hint">{s.logPath ?? "No persistent log for this session."}</p>}
          </section>
        </div>

        <aside class="detail-column side">
          <section class="card">
            <div class="card-head"><div><h2>Session</h2><p>Identity and project.</p></div><Icon name="terminal" size={17} /></div>
            <dl class="facts">
              <dt>Provider</dt><dd>{providerName(s.provider, s.displayName)}</dd>
              <dt>Execution</dt><dd>{mode}</dd>
              <dt>Project</dt><dd class="path">{s.workspace}</dd>
              <dt>Session ID</dt><dd><button class="copy-value" onClick={() => void copy(s.id, "Session ID")}>{s.id}</button></dd>
              <dt>Created</dt><dd>{fmtDateTime(s.createdAtMs)}</dd>
              <dt>Last activity</dt><dd>{fmtDateTime(s.updatedAtMs)}</dd>
              {s.archivedAtMs && <><dt>Archived</dt><dd>{fmtDateTime(s.archivedAtMs)}</dd></>}
            </dl>
          </section>

          <section class="card">
            <div class="card-head"><div><h2>Process</h2><p>Verified at the OS level.</p></div><Icon name="activity" size={17} /></div>
            <dl class="facts">
              <dt>Agent process</dt><dd>{s.status?.agentRunning ? <span class="text-ok">Running{s.status.childPid ? ` · pid ${s.status.childPid}` : ""}</span> : "Not running"}</dd>
              <dt>Task reference</dt><dd>{s.taskRef ?? "—"}</dd>
              <dt>Provider arguments</dt><dd>{s.adapterArgs?.length ? s.adapterArgs.join(" ") : "Provider defaults"}</dd>
              <dt>Resume operation</dt><dd>{s.resumeOpState ?? "None"}</dd>
              <dt>Last error</dt><dd class={s.lastError ? "text-danger" : ""}>{s.lastError ?? "None"}</dd>
            </dl>
            <p class="hint"><Icon name="shield" size={12} /> Secret-shaped arguments are redacted at the control-plane boundary. Credentials belong to the provider CLI.</p>
          </section>

          <section class="card manage-card">
            <div class="card-head"><div><h2>Manage</h2><p>Every action is verified by the owning supervisor.</p></div><Icon name="shield" size={17} /></div>
            <div class="manage-actions">
              <ManageAction icon="folder" title="Open project folder" note="Uses the workspace stored with this session." onClick={() => void openFolder()} />
              <ManageAction icon="copy" title="Copy session ID" note="Safe identifier for diagnostics." onClick={() => void copy(s.id, "Session ID")} />
              <ManageAction icon="terminal" title="Copy reconnect command" note={reconnect} onClick={() => void copy(reconnect, "Reconnect command")} mono />
              {canArchive && <ManageAction icon="archive" title="Archive session" note="Removes it from active views. Nothing is deleted." onClick={() => void act("archive")} />}
            </div>
            <p class="hint">Stopping supervision stops the supervised process and keeps the session resumable. Cancelling marks it terminal.</p>
          </section>

          <details class="card advanced-card">
            <summary>Audit trail <span>{audit.length}</span></summary>
            {audit.length === 0 ? <p class="hint">No audit entries for this session.</p> : (
              <ul class="audit-list">
                {audit.slice().reverse().map((a, i) => (
                  <li key={i}><span>{fmtDateTime(a.atMs)}</span><b>{a.action}</b><p>{a.detail ?? a.actor}</p></li>
                ))}
              </ul>
            )}
          </details>
        </aside>
      </div>
    </div>
  );
}

function Stat(props: { label: string; value: string }) {
  return <div class="stat"><span>{props.label}</span><b>{props.value}</b></div>;
}

function ManageAction(props: { icon: IconName; title: string; note: string; onClick: () => void; mono?: boolean }) {
  return (
    <button class="manage-action" onClick={props.onClick}>
      <span class="manage-icon"><Icon name={props.icon} size={15} /></span>
      <span><b>{props.title}</b><small class={props.mono ? "mono" : ""}>{props.note}</small></span>
      <Icon name="chevron" size={14} />
    </button>
  );
}

function nextAction(s: SessionRecord, now: number): string {
  if (s.status?.readiness === "waiting-original-tui") return "Waiting for the original TUI";
  if (s.state === "WAITING_FOR_RESET" && s.nextWakeAtMs) {
    if (!s.status?.recoveryArmed) return "Recovery needs attention";
    const left = s.nextWakeAtMs - now;
    return left > 0 ? `Next continuation in ${fmtDuration(left)}` : "Continuation eligible now";
  }
  if (s.state === "RUNNING") return "Agent running under supervision";
  if (s.state === "PAUSED") return "Supervision stopped — session preserved";
  if (s.state === "COMPLETED") return "Task completed";
  if (s.state === "CANCELLED") return "Session cancelled explicitly";
  if (s.state === "FAILED") return "Agent or recovery failed";
  return s.status?.needsUser ? "Your input is required" : s.stateReason ?? "No next action";
}

function humanKind(kind: string): string {
  return kind.toLowerCase().replace(/_/g, " ").replace(/\b\w/g, c => c.toUpperCase());
}

function LogViewer(props: { id: string }) {
  const [lines, setLines] = useState<string[]>([]);
  const [path, setPath] = useState<string | null>(null);
  const offset = useRef(0);
  const box = useRef<HTMLDivElement>(null);
  const follow = useRef(true);

  useEffect(() => {
    let cancelled = false;
    const pull = async () => {
      try {
        const r = await api.logs(props.id, offset.current);
        if (cancelled) return;
        setPath(r.path);
        if (r.lines.length) {
          offset.current = r.nextOffset;
          setLines(prev => [...prev.slice(-2000), ...r.lines]);
          const el = box.current;
          if (el && follow.current) el.scrollTop = el.scrollHeight;
        }
        if (r.total < offset.current) { offset.current = 0; setLines([]); }
      } catch { /* transient */ }
      if (!cancelled) window.setTimeout(() => void pull(), 2000);
    };
    void pull();
    return () => { cancelled = true; };
  }, [props.id]);

  return (
    <>
      <p class="hint mono">{path ?? "Log file becomes available when the provider starts writing."}</p>
      <div class="logviewer" ref={box} onScroll={() => {
        const el = box.current;
        if (el) follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
      }}>
        {lines.length === 0 ? "(no output captured yet)" : lines.map((line, i) => <span key={i}><span class="ln">{i + 1}</span>{line}{"\n"}</span>)}
      </div>
    </>
  );
}
