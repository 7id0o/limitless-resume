import { render } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  api, subscribe, fmtTime, fmtDateTime, fmtDuration,
  type SessionRecord, type Health, type ProviderInfo,
} from "./api";
import { summarizeSessions } from "../../src/ui/sessionCounts.ts";

/* ------------------------------------------------------------ app shell */

type Page = "overview" | "session" | "launcher" | "settings" | "providers";

interface AppState {
  page: Page;
  sessionId?: string;
}

function routeFromHash(): AppState {
  const h = location.hash.replace(/^#/, "");
  const [page, id] = h.split("/");
  if (page === "session" && id) return { page: "session", sessionId: id };
  if (page === "launcher" || page === "settings" || page === "providers") return { page };
  return { page: "overview" };
}

function App() {
  const [route, setRoute] = useState<AppState>(routeFromHash);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [health, setHealth] = useState<Health>();
  const [live, setLive] = useState(false);
  const [banner, setBanner] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const nowTick = useNow(1000);

  const refresh = () => {
    void api.sessions().then(r => setSessions(r.sessions)).catch(() => { /* offline: SSE stays up */ });
    void api.health().then(setHealth).catch(() => { /* offline */ });
  };

  useEffect(() => {
    refresh();
    return subscribe(name => { if (name === "sessions-changed") refresh(); }, setLive);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => { document.documentElement.dataset.theme = "dark"; }, []);

  const nav = (p: Page, id?: string) => {
    location.hash = p === "session" && id ? `#session/${id}` : `#${p}`;
    setRoute(routeFromHash());
  };

  return (
    <>
      <nav class="sidebar">
        <div class="brand"><span class="logo">∞</span> LIMITLESS RESUME</div>
        <button class={"nav-item" + (route.page === "overview" ? " active" : "")} onClick={() => nav("overview")}>Overview</button>
        <button class={"nav-item" + (route.page === "launcher" ? " active" : "")} onClick={() => nav("launcher")}>New session</button>
        <button class={"nav-item" + (route.page === "providers" ? " active" : "")} onClick={() => nav("providers")}>Providers</button>
        <button class={"nav-item" + (route.page === "settings" ? " active" : "")} onClick={() => nav("settings")}>Settings</button>
        <div class="spacer" />
        <div class={"conn-state" + (live ? " live" : "")}>
          <span class="dot" />{live ? "daemon connected" : "reconnecting…"}
          {health && <span> · pid {health.daemonPid}</span>}
          {health && <span style={health.db.ok ? "" : "color:var(--danger)"}> · db {health.db.ok ? "ok" : "DEGRADED"}</span>}
          {health?.profile === "isolated" && <span style="color:var(--warn)"> · ISOLATED DB</span>}
        </div>
      </nav>
      <main>
        {banner && <div class={banner.kind === "ok" ? "ok-banner" : "err-banner"}>{banner.text}</div>}
        {route.page === "overview" && <Overview sessions={sessions} health={health} now={nowTick} nav={nav} setBanner={setBanner} />}
        {route.page === "session" && <SessionDetail id={route.sessionId!} now={nowTick} nav={nav} setBanner={setBanner} onChange={refresh} />}
        {route.page === "launcher" && <Launcher nav={nav} setBanner={setBanner} />}
        {route.page === "providers" && <Providers />}
        {route.page === "settings" && <Settings setBanner={setBanner} />}
      </main>
    </>
  );
}

/* ------------------------------------------------------------ helpers */

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const iv = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(iv);
  }, [intervalMs]);
  return now;
}

type BannerSetter = (b: { kind: "ok" | "err"; text: string } | null) => void;
type Nav = (p: Page, id?: string) => void;

const STATE_LABEL: Record<string, string> = {
  INITIALIZING: "Starting", RUNNING: "Running", RESUMING: "Resuming",
  WAITING_FOR_RESET: "Waiting for quota reset", WAITING_FOR_USER: "Waiting for you",
  PAUSED: "Paused", COMPLETED: "Completed", FAILED: "Failed", CANCELLED: "Cancelled",
  CHECKING_AVAILABILITY: "Checking availability", RATE_LIMITED: "Rate limited",
};

const TERMINAL = new Set(["COMPLETED", "FAILED", "CANCELLED"]);
const READINESS_LABEL: Record<string, string> = {
  "waiting-original-tui": "waiting for original TUI",
  "agent-running": "agent running",
  "quota-wait": "waiting for provider quota",
  "needs-action": "needs action",
  armed: "auto-recovery armed",
};

/* ------------------------------------------------------------ overview */

type DashboardFilter = "all" | "running" | "waiting" | "needs" | "history";
const FILTERS: Array<{ id: DashboardFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "running", label: "Running" },
  { id: "waiting", label: "Waiting" },
  { id: "needs", label: "Needs attention" },
  { id: "history", label: "History" },
];

function isHistory(s: SessionRecord): boolean {
  return TERMINAL.has(s.state) || !!s.archivedAtMs || s.status?.archived === true;
}

function isRunning(s: SessionRecord): boolean {
  return s.status?.agentRunning === true;
}

function isWaiting(s: SessionRecord): boolean {
  return s.state === "WAITING_FOR_RESET" || s.state === "RATE_LIMITED" || s.status?.recoveryArmed === true;
}

