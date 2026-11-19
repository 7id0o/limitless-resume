import { render } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  api, subscribe, fmtTime, fmtDateTime, fmtDuration,
  type SessionRecord, type Health, type ProviderInfo,
} from "./api";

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

/* ------------------------------------------------------------ overview */

function Overview(props: { sessions: SessionRecord[]; health?: Health; now: number; nav: Nav; setBanner: BannerSetter }) {
  const { sessions, now, nav, setBanner } = props;
  const counts = useMemo(() => ({
    active: sessions.filter(s => !TERMINAL.has(s.state) && s.state !== "PAUSED").length,
    waiting: sessions.filter(s => s.state === "WAITING_FOR_RESET").length,
    completed: sessions.filter(s => s.state === "COMPLETED").length,
    failed: sessions.filter(s => s.state === "FAILED" || s.state === "CANCELLED").length,
  }), [sessions]);

  const waitingArmed = sessions.filter(s => s.status?.recoveryArmed).length;
  const needsUser = sessions.filter(s => s.status?.needsUser).length;
  return (
    <div class="page">
      <h1>Overview</h1>
      <p class="sub">Supervised coding-agent sessions. Quota resets and continuations are scheduled by the background daemon.</p>
      {props.health && !props.health.db.ok && (
        <div class="err-banner">State database degraded: {props.health.db.detail}. Supervision keeps its plan but continuations do not launch until it recovers.</div>
      )}
      <div class="counters">
        <div class="card counter"><div class="num">{counts.active}</div><div class="lbl">Active</div></div>
        <div class="card counter"><div class="num">{waitingArmed}</div><div class="lbl">Recovery armed</div></div>
        <div class="card counter"><div class="num">{needsUser}</div><div class="lbl">Needs you</div></div>
        <div class="card counter"><div class="num">{counts.completed}</div><div class="lbl">Completed</div></div>
        <div class="card counter"><div class="num">{counts.failed}</div><div class="lbl">Failed/Cancelled</div></div>
      </div>
      {sessions.length === 0
        ? <div class="card empty">No sessions yet — launch one under <b>New session</b>, or run <span class="mono">limitless codex -- …</span> in your terminal.</div>
        : sessions.map(s => <SessionCard key={s.id} s={s} now={now} open={() => nav("session", s.id)} setBanner={setBanner} />)}
    </div>
  );
}

function SessionCard(props: { s: SessionRecord; now: number; open: () => void; setBanner: BannerSetter }) {
  const { s, now, open, setBanner } = props;
  const busy = useRef(false);
  const act = async (action: "pause" | "cancel", e: Event) => {
    e.stopPropagation();
    if (busy.current) return;
    busy.current = true;
    try {
      const r = await api.act(s.id, action);
      setBanner({ kind: "ok", text: `${s.displayName} (${s.id.slice(0, 8)}): ${r.detail}` });
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : String(err) });
    }
    busy.current = false;
  };

  const st = s.status;
  return (
    <div class="card clickable" onClick={open}>
      <table class="grid"><tbody>
        <tr>
          <td style={{ width: "27%" }}>
            <b>{s.displayName}</b>{" "}
            <span class="mono" style="color:var(--text-faint)">{s.workspace.split(/[\\/]/).pop() || s.workspace}</span>
            {st?.agentRunning && <div class="mono" style="font-size:11.5px;color:var(--text-faint)">process running{st.childPid ? ` (pid ${st.childPid})` : ""}</div>}
          </td>
          <td style={{ width: "12%" }}>
            <span class={"badge " + s.state}>{STATE_LABEL[s.state] ?? s.state}</span>
            {st?.recoveryArmed && <div><span class="badge COMPLETED" style="font-size:10.5px">auto-resume armed</span></div>}
            {st?.needsUser && <div><span class="badge WAITING_FOR_USER" style="font-size:10.5px">needs you</span></div>}
          </td>
          <td style={{ width: "34%" }}>{nextAction(s, now)}</td>
          <td style={{ width: "11%" }} class="mono">{s.resumeCount} resumes · {s.retryCount} retries</td>
          <td style={{ width: "16%", textAlign: "right" }}>
            <span class="actions">
              <button class="btn sm" disabled={TERMINAL.has(s.state) || s.state === "PAUSED"} onClick={e => void act("pause", e)}>Pause</button>
              <button class="btn danger sm" disabled={TERMINAL.has(s.state)} onClick={e => void act("cancel", e)}>Cancel</button>
            </span>
          </td>
        </tr>
        {s.lastError && <tr><td colspan={5} class="mono" style="color:var(--danger);font-size:12px">{s.lastError}</td></tr>}
      </tbody></table>
    </div>
  );
}

