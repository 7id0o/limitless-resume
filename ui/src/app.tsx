import { render } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { api, subscribe, type Health, type SessionRecord } from "./api";
import { Icon, Kbd, UIContext, type ConfirmOptions, type NotifyKind, type UIControls } from "./shared";
import { useTheme, type Theme } from "./theme";
import { Overview } from "./pages/Overview.tsx";
import { Sessions } from "./pages/Sessions.tsx";
import { SessionDetail } from "./pages/SessionDetail.tsx";
import { Launcher } from "./pages/Launcher.tsx";
import { Providers } from "./pages/Providers.tsx";
import { Activity } from "./pages/Activity.tsx";
import { Diagnostics } from "./pages/Diagnostics.tsx";
import { Settings } from "./pages/Settings.tsx";

export type Page = "overview" | "sessions" | "session" | "launcher" | "providers" | "activity" | "diagnostics" | "settings";
export interface AppRoute { page: Page; sessionId?: string }
export type Nav = (page: Page, id?: string) => void;

function routeFromHash(): AppRoute {
  const hash = location.hash.replace(/^#/, "");
  const [page, id] = hash.split("/");
  if (page === "session" && id) return { page: "session", sessionId: decodeURIComponent(id) };
  if (page === "overview" || page === "sessions" || page === "launcher" || page === "settings" || page === "providers" || page === "activity" || page === "diagnostics") return { page };
  return { page: "overview" };
}

interface ToastItem { id: number; kind: NotifyKind; text: string }
interface ConfirmState { options: ConfirmOptions; resolve: (ok: boolean) => void }

function App() {
  const [route, setRoute] = useState<AppRoute>(routeFromHash);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [sessionsReady, setSessionsReady] = useState(false);
  const [health, setHealth] = useState<Health>();
  const [live, setLive] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const [theme, setTheme] = useTheme();
  const toastId = useRef(0);
  const now = useNow(1000);

  const refresh = useCallback(() => {
    void api.sessions().then(r => { setSessions(r.sessions); setSessionsReady(true); }).catch(() => { /* SSE remains the liveness signal */ });
    void api.health().then(setHealth).catch(() => { /* offline */ });
  }, []);

  useEffect(() => {
    refresh();
    const off = subscribe(name => { if (name === "sessions-changed" || name === "settings-changed") refresh(); }, setLive);
    const onHash = () => setRoute(routeFromHash());
    window.addEventListener("hashchange", onHash);
    // SSE only reports writes made INSIDE the daemon. A session launched from a
    // native terminal is written by its own supervisor process (the primary
    // workflow), so quota state changes never raise a daemon event. Reconcile on
    // a slow timer as well; SSE still makes daemon-side changes instant.
    const reconcile = setInterval(refresh, 5_000);
    return () => { off(); clearInterval(reconcile); window.removeEventListener("hashchange", onHash); };
  }, [refresh]);

  const nav = useCallback<Nav>((page, id) => {
    const next = page === "session" && id ? `#session/${encodeURIComponent(id)}` : `#${page}`;
    if (location.hash !== next) location.hash = next;
    setRoute(routeFromHash());
    mainRef.current?.scrollTo({ top: 0 });
  }, []);

  const notify = useCallback((kind: NotifyKind, text: string) => {
    const id = ++toastId.current;
    setToasts(current => [...current.slice(-2), { id, kind, text }]);
    window.setTimeout(() => setToasts(current => current.filter(t => t.id !== id)), kind === "err" ? 8000 : 5000);
  }, []);

  const confirm = useCallback((options: ConfirmOptions) => new Promise<boolean>(resolve => {
    setConfirmState({ options, resolve });
  }), []);

  const controls = useMemo<UIControls>(() => ({ notify, confirm }), [notify, confirm]);
  const mainRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      const map: Record<string, Page> = { "1": "overview", "2": "sessions", "3": "launcher", "4": "providers", "5": "activity", "6": "diagnostics", "7": "settings" };
      const page = map[e.key];
      if (page) { e.preventDefault(); nav(page); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [nav]);

  const changeTheme = (next: Theme) => {
    setTheme(next);
    void api.patchSettings({ ui: { theme: next } }).catch(() => { /* local preference still applies */ });
  };

  return (
    <UIContext.Provider value={controls}>
      <a class="skip-link" href="#main">Skip to content</a>
      <aside class="sidebar">
        <button class="brand" onClick={() => nav("overview")} aria-label="Limitless Resume overview">
          <span class="brand-mark" aria-hidden="true">∞</span>
          <span class="brand-type"><b>LIMITLESS</b><span>RESUME</span></span>
        </button>

        <div class="nav-group">
          <div class="nav-label">Monitor</div>
          <NavItem page="overview" current={route.page} nav={nav} icon="overview" label="Overview" shortcut="1" />
          <NavItem page="sessions" current={route.page} nav={nav} icon="sessions" label="Sessions" shortcut="2" />
          <NavItem page="launcher" current={route.page} nav={nav} icon="plus" label="Launch agent" shortcut="3" />
        </div>
        <div class="nav-group">
          <div class="nav-label">Control plane</div>
          <NavItem page="providers" current={route.page} nav={nav} icon="providers" label="Providers" shortcut="4" />
          <NavItem page="activity" current={route.page} nav={nav} icon="activity" label="Activity" shortcut="5" />
          <NavItem page="diagnostics" current={route.page} nav={nav} icon="diagnostics" label="Diagnostics" shortcut="6" />
        </div>
        <div class="nav-group">
          <div class="nav-label">Preferences</div>
          <NavItem page="settings" current={route.page} nav={nav} icon="settings" label="Settings" shortcut="7" />
        </div>

        <div class="sidebar-spacer" />
        <div class="theme-switch" role="group" aria-label="Color theme">
          <button class={theme === "dark" ? "active" : ""} aria-pressed={theme === "dark"} onClick={() => changeTheme("dark")} title="Dark theme">
            <Icon name="moon" size={14} /><span>Dark</span>
          </button>
          <button class={theme === "light" ? "active" : ""} aria-pressed={theme === "light"} onClick={() => changeTheme("light")} title="Light theme">
            <Icon name="sun" size={14} /><span>Light</span>
          </button>
        </div>

        <div class={"connection " + (live ? "live" : "offline")} title={health ? `${health.statePath}\n${health.configPath}` : undefined}>
          <span class="pulse" />
          <span>
            <b>{live ? "Daemon connected" : "Reconnecting"}</b>
            {health && <small>pid {health.daemonPid} · v{health.version ?? "?"}</small>}
          </span>
          {health && <span class={health.db.ok ? "db-ok" : "db-bad"} title={health.db.detail}>{health.db.ok ? <Icon name="database" size={13} /> : <Icon name="alert" size={13} />}</span>}
        </div>
      </aside>

      <main id="main" ref={mainRef} tabIndex={-1}>
        <div class="topbar">
          <div class="topbar-path"><span>LIMITLESS</span><span class="sep">/</span><b>{pageLabel(route.page)}</b></div>
          <div class="topbar-tools">
            <span class={"policy-pill " + (health?.supervision.manualOnly ? "manual" : health?.supervision.autoResume ? "auto" : "manual")}>
              <span class="pulse" />{health?.supervision.manualOnly ? "Manual only" : health?.supervision.autoResume ? "Auto recovery" : "Recovery manual"}
            </span>
            {health?.supervisor && (
              <span
                class={"policy-pill " + (health.supervisor.guardian.running ? "auto" : "manual")}
                title={health.supervisor.guardian.running
                  ? `Crash guardian pid ${health.supervisor.guardian.pid}. ${health.supervisor.guardian.detail ?? "It restarts the daemon only after an unexpected exit."}`
                  : health.supervisor.guardian.installed
                    ? `Login protection is enabled but inactive. ${health.supervisor.guardian.detail ?? ""}`
                    : "Crash guardian is not installed. Enable it in Settings to recover automatically after a crash or Windows restart."}
              >
                <Icon name="shield" size={12} />{health.supervisor.guardian.running ? "Crash guard" : health.supervisor.guardian.installed ? "Guard offline" : "Guard off"}
              </span>
            )}
            <span class="topbar-clock">{new Date(now).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
            <button class="icon-btn" aria-label="Refresh data" title="Refresh data" onClick={refresh}><Icon name="refresh" size={15} /></button>
          </div>
        </div>
        <div class="page-shell">
          {route.page === "overview" && <Overview sessions={sessions} sessionsReady={sessionsReady} health={health} now={now} nav={nav} />}
          {route.page === "sessions" && <Sessions sessions={sessions} now={now} nav={nav} />}
          {route.page === "session" && <SessionDetail id={route.sessionId!} now={now} nav={nav} onChange={refresh} />}
          {route.page === "launcher" && <Launcher sessions={sessions} nav={nav} />}
          {route.page === "providers" && <Providers />}
          {route.page === "activity" && <Activity nav={nav} />}
          {route.page === "diagnostics" && <Diagnostics nav={nav} />}
          {route.page === "settings" && <Settings theme={theme} setTheme={changeTheme} />}
        </div>
      </main>

      <div class="toast-stack" aria-live="polite" aria-atomic="false">
        {toasts.map(t => (
          <div class={"toast toast-" + t.kind} role={t.kind === "err" ? "alert" : "status"} key={t.id}>
            <Icon name={t.kind === "ok" ? "check" : t.kind === "err" ? "alert" : "spark"} size={15} />
            <span>{t.text}</span>
            <button aria-label="Dismiss notification" onClick={() => setToasts(current => current.filter(x => x.id !== t.id))}><Icon name="x" size={13} /></button>
          </div>
        ))}
      </div>

      {confirmState && (
        <ConfirmDialog
          options={confirmState.options}
          close={ok => { confirmState.resolve(ok); setConfirmState(null); }}
        />
      )}
    </UIContext.Provider>
  );
}

function NavItem(props: { page: Page; current: Page; nav: Nav; icon: Parameters<typeof Icon>[0]["name"]; label: string; shortcut: string }) {
  return (
    <button class={"nav-item" + (props.current === props.page ? " active" : "")} aria-current={props.current === props.page ? "page" : undefined} onClick={() => props.nav(props.page)}>
      <Icon name={props.icon} size={16} />
      <span>{props.label}</span>
      <Kbd>Alt {props.shortcut}</Kbd>
    </button>
  );
}

function ConfirmDialog(props: { options: ConfirmOptions; close: (ok: boolean) => void }) {
  const primary = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  // Keep the latest callback without re-running the mount effect. App's clock
  // re-renders every second; depending on the inline `close` prop would steal
  // focus back to the primary action and break keyboard navigation.
  const closeRef = useRef(props.close);
  closeRef.current = props.close;

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    primary.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeRef.current(false);
        return;
      }
      if (e.key !== "Tab") return;
      const root = dialog.current;
      if (!root) return;
      const focusable = Array.from(root.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ));
      if (focusable.length === 0) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      if (!root.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
        return;
      }
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (previous?.isConnected) previous.focus();
    };
  }, []);

  return (
    <div class="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) props.close(false); }}>
      <div ref={dialog} class="modal" role="dialog" aria-modal="true" aria-labelledby="confirm-title">
        <div class={"modal-icon " + (props.options.danger ? "danger" : "")}><Icon name={props.options.danger ? "alert" : "shield"} size={18} /></div>
        <h2 id="confirm-title">{props.options.title}</h2>
        <div class="modal-body">{props.options.body}</div>
        <div class="modal-actions">
          <button class="btn" onClick={() => props.close(false)}>Go back</button>
          <button ref={primary} class={"btn " + (props.options.danger ? "danger-solid" : "primary")} onClick={() => props.close(true)}>
            {props.options.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

function pageLabel(page: Page): string {
  return ({ overview: "Overview", sessions: "Sessions", session: "Session detail", launcher: "Launch agent", providers: "Providers", activity: "Activity", diagnostics: "Diagnostics", settings: "Settings" } as Record<Page, string>)[page];
}

function useNow(intervalMs: number): number {
  const [current, setCurrent] = useState(Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setCurrent(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return current;
}

render(<App />, document.getElementById("app")!);