function filterSessions(sessions: SessionRecord[], filter: DashboardFilter): SessionRecord[] {
  const visible = sessions.filter(s => {
    if (filter === "history") return isHistory(s);
    if (s.archivedAtMs || s.status?.archived) return false;
    if (filter === "running") return isRunning(s);
    if (filter === "waiting") return !isRunning(s) && isWaiting(s);
    if (filter === "needs") return s.status?.needsUser === true;
    return true;
  });
  const rank = (s: SessionRecord): number => {
    if (isRunning(s)) return 0;
    if (s.status?.needsUser) return 1;
    if (s.state === "WAITING_FOR_RESET") return 2;
    if (isHistory(s)) return 4;
    return 3;
  };
  return visible.sort((a, b) => {
    const r = rank(a) - rank(b);
    if (r !== 0) return r;
    const aNext = a.nextWakeAtMs ?? Number.POSITIVE_INFINITY;
    const bNext = b.nextWakeAtMs ?? Number.POSITIVE_INFINITY;
    if (aNext !== bNext) return aNext - bNext;
    return b.updatedAtMs - a.updatedAtMs;
  });
}

function Overview(props: { sessions: SessionRecord[]; health?: Health; now: number; nav: Nav; setBanner: BannerSetter }) {
  const { sessions, now, nav, setBanner } = props;
  const [filter, setFilter] = useState<DashboardFilter>("all");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const counts = useMemo(() => summarizeSessions(sessions), [sessions]);
  const visible = useMemo(() => filterSessions(sessions, filter), [sessions, filter]);
  const selectableHistory = visible.filter(s => isHistory(s) && !isRunning(s));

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
      setBanner({
        kind: r.rejected.length ? "err" : "ok",
        text: `Archived ${r.archived.length} session(s).${r.rejected.length ? ` ${r.rejected.length} refused: ${r.rejected[0]!.detail}` : " Provider conversations and logs were not deleted."}`,
      });
    } catch (e) {
      setBanner({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    }
  };

  return (
    <div class="page">
      <h1>Overview</h1>
      <p class="sub">Only verified live agent processes are counted as running. Parked and historical sessions are separated from active work.</p>
      {props.health && !props.health.db.ok && (
        <div class="err-banner">State database degraded: {props.health.db.detail}. Supervision keeps its plan but continuations do not launch until it recovers.</div>
      )}
      {props.health && (
        <details class="card" style="margin-bottom:14px">
          <summary style="cursor:pointer;color:var(--text-dim);font-size:12.5px">
            Runtime identity · {props.health.profile === "isolated" ? "ISOLATED PROFILE" : "default profile"} · {props.health.totalSessions ?? "?"} persisted sessions
          </summary>
          <dl class="kv" style="margin-top:10px">
            <dt>Daemon</dt><dd>pid {props.health.daemonPid} · {props.health.daemonExecutable ?? "unknown executable"}</dd>
            <dt>Daemon script</dt><dd>{props.health.daemonScript ?? "—"}</dd>
            <dt>Version / UI server</dt><dd>{props.health.version ?? "unknown"} · 127.0.0.1:{props.health.uiPort ?? "?"}</dd>
            <dt>State database</dt><dd>{props.health.statePath ?? "unknown"} · {props.health.db.ok ? "ok" : "DEGRADED"}</dd>
            <dt>Configuration</dt><dd>{props.health.configPath || "(default)"}</dd>
            <dt>Session totals</dt><dd>{props.health.totalSessions ?? 0} persisted · {props.health.counts.history} terminal/archived rows in history</dd>
          </dl>
          {props.health.profile === "isolated" && (
            <p class="hint" style="color:var(--warn)">This UI is connected to an ISOLATED state database, not the default profile. Sessions and counts here are test/temporary and will not appear in the default CLI.</p>
          )}
        </details>
      )}
      <div class="counters">
        <div class="card counter"><div class="num">{counts.running}</div><div class="lbl">Running agents</div></div>
        <div class="card counter"><div class="num">{counts.scheduled}</div><div class="lbl">Recovery scheduled</div></div>
        <div class="card counter"><div class="num">{counts.needsUser}</div><div class="lbl">Needs intervention</div></div>
        <div class="card counter"><div class="num">{counts.completed}</div><div class="lbl">Completed</div></div>
        <div class="card counter"><div class="num">{counts.failed}</div><div class="lbl">Failed/Cancelled</div></div>
      </div>
      <div class="filter-bar">
        {FILTERS.map(f => (
          <button key={f.id} class={"filter-btn" + (filter === f.id ? " active" : "")} onClick={() => { setFilter(f.id); setSelected(new Set()); }}>
            {f.label}{f.id === "needs" && counts.needsUser ? ` (${counts.needsUser})` : ""}
          </button>
        ))}
        <span style={{ flex: 1 }} />
        {filter === "history" && selectableHistory.length > 0 && (
          <button class="btn sm" disabled={!selected.size} onClick={() => void archiveSelected()}>
            Archive selected ({selected.size})
          </button>
        )}
      </div>
      {visible.length === 0
        ? <div class="card empty">{sessions.length === 0
          ? <>No sessions yet — launch one under <b>New session</b>, or run <span class="mono">limitless codex -- …</span> in your terminal.</>
          : <>No sessions match <b>{FILTERS.find(f => f.id === filter)?.label}</b>.</>}</div>
        : visible.map(s => (
          <SessionCard key={s.id} s={s} now={now} open={() => nav("session", s.id)} setBanner={setBanner}
            selectable={filter === "history" && isHistory(s) && !isRunning(s)}
            selected={selected.has(s.id)} toggle={() => toggle(s.id)} />
        ))}
    </div>
  );
}

