import { render } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { api, subscribe, type Health, type SessionRecord } from "./api";
import { Icon, Kbd, UIContext, type ConfirmOptions, type NotifyKind, type UIControls } from "./shared";
import { useTheme, type Theme } from "./theme";
import { Overview } from "./pages/Overview.tsx";
import { SessionDetail } from "./pages/SessionDetail.tsx";
import { Launcher } from "./pages/Launcher.tsx";
import { Providers } from "./pages/Providers.tsx";
import { Settings } from "./pages/Settings.tsx";

export type Page = "overview" | "session" | "launcher" | "settings" | "providers";
export interface AppRoute { page: Page; sessionId?: string }
export type Nav = (page: Page, id?: string) => void;

function routeFromHash(): AppRoute {
  const hash = location.hash.replace(/^#/, "");
  const [page, id] = hash.split("/");
  if (page === "session" && id) return { page: "session", sessionId: decodeURIComponent(id) };
  if (page === "launcher" || page === "settings" || page === "providers") return { page };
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
      const map: Record<string, Page> = { "1": "overview", "2": "launcher", "3": "providers", "4": "settings" };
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
          <NavItem page="launcher" current={route.page} nav={nav} icon="plus" label="New session" shortcut="2" />
        </div>
        <div class="nav-group">
          <div class="nav-label">Configure</div>
          <NavItem page="providers" current={route.page} nav={nav} icon="providers" label="Providers" shortcut="3" />
          <NavItem page="settings" current={route.page} nav={nav} icon="settings" label="Settings" shortcut="4" />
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
        <div class="page-shell">
          {route.page === "overview" && <Overview sessions={sessions} sessionsReady={sessionsReady} health={health} now={now} nav={nav} />}
          {route.page === "session" && <SessionDetail id={route.sessionId!} now={now} nav={nav} onChange={refresh} />}
          {route.page === "launcher" && <Launcher sessions={sessions} nav={nav} />}
          {route.page === "providers" && <Providers />}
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
  useEffect(() => {
    primary.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") props.close(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props]);

  return (
    <div class="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) props.close(false); }}>
      <div class="modal" role="dialog" aria-modal="true" aria-labelledby="confirm-title">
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

function useNow(intervalMs: number): number {
  const [current, setCurrent] = useState(Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setCurrent(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return current;
}

render(<App />, document.getElementById("app")!);