function nextAction(s: SessionRecord, now: number): JSX.Element | string {
  if (s.state === "WAITING_FOR_RESET" && s.nextWakeAtMs) {
    const left = s.nextWakeAtMs - now;
    if (s.status && !s.status.recoveryArmed) return s.status.recoveryNote;
    return left > 0 ? <span>Continuation in <b class="mono">{fmtDuration(left)}</b> ({fmtTime(s.nextWakeAtMs)})</span> : "Continuation becoming eligible…";
  }
  if (s.state === "RUNNING" || s.state === "RESUMING" || s.state === "CHECKING_AVAILABILITY") return "Monitoring agent…";
  if (s.state === "PAUSED" || s.state === "WAITING_FOR_USER") return s.stateReason ?? "Waiting for you";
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
          <dt>Automatic recovery</dt><dd style={s.status?.recoveryArmed ? "color:var(--accent)" : "color:var(--text-faint)"}>{s.status?.recoveryArmed ? "ARMED — " : "NOT armed — "}{s.status?.recoveryNote ?? "status unavailable"}</dd>
          <dt>Started</dt><dd>{fmtDateTime(s.createdAtMs)}</dd>
          <dt>Last activity</dt><dd>{fmtDateTime(s.updatedAtMs)}</dd>
          <dt>Total task assignment</dt><dd>{s.taskRef ?? "—"}</dd>
          <dt>Reset time (provider)</dt><dd>{s.resetAtMs ? fmtDateTime(s.resetAtMs) + (s.resetBasis ? ` (${s.resetBasis})` : "") : "—"}</dd>
          <dt>Next eligible continuation</dt><dd>{s.nextWakeAtMs ? fmtDateTime(s.nextWakeAtMs) + ` · in ${fmtDuration(s.nextWakeAtMs - props.now)}` : "—"}</dd>
          <dt>Successful resumptions</dt><dd>{s.resumeCount}</dd>
          <dt>Retries</dt><dd>{s.retryCount}</dd>
          <dt>Launch arguments</dt><dd>{(s.adapterArgs && s.adapterArgs.length) ? s.adapterArgs.join(" ") : <span style="color:var(--text-faint)">none (provider defaults)</span>}</dd>
          <dt>Last error</dt><dd style={s.lastError ? "color:var(--danger)" : ""}>{s.lastError ?? "—"}</dd>
        </dl>
      </div>

      <div class="actions" style="margin:14px 0">
        <button class="btn" disabled={TERMINAL.has(s.state) || s.state === "PAUSED"} onClick={() => void doAct("pause")}>Pause</button>
        <button class="btn primary" disabled={TERMINAL.has(s.state)} onClick={() => void doAct("resume")}>Resume now</button>
        <button class="btn danger" disabled={TERMINAL.has(s.state)} onClick={() => void doAct("cancel")}>Cancel</button>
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
  const [workspace, setWorkspace] = useState("");
  const [prompt, setPrompt] = useState("");
  const [args, setArgs] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => { void api.providers().then(r => setProviders(r.providers.filter(p => p.installed || p.enabled === false))); }, []);
  const selected = providers.find(p => p.provider === provider);

  const launch = async () => {
    setBusy(true);
    try {
      const adapterArgs = args.split(/\s+/).filter(Boolean);
      const r = await api.launch({ provider, workspace, prompt: prompt.trim() || undefined, adapterArgs: adapterArgs.length ? adapterArgs : undefined });
      props.setBanner({ kind: "ok", text: `session ${r.sessionId.slice(0, 8)} launched — ${r.detail ?? ""}` });
      props.nav("session", r.sessionId);
    } catch (e) {
      props.setBanner({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    }
    setBusy(false);
  };

  return (
    <div class="page">
      <h1>Launch a supervised session</h1>
      <p class="sub">Launches a HEADLESS coding agent supervised by the background daemon — it survives terminal closes and continues after quota resets. For an interactive TUI in your own terminal, run <span class="mono">limitless run --provider &lt;p&gt; -- &lt;args…&gt;</span> — the daemon supervises it just the same.</p>
      <div class="card">
        <div class="row">
          <label class="field"><span>Provider</span>
            <select value={provider} onInput={e => setProvider((e.target as HTMLSelectElement).value)}>
              {providers.map(p => <option key={p.provider} value={p.provider} disabled={p.enabled === false || p.installed === false}>
                {p.displayName}{p.installed === false ? " — not installed" : p.version ? ` — v${p.version}` : ""}
              </option>)}
            </select>
          </label>
          <label class="field"><span>Project directory (workspace)</span>
            <input type="text" value={workspace} placeholder="C:\Users\you\projects\my-app"
              onInput={e => setWorkspace((e.target as HTMLInputElement).value)} />
          </label>
        </div>
        <label class="field"><span>Initial task prompt</span>
          <textarea rows={3} value={prompt} placeholder="e.g. Refactor the auth module and add tests"
            onInput={e => setPrompt((e.target as HTMLTextAreaElement).value)} />
        </label>
        <label class="field"><span>Provider arguments (advanced — forwarded EXACTLY, separately)</span>
          <input type="text" class="mono" value={args} placeholder="--yolo   or   --model gpt-5.2 --search"
            onInput={e => setArgs((e.target as HTMLInputElement).value)} />
          <div class="hint">Every token here is passed verbatim to the provider after a <span class="mono">--</span> separator — unknown flags are never dropped or reinterpreted. <b style="color:var(--warn)">--yolo bypasses provider approvals & sandboxing</b> — only use it deliberately in an isolated environment.</div>
        </label>
        <div class="actions">
          <button class="btn primary" disabled={busy || !provider || !workspace.trim()} onClick={() => void launch()}>
            {busy ? "Launching…" : "Launch supervised session"}
          </button>
          <span class="hint">Auto-resume follows the configured preference (Settings).</span>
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