function SessionCard(props: {
  s: SessionRecord; now: number; open: () => void; setBanner: BannerSetter;
  selectable?: boolean; selected?: boolean; toggle?: () => void;
}) {
  const { s, now, open, setBanner } = props;
  const busy = useRef(false);
  const [showReset, setShowReset] = useState(false);
  const [resetLocal, setResetLocal] = useState("");
  const st = s.status;
  const kind = st?.needsKind ?? "other";

  const act = async (action: "pause" | "resume" | "cancel" | "archive", e: Event) => {
    e.stopPropagation();
    if (busy.current) return;
    busy.current = true;
    try {
      const r = action === "archive" ? await api.archive(s.id) : await api.act(s.id, action);
      setBanner({ kind: "ok", text: `${s.displayName} (${s.id.slice(0, 8)}): ${r.detail}` });
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    }
    busy.current = false;
  };

  const saveReset = async (e: Event) => {
    e.stopPropagation();
    const atMs = new Date(resetLocal).getTime();
    if (!Number.isFinite(atMs)) { setBanner({ kind: "err", text: "Enter an explicit future date and time." }); return; }
    try {
      const r = await api.setResetTime(s.id, atMs);
      setBanner({ kind: "ok", text: r.detail });
      setShowReset(false);
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    }
  };

  const copyInstructions = (e: Event) => {
    e.stopPropagation();
    const instructions = kind === "live-child"
      ? `Session ${s.id}\n\nThe original ${s.provider} process is still running. Do not start another agent.\nClose that terminal/TUI when it is safe. The supervisor will then resume this exact conversation automatically.\n\nManual alternative:\ncd "${s.workspace}"\nlimitless resume ${s.id}`
      : kind === "auth"
        ? `Sign in to ${s.provider} in a terminal, then resume the exact conversation:\ncd "${s.workspace}"\nlimitless resume ${s.id}`
        : `Open the original terminal for approval, decide there, then resume:\ncd "${s.workspace}"\nlimitless resume ${s.id}\n\nApprovals are never bypassed by the supervisor.`;
    void navigator.clipboard.writeText(instructions).then(() => setBanner({ kind: "ok", text: "Instructions copied. No process was touched." }));
  };

  const canArchive = !isRunning(s) && !["INITIALIZING", "RUNNING", "RESUMING", "CHECKING_AVAILABILITY", "RATE_LIMITED", "WAITING_FOR_RESET"].includes(s.state);
  return (
    <div class="card clickable" onClick={open}>
      <table class="grid"><tbody>
        <tr>
          <td style={{ width: "26%" }}>
            {props.selectable && <input type="checkbox" checked={!!props.selected} onClick={e => e.stopPropagation()} onChange={() => props.toggle?.()} style={{ width: "auto", marginRight: 8 }} />}
            <b>{s.displayName}</b>{" "}
            <span class="mono" style="color:var(--text-faint)">{s.workspace.split(/[\\/]/).pop() || s.workspace}</span>
            {st?.agentRunning && <div class="mono" style="font-size:11.5px;color:var(--text-faint)">process running{st.childPid ? ` (pid ${st.childPid})` : ""}</div>}
            <div class="mono" style="font-size:11.5px;color:var(--text-faint)">{s.resumeCount} resumes · {s.retryCount} retries</div>
          </td>
          <td style={{ width: "16%" }}>
            <span class={"badge " + s.state}>{STATE_LABEL[s.state] ?? s.state}</span>
            {st?.recoveryArmed && <div><span class="badge COMPLETED" style="font-size:10.5px">{st.readiness === "waiting-original-tui" ? "waiting for original TUI" : st.estimatedNextCheck ? "estimated check armed" : "auto-resume armed"}</span></div>}
            {st?.needsUser && !st?.recoveryArmed && <div><span class="badge WAITING_FOR_USER" style="font-size:10.5px">{READINESS_LABEL[st.readiness ?? ""] ?? "needs you"}</span></div>}
            {s.archivedAtMs && <div><span class="badge" style="font-size:10.5px">archived</span></div>}
          </td>
          <td style={{ width: "34%" }}>{nextAction(s, now)}</td>
          <td style={{ width: "24%", textAlign: "right" }}>
            <span class="actions">
              {st?.needsUser && !TERMINAL.has(s.state) && st.readiness !== "waiting-original-tui" && <button class="btn primary sm" onClick={e => void act("resume", e)}>Resume now</button>}
              {(kind === "quota-time" || s.state === "PAUSED") && !TERMINAL.has(s.state) && <button class="btn sm" onClick={e => { e.stopPropagation(); setShowReset(v => !v); }}>Set reset time</button>}
              {(kind === "live-child" || kind === "auth" || kind === "approval") && <button class="btn sm" onClick={copyInstructions}>Instructions</button>}
              <button class="btn sm" disabled={TERMINAL.has(s.state) || s.state === "PAUSED"} onClick={e => void act("pause", e)}>Pause</button>
              {canArchive && <button class="btn sm" onClick={e => void act("archive", e)}>Archive</button>}
              <button class="btn danger sm" disabled={TERMINAL.has(s.state)} onClick={e => void act("cancel", e)}>Cancel</button>
            </span>
          </td>
        </tr>
        {st?.needsUser && (
          <tr><td colspan={4} class="intervention">
            <b>{kind === "quota-time" ? "Quota time unavailable" : kind === "live-child" ? "Original TUI still running" : kind === "identity" ? "Conversation identity missing" : kind === "auth" ? "Authentication required" : kind === "approval" ? "Approval required" : "Intervention required"}</b>
            {" — "}{st.recoveryNote}
          </td></tr>
        )}
        {showReset && (
          <tr><td colspan={4} onClick={e => e.stopPropagation()}>
            <div class="reset-form">
              <b>Set a reset time you have verified</b>
              <span class="hint">This is recorded as user-provided, never provider-confirmed. Timezone: {Intl.DateTimeFormat().resolvedOptions().timeZone}.</span>
              <div class="row">
                <input type="datetime-local" value={resetLocal} onInput={e => setResetLocal((e.target as HTMLInputElement).value)} />
                <button class="btn primary sm" onClick={e => void saveReset(e)}>Schedule at this time</button>
                <button class="btn sm" onClick={e => { e.stopPropagation(); setShowReset(false); }}>Cancel</button>
              </div>
            </div>
          </td></tr>
        )}
        {s.lastError && <tr><td colspan={4} class="mono" style="color:var(--danger);font-size:12px">{s.lastError}</td></tr>}
      </tbody></table>
    </div>
  );
}

function nextAction(s: SessionRecord, now: number): JSX.Element | string {
  if (s.status?.readiness === "waiting-original-tui") return s.status.recoveryNote;
  if (s.state === "WAITING_FOR_RESET" && s.nextWakeAtMs) {
    const left = s.nextWakeAtMs - now;
    if (s.status && !s.status.recoveryArmed) return s.status.recoveryNote;
    const estimated = s.resetBasis === "conservative-policy";
    const label = estimated ? "Estimated next check" : "Continuation";
    return left > 0
      ? <span>{label} in <b class="mono">{fmtDuration(left)}</b> ({fmtTime(s.nextWakeAtMs)}){estimated && <div class="hint">Estimated — no provider reset timestamp. Any authoritative reset replaces it.</div>}</span>
      : "Continuation becoming eligible…";
  }
  if (s.state === "RUNNING" || s.state === "RESUMING" || s.state === "CHECKING_AVAILABILITY") return "Monitoring agent…";
  if (s.state === "PAUSED" || s.state === "WAITING_FOR_USER") return s.status?.recoveryNote ?? s.stateReason ?? "Waiting for you";
  if (s.state === "COMPLETED") return "Task ended (terminal state)";
  return s.stateReason ?? fmtDateTime(s.updatedAtMs);
}

/* ------------------------------------------------------------ session detail */

function SessionDetail(props: { id: string; now: number; nav: Nav; setBanner: BannerSetter; onChange: () => void }) {
  const [s, setS] = useState<SessionRecord | null>(null);
  const [events, setEvents] = useState<Array<{ id: number; atMs: number; kind: string; confidence: number; source: string; summary: string }>>([]);
  const [err, setErr] = useState<string | null>(null);
  const [showLogs, setShowLogs] = useState(false);

  const load = () => { void api.session(props.id).then(r => { setS(r.session); setErr(null); }).catch(e => setErr(e.message)); void api.sessionEvents(props.id).then(r => setEvents(r.events)); };
  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [props.id]);

  if (err) return <div class="page"><div class="err-banner">{err}</div></div>;
  if (!s) return <div class="page empty">Loading…</div>;

  const doAct = async (a: "pause" | "resume" | "cancel") => {
    try { const r = await api.act(s.id, a); props.setBanner({ kind: "ok", text: r.detail }); }
    catch (e) { props.setBanner({ kind: "err", text: e instanceof Error ? e.message : String(e) }); }
    load();
  };
  const openProject = async () => {
    try { const r = await api.openFolder(s.id); props.setBanner({ kind: "ok", text: r.detail }); }
    catch (e) { props.setBanner({ kind: "err", text: e instanceof Error ? e.message : String(e) }); }
  };
  const reconnectCommand = `limitless resume ${s.id}`;
  const copyReconnect = () => void navigator.clipboard.writeText(reconnectCommand)
    .then(() => props.setBanner({ kind: "ok", text: `Copied: ${reconnectCommand}` }))
    .catch(e => props.setBanner({ kind: "err", text: e instanceof Error ? e.message : String(e) }));

  return (
    <div class="page">
      <h1>{s.displayName} <span class="mono" style="color:var(--text-faint)">#{s.id.slice(0, 8)}</span></h1>
      <p class="sub"><span class={"badge " + s.state}>{STATE_LABEL[s.state] ?? s.state}</span>{"  "} {nextAction(s, props.now)}</p>

      <div class="card">
        <dl class="kv">
          <dt>Project (workspace)</dt><dd>{s.workspace}</dd>
          <dt>Provider</dt><dd>{s.provider}{s.providerVersion ? ` (v${s.providerVersion})` : ""}</dd>
          <dt>Session id</dt><dd><span class="copyable" title="click to copy" onClick={() => navigator.clipboard.writeText(s.id)}>{s.id}</span></dd>
          <dt>Provider conversation id</dt><dd>{s.sessionRef ?? <span style="color:var(--text-faint)">not captured — automatic continuation is NOT armed without it</span>}</dd>
          <dt>Agent process</dt><dd>{s.status?.agentRunning ? <span style="color:var(--accent)">running{s.status.childPid ? ` (pid ${s.status.childPid})` : ""}</span> : <span style="color:var(--text-faint)">not running</span>}</dd>
          <dt>Automatic recovery</dt><dd style={s.status?.recoveryArmed ? "color:var(--accent)" : "color:var(--text-faint)"}>{s.status?.recoveryNote ?? "status unavailable"}</dd>
          <dt>Started</dt><dd>{fmtDateTime(s.createdAtMs)}</dd>
          <dt>Last activity</dt><dd>{fmtDateTime(s.updatedAtMs)}</dd>
          <dt>Total task assignment</dt><dd>{s.taskRef ?? "—"}</dd>
          <dt>Reset evidence</dt><dd>{s.resetAtMs
            ? fmtDateTime(s.resetAtMs) + (s.resetBasis === "user-provided" ? " (user-provided — NOT provider-confirmed)" : ` (${s.resetBasis ?? "provider"})`)
            : s.resetBasis === "conservative-policy" ? "no provider timestamp — next check is estimated" : "—"}</dd>
          <dt>Next eligible continuation</dt><dd>{s.status?.recoveryArmed && s.nextWakeAtMs
            ? fmtDateTime(s.nextWakeAtMs) + ` · in ${fmtDuration(s.nextWakeAtMs - props.now)}` + (s.resetBasis === "conservative-policy" ? " · ESTIMATED check" : "")
            : "— not armed"}</dd>
          <dt>Successful resumptions</dt><dd>{s.resumeCount}</dd>
          <dt>Retries</dt><dd>{s.retryCount}</dd>
          <dt>Launch arguments</dt><dd>{(s.adapterArgs && s.adapterArgs.length) ? s.adapterArgs.join(" ") : <span style="color:var(--text-faint)">none (provider defaults)</span>}</dd>
          <dt>Last error</dt><dd style={s.lastError ? "color:var(--danger)" : ""}>{s.lastError ?? "—"}</dd>
        </dl>
      </div>

      <div class="actions" style="margin:14px 0">
        <button class="btn" disabled={TERMINAL.has(s.state) || s.state === "PAUSED"} onClick={() => void doAct("pause")}>Pause</button>
        <button class="btn primary" disabled={TERMINAL.has(s.state) || s.status?.readiness === "waiting-original-tui"} title={s.status?.readiness === "waiting-original-tui" ? "The original TUI is still running; close it or enable the explicit idle handoff first." : undefined} onClick={() => void doAct("resume")}>Resume now</button>
        <button class="btn danger" disabled={TERMINAL.has(s.state)} onClick={() => void doAct("cancel")}>Cancel</button>
        <button class="btn" onClick={() => void openProject()}>Open project folder</button>
        <button class="btn" onClick={copyReconnect}>Copy reconnect command</button>
        <span style="flex:1" />
        <button class="btn" onClick={() => setShowLogs(v => !v)}>{showLogs ? "Hide" : "Show"} agent log</button>
      </div>
      <p class="hint" style="margin:0 0 8px">Stopping/resuming here is VERIFIED by the owning supervisor: a state change only lands after the agent process is provably affected. Closing this window never stops the agent.</p>

      {showLogs && s.logPath && <LogViewer id={s.id} />}

      <h2>Activity timeline</h2>
      <div class="card">
        {events.length === 0 ? <div class="empty">No events recorded yet.</div> :
          events.map(e => (
            <div class="timelime-event" key={e.id}>
              <span class="t">{fmtDateTime(e.atMs)}</span>
              <span><span class="badge">{e.kind}</span> {e.summary}</span>
            </div>
          ))}
      </div>
    </div>
  );
}

function LogViewer(props: { id: string }) {
  const [lines, setLines] = useState<string[]>([]);
  const [path, setPath] = useState<string | null>(null);
  const offRef = useRef(0);
  const boxRef = useRef<HTMLDivElement>(null);
  const live = useRef(true);

  const pull = async () => {
    try {
      const r = await api.logs(props.id, offRef.current);
      setPath(r.path);
      if (r.lines.length) {
        offRef.current = r.nextOffset;
        setLines(prev => [...prev.slice(-2000), ...r.lines]);
        // auto-scroll like a terminal; paused when the user scrolled up
        const box = boxRef.current;
        if (box && live.current) box.scrollTop = box.scrollHeight;
      }
      if (r.total < offRef.current) { offRef.current = 0; setLines([]); } // rotated
    } catch { /* transient */ }
  };

  useEffect(() => {
    live.current = true;
    let cancelled = false;
    const loop = () => { if (cancelled) return; void pull().finally(() => setTimeout(loop, 2000)); };
    void loop();
    return () => { cancelled = true; live.current = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.id]);

  return (
    <div>
      <p class="hint">{path ?? "no log file for this session yet"} — secrets are redacted; every 2000 rendered lines are trimmed (virtualization window).</p>
      <div class="logviewer" ref={boxRef} onScroll={() => {
        const box = boxRef.current!;
        live.current = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
      }}>
        {lines.length === 0 ? "(no output captured yet)" :
          lines.map((l, i) => <span key={i}><span class="ln">{i + 1}</span>{l + "\n"}</span>)}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------ launcher */

function Launcher(props: { nav: Nav; setBanner: BannerSetter }) {
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [provider, setProvider] = useState("codex");
  const [mode, setMode] = useState<"native" | "unattended">("native");
  const [workspace, setWorkspace] = useState("");
  const [prompt, setPrompt] = useState("");
  const [args, setArgs] = useState("");
  const [budgetMin, setBudgetMin] = useState("");
  const [noReset, setNoReset] = useState(true);
  const [autoResume, setAutoResume] = useState(false);
  const [reopenTui, setReopenTui] = useState(false);
  const [handoffOpenTui, setHandoffOpenTui] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void api.providers().then(r => setProviders(r.providers.filter(p => p.installed !== false && p.enabled !== false)));
    void api.settings().then(r => {
      setNoReset((r.config as any)?.retry?.autoResumeWithoutReset !== false);
      setAutoResume((r.config as any)?.autoResume === true);
      setReopenTui((r.config as any)?.resume?.reopenTui === true);
      setHandoffOpenTui((r.config as any)?.resume?.handoffOpenTui === true);
    }).catch(() => {});
  }, []);

  const launch = async () => {
    setBusy(true);
    try {
      const adapterArgs = args.split(/\s+/).filter(Boolean);
      const budgetMs = budgetMin.trim() ? Math.max(1, Number(budgetMin)) * 60_000 : undefined;
      const r = await api.launch({ provider, workspace, prompt: prompt.trim(), adapterArgs: adapterArgs.length ? adapterArgs : undefined, budgetMs });
      props.setBanner({ kind: "ok", text: `Unattended session ${r.sessionId.slice(0, 8)} started — ${r.detail ?? ""}` });
      props.nav("session", r.sessionId);
    } catch (e) {
      props.setBanner({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    }
    setBusy(false);
  };

  const openNativeTerminal = async () => {
    if (!workspace.trim()) { props.setBanner({ kind: "err", text: "Choose the project directory first." }); return; }
    setBusy(true);
    try {
      const adapterArgs = args.split(/\s+/).filter(Boolean);
      const r = await api.openTerminal({ provider, workspace: workspace.trim(), adapterArgs: adapterArgs.length ? adapterArgs : undefined });
      props.setBanner({ kind: r.ok ? "ok" : "err", text: r.detail });
    } catch (e) {
      props.setBanner({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    }
    setBusy(false);
  };

  const interactiveCmd = `limitless run --provider ${provider} --workspace "${workspace || "<project>"}"${args.trim() ? ` -- ${args.trim()}` : ""}`;
  const copyCmd = () => void navigator.clipboard.writeText(interactiveCmd).then(() => props.setBanner({ kind: "ok", text: "Native-terminal command copied. Run it in your own terminal; this window remains a viewer." }));
  const patchNoReset = async (checked: boolean) => {
    setNoReset(checked);
    try {
      await api.patchSettings({ retry: { autoResumeWithoutReset: checked } });
      props.setBanner({ kind: "ok", text: checked
        ? "Conservative estimated checks enabled. They are bounded, clearly labeled estimated, and never invent a provider reset."
        : "Conservative estimated checks disabled. A quota without a reset time will require a verified time or manual resume." });
    } catch (e) {
      setNoReset(!checked);
      props.setBanner({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    }
  };

  return (
    <div class="page">
      <h1>New session</h1>
      <p class="sub">Open the provider's normal interactive CLI in a real terminal. No task prompt is required; chat, slash commands, model switching, and approvals work as usual while LIMITLESS RESUME supervises the same process.</p>

      <div class="mode-grid">
        <button class={"mode-card" + (mode === "native" ? " selected" : "")} onClick={() => setMode("native")}>
          <b>Native Interactive CLI <span class="badge COMPLETED">Primary</span></b>
          <span>Choose provider and project, then open the real Codex/Claude/Gemini TUI in Windows Terminal. Work for hours; supervision watches quota and preserves the exact conversation.</span>
        </button>
        <button class={"mode-card" + (mode === "unattended" ? " selected" : "")} onClick={() => setMode("unattended")}>
          <b>Unattended Automation</b>
          <span>Optional headless task with a predefined prompt. No terminal is needed while it runs, and bounded retries can continue it after quota resets.</span>
        </button>
      </div>

      {mode === "native" && (
        <div class="card notice">
          <b>The TUI opens in your terminal, not inside this window.</b>
          <p class="hint">Closing this desktop window never ends the terminal session. Auto-resume is {autoResume ? "enabled" : "OFF — enable it in Settings or launch with --auto-resume"}. {handoffOpenTui ? "Verified idle handoff is enabled: after a quota block and a quiet period, the supervisor can replace that one TUI with the same exact conversation." : "If the TUI stays open when quota is exhausted, no duplicate agent is started; close it when safe or enable the explicit idle handoff in Settings."}</p>
          <div class="row">
            <input class="mono" readonly value={interactiveCmd} onFocus={e => (e.target as HTMLInputElement).select()} />
            <button class="btn primary" disabled={busy || !workspace.trim()} onClick={() => void openNativeTerminal()}>
              {busy ? "Opening…" : "Open native terminal"}
            </button>
            <button class="btn" onClick={copyCmd}>Copy command</button>
          </div>
        </div>
      )}

      <div class="card">
        <div class="row">
          <label class="field"><span>Agent</span>
            <select value={provider} onInput={e => setProvider((e.target as HTMLSelectElement).value)}>
              {providers.map(p => <option key={p.provider} value={p.provider}>
                {p.displayName}{p.version ? ` — v${p.version}` : ""}
              </option>)}
            </select>
          </label>
          <label class="field"><span>Project directory</span>
            <input type="text" value={workspace} placeholder="C:\Users\you\projects\my-app"
              onInput={e => setWorkspace((e.target as HTMLInputElement).value)} />
          </label>
        </div>
        {mode === "unattended" && (
          <label class="field"><span>Task (required for unattended mode)</span>
            <textarea rows={3} value={prompt} placeholder="e.g. Refactor the auth module and add tests"
              onInput={e => setPrompt((e.target as HTMLTextAreaElement).value)} />
          </label>
        )}

        <label class="field checkbox-line">
          <input type="checkbox" checked={noReset} onChange={e => void patchNoReset((e.target as HTMLInputElement).checked)} style={{ width: "auto" }} />
          <span><b>If quota has no reset time, check back conservatively.</b> Bounded estimated checks (default every 30 min with backoff, retry/runtime caps). Never presented as a provider-confirmed reset.</span>
        </label>

        <details class="advanced">
          <summary>Advanced settings</summary>
          <div class="row">
            <label class="field"><span>Provider arguments (forwarded exactly)</span>
              <input type="text" class="mono" value={args} placeholder="--yolo   or   --model gpt-5.2 --search"
                onInput={e => setArgs((e.target as HTMLInputElement).value)} />
              <div class="hint"><b style={{ color: "var(--warn)" }}>--yolo bypasses provider approvals & sandboxing.</b> Only use it deliberately in an isolated environment.</div>
            </label>
            <label class="field"><span>Unattended budget (minutes, optional)</span>
              <input type="number" min="1" value={budgetMin} placeholder="daemon default"
                onInput={e => setBudgetMin((e.target as HTMLInputElement).value)} />
            </label>
          </div>
        </details>

        <div class="actions">
          {mode === "unattended" ? (
            <button class="btn primary" disabled={busy || !provider || !workspace.trim() || !prompt.trim()} onClick={() => void launch()}>
              {busy ? "Starting…" : "Start unattended session"}
            </button>
          ) : (
            <button class="btn primary" disabled={busy || !provider || !workspace.trim()} onClick={() => void openNativeTerminal()}>
              {busy ? "Opening…" : "Open native terminal"}
            </button>
          )}
          <span class="hint">Native TUI and headless unattended are different workflows. Auto-resume uses the Settings authorization; the desktop window is only a viewer/controller.</span>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------ providers */

const CAP_LABELS: Record<string, string> = {
  interactiveLaunch: "Interactive launch",
  headlessLaunch: "Headless launch",
  exactSessionId: "Exact session id",
  exactSessionResume: "Exact-session resume",
  quotaDetection: "Quota detection",
  resetTimeDetection: "Reset time",
  autoResumeAfterExit: "Auto-resume after exit",
  autoResumeWhileTuiOpen: "Resume while TUI open",
  multiWindowRecovery: "Multi-window recovery",
  backgroundExecution: "Background",
  argumentPreservation: "Argument preservation",
  completionDetection: "Completion detection",
};

function Providers() {
  const [list, setList] = useState<ProviderInfo[]>([]);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { void api.providers().then(r => setList(r.providers)).catch(e => setErr(e.message)); }, []);

  return (
    <div class="page">
      <h1>Providers</h1>
      <p class="sub">Probed live from the installed CLIs. Capabilities are reported separately — an installed executable is never presented as verified recovery.</p>
      {err && <div class="err-banner">{err}</div>}
      <div class="provider-grid">
        {list.map(p => (
          <div class="card provider-card" key={p.provider}>
            <div class="provider-head">
              <div><b>{p.displayName}</b> <span class="mono provider-id">{p.provider}</span></div>
              {p.enabled === false ? <span class="badge">disabled</span>
                : p.installed ? <span class="badge COMPLETED">installed</span> : <span class="badge FAILED">not found</span>}
            </div>
            <div class="provider-meta mono">{p.version ? `v${p.version}` : "version unknown"}{p.binPath ? ` · ${p.binPath}` : ""}</div>
            {p.error && <div class="err-inline">{p.error}</div>}
            {p.matrix && (
              <div class="cap-grid">
                {Object.entries(p.matrix).map(([k, v]) => (
                  <div class="cap-row" key={k}>
                    <span>{CAP_LABELS[k] ?? k}</span>
                    <span class={`cap ${v.replace(/\s+/g, "-")}`}>{v}</span>
                  </div>
                ))}
              </div>
            )}
            {p.limitations && p.limitations.length > 0 && (
              <ul class="provider-limits">{p.limitations.map((l, i) => <li key={i}>{l}</li>)}</ul>
            )}
            {p.docsUrl && <a class="provider-doc" href={p.docsUrl} target="_blank" rel="noreferrer">Official CLI docs ↗</a>}
          </div>
        ))}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------ settings */

function Settings(props: { setBanner: BannerSetter }) {
  const [config, setConfig] = useState<Record<string, any> | null>(null);
  const [path, setPath] = useState<string>("");
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => { void api.settings().then(r => { setConfig(r.config); setPath(r.path); }); }, []);
  if (!config) return <div class="page empty">Loading…</div>;

  const patch = async (p: Record<string, unknown>) => {
    try {
      const r = await api.patchSettings(p);
      setNote(r.note ?? null);
      const fresh = await api.settings();
      setConfig(fresh.config);
      props.setBanner({ kind: "ok", text: "Settings applied live to the running daemon and saved to disk." });
    } catch (e) {
      props.setBanner({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    }
  };

  const num = (v: number | undefined) => (v === undefined ? "" : String(v));

  return (
    <div class="page">
      <h1>Settings</h1>
      <p class="sub">Every change applies LIVE to the running daemon and persists to <span class="mono">{path}</span>. Restart-requiring exceptions are called out explicitly.</p>
      {note && <p class="hint">{note}</p>}

      <div class="card">
        <label class="field">
          <input type="checkbox" checked={!!config.autoResume} onChange={e => void patch({ autoResume: (e.target as HTMLInputElement).checked })} style={{ width: "auto" }} />
          {" "}Automatic resumption after quota resets (explicit opt-in).
        </label>
        <label class="field checkbox-line">
          <input type="checkbox" checked={config.resume?.reopenTui === true}
            onChange={e => void patch({ resume: { ...config.resume, reopenTui: (e.target as HTMLInputElement).checked } })} style={{ width: "auto" }} />
          <span><b>Reopen the native TUI after a quota reset.</b> The exact provider conversation is reopened in this terminal instead of a hidden headless continuation.</span>
        </label>
        <label class="field checkbox-line">
          <input type="checkbox" checked={config.resume?.handoffOpenTui === true}
            onChange={e => void patch({ resume: { ...config.resume, handoffOpenTui: (e.target as HTMLInputElement).checked, ...(e.target as HTMLInputElement).checked ? { reopenTui: true } : {} } })} style={{ width: "auto" }} />
          <span><b>Explicit safe handoff for an open, quota-blocked TUI.</b> Only after verified quota evidence and a configurable quiet period (default 60s). It tree-kills that one TUI, verifies it is dead, then reopens the exact conversation. Never runs during output or approval. This is the only mode that can recover while you left the original TUI open.</span>
        </label>
        <div class="row">
          <label class="field"><span>Safety margin after provider reset time (ms)</span>
            <input type="number" value={num(config.resumeSafetyMarginMs)} onChange={e => void patch({ resumeSafetyMarginMs: Number((e.target as HTMLInputElement).value || 0) })} />
          </label>
          <label class="field"><span>Extra delay after the margin (ms) — REQUIRED 60 000 default</span>
            <input type="number" value={num(config.postResetExtraDelayMs)} onChange={e => void patch({ postResetExtraDelayMs: Number((e.target as HTMLInputElement).value || 0) })} />
            <div class="hint">Effective earliest continuation = provider reset + margin + this extra delay. Applied exactly once per interruption.</div>
          </label>
        </div>
        <div class="row">
          <label class="field"><span>Max retries per interruption</span>
            <input type="number" value={num(config.retry?.maxRetriesPerInterruption)} onChange={e => void patch({ retry: { ...config.retry, maxRetriesPerInterruption: Number((e.target as HTMLInputElement).value || 1) } })} />
          </label>
          <label class="field"><span>Max usage windows per session</span>
            <input type="number" value={num(config.retry?.maxUsageWindows)} onChange={e => void patch({ retry: { ...config.retry, maxUsageWindows: Number((e.target as HTMLInputElement).value || 1) } })} />
          </label>
          <label class="field"><span>Max unattended runtime per session (ms)</span>
            <input type="number" value={num(config.maxUnattendedMs)} onChange={e => void patch({ maxUnattendedMs: Number((e.target as HTMLInputElement).value || 0) })} />
          </label>
        </div>
        <div class="card notice" style="margin:12px 0">
          <label class="field checkbox-line">
            <input type="checkbox" checked={config.retry?.autoResumeWithoutReset !== false}
              onChange={e => void patch({ retry: { ...config.retry, autoResumeWithoutReset: (e.target as HTMLInputElement).checked } })} style={{ width: "auto" }} />
            <span><b>Retry without a provider reset time (conservative).</b> Only for verified quota interruptions, only with auto-resume enabled and an exact conversation id. An estimated next check is recorded as such and replaced if an authoritative reset appears.</span>
          </label>
          <div class="row">
            <label class="field"><span>Initial no-reset delay (ms)</span>
              <input type="number" min="1000" value={num(config.retry?.noResetTimeDelayMs)}
                onChange={e => void patch({ retry: { ...config.retry, noResetTimeDelayMs: Number((e.target as HTMLInputElement).value || 1000) } })} />
            </label>
            <label class="field"><span>Backoff multiplier</span>
              <input type="number" min="1" max="10" step="0.5" value={num(config.retry?.backoffMultiplier)}
                onChange={e => void patch({ retry: { ...config.retry, backoffMultiplier: Number((e.target as HTMLInputElement).value || 1) } })} />
            </label>
            <label class="field"><span>Maximum backoff (ms)</span>
              <input type="number" value={num(config.retry?.maxBackoffMs)}
                onChange={e => void patch({ retry: { ...config.retry, maxBackoffMs: Number((e.target as HTMLInputElement).value || 0) } })} />
            </label>
          </div>
          <div class="hint">Estimated checks never fire before a discovered provider deadline + margins. Authentication, billing, approvals, workspace changes, and exhausted budgets stop immediately for human action.</div>
        </div>
        <div class="row">
          <label class="field"><span>Max active sessions</span>
            <input type="number" value={num(config.concurrency?.maxActiveSessions)} onChange={e => void patch({ concurrency: { maxActiveSessions: Number((e.target as HTMLInputElement).value || 1) } })} />
          </label>
          <label class="field"><span>Logging level</span>
            <select value={config.logging?.level} onChange={e => void patch({ logging: { ...config.logging, level: (e.target as HTMLSelectElement).value } })}>
              <option>debug</option><option>info</option><option>warn</option><option>error</option>
            </select>
            <div class="hint">Changing logDIR requires a daemon restart; level applies live.</div>
          </label>
        </div>
        <div class="row">
          <label class="field">
            <input type="checkbox" checked={config.notifications?.native ?? false} onChange={e => void patch({ notifications: { ...config.notifications, native: (e.target as HTMLInputElement).checked } })} style={{ width: "auto" }} />
            {" "}Native desktop notifications (Windows toast
          </label>
          <label class="field">
            <input type="checkbox" checked={config.dryRun ?? false} onChange={e => void patch({ dryRun: (e.target as HTMLInputElement).checked })} style={{ width: "auto" }} />
            {" "}Dry run (simulation only
          </label>
          <label class="field">
            <input type="checkbox" checked={config.manualOnly ?? false} onChange={e => void patch({ manualOnly: (e.target as HTMLInputElement).checked })} style={{ width: "auto" }} />
            {" "}Manual-only mode
          </label>
        </div>
      </div>
    </div>
  );
}
render(<App />, document.getElementById("app")!);
