import { render } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import { api, subscribe, type Health, type SessionRecord } from "./api";
import { UIContext, projectName, providerName, stateLabel, type ConfirmOptions, type NotifyKind, type UIControls } from "./shared";
import { useTheme, type Theme } from "./theme";
import { Overview } from "./pages/Overview.tsx";
import { Sessions } from "./pages/Sessions.tsx";
import { SessionDetail } from "./pages/SessionDetail.tsx";
import { Launcher } from "./pages/Launcher.tsx";
import { Providers } from "./pages/Providers.tsx";
import { Activity } from "./pages/Activity.tsx";
import { Diagnostics } from "./pages/Diagnostics.tsx";
import { Settings } from "./pages/Settings.tsx";
import { CommandPalette, type PaletteEntry } from "./palette.tsx";
import { ShortcutsSheet } from "./shortcuts.tsx";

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
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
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
    // SSE only reports writes made inside the daemon. A session launched from a
    // native terminal is written by its own supervisor process, so quota state
    // changes never raise a daemon event. Reconcile on a slow timer as well;
    // SSE still makes daemon-side changes instant.
    const reconcile = setInterval(refresh, 5_000);
    return () => { off(); clearInterval(reconcile); window.removeEventListener("hashchange", onHash); };
  }, [refresh]);

  const nav = useCallback<Nav>((page, id) => {
    const next = page === "session" && id ? `#session/${encodeURIComponent(id)}` : `#${page}`;
    if (location.hash !== next) location.hash = next;
    setRoute(routeFromHash());
    mainRef.current?.scrollTo({ top: 0 });
    window.scrollTo({ top: 0 });
    mainRef.current?.focus({ preventScroll: true });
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
  usePageMotion(mainRef, `${route.page}:${route.sessionId ?? ""}`);

  const changeTheme = (next: Theme) => {
    setTheme(next);
    void api.patchSettings({ ui: { theme: next } }).catch(() => { /* local preference still applies */ });
  };

  const paletteEntries = useMemo<PaletteEntry[]>(() => {
    const pages = NAV_ITEMS.map(item => ({
      id: `page:${item.page}`,
      group: "Pages",
      label: item.label,
      meta: `Alt ${item.key}`,
      run: () => nav(item.page),
    }));
    const recent = sessions
      .filter(session => !session.archivedAtMs)
      .slice()
      .sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0))
      .slice(0, 8)
      .map(session => ({
        id: `session:${session.id}`,
        group: "Sessions",
        label: session.displayName || projectName(session.workspace),
        meta: `${providerName(session.provider)} · ${stateLabel(session.state)}`,
        keywords: `${session.workspace} ${session.id}`,
        run: () => nav("session", session.id),
      }));
    const actions: PaletteEntry[] = [
      {
        id: "action:refresh",
        group: "Actions",
        label: "Refresh data",
        run: () => { refresh(); notify("ok", "Data refreshed."); },
      },
      {
        id: "action:theme",
        group: "Actions",
        label: theme === "dark" ? "Switch to light theme" : "Switch to dark theme",
        run: () => changeTheme(theme === "dark" ? "light" : "dark"),
      },
      {
        id: "action:shortcuts",
        group: "Actions",
        label: "Show keyboard shortcuts",
        keywords: "keys help",
        run: () => setHelpOpen(true),
      },
    ];
    return [...pages, ...recent, ...actions];
  }, [sessions, nav, refresh, theme, notify]);

  useEffect(() => {
    const isTyping = (target: EventTarget | null) => {
      const element = target as HTMLElement | null;
      if (!element) return false;
      const tag = element.tagName;
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || element.isContentEditable;
    };
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen(open => !open);
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey) {
        const page = ALT_SHORTCUTS.find(s => s.key === e.key)?.page;
        if (page) { e.preventDefault(); nav(page); }
        return;
      }
      if (isTyping(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "?" || (e.key === "/" && !paletteOpen)) {
        e.preventDefault();
        if (e.key === "?") setHelpOpen(true);
        else setPaletteOpen(true);
      }
    };
    const onShortcuts = () => setHelpOpen(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("limitless:shortcuts", onShortcuts);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("limitless:shortcuts", onShortcuts);
    };
  }, [nav, paletteOpen]);

  return (
    <UIContext.Provider value={controls}>
      <a class="skip-link" href="#main" onClick={e => {
        // Do not change location.hash: the app routes on the hash.
        e.preventDefault();
        mainRef.current?.scrollIntoView({ block: "start" });
        mainRef.current?.focus({ preventScroll: true });
      }}>Skip to content</a>
      <aside class="sidebar">
        <button class="brand" onClick={() => nav("overview")} aria-label="Limitless Resume overview">
          <span class="brand-mark" aria-hidden="true">LR</span>
          <span class="brand-type"><b>Limitless</b><small>Resume</small></span>
        </button>

        <nav class="nav-group" aria-label="Main">
          {NAV_ITEMS.map(item => (
            <NavItem key={item.page} page={item.page} current={route.page} nav={nav} label={item.label} icon={item.icon} />
          ))}
        </nav>

        <button class="palette-trigger" onClick={() => setPaletteOpen(true)} title="Command palette (Ctrl+K)">
          <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5 14 14" /></svg>
          <span>Jump to…</span>
          <kbd class="kbd">Ctrl K</kbd>
        </button>

        <div class="sidebar-spacer" />
        <div class="theme-switch" role="group" aria-label="Color theme">
          <button class={theme === "dark" ? "active" : ""} aria-pressed={theme === "dark"} onClick={() => changeTheme("dark")} title="Dark theme">Dark</button>
          <button class={theme === "light" ? "active" : ""} aria-pressed={theme === "light"} onClick={() => changeTheme("light")} title="Light theme">Light</button>
        </div>

        <div class={"connection " + (live ? "live" : "offline")} aria-label={live ? "Connected to the daemon" : "Reconnecting to the daemon"} title={health ? `${health.statePath}\n${health.configPath}` : undefined}>
          <span class="pulse" />
          <span>
            <b>{live ? "Connected" : "Reconnecting"}</b>
            {health && <small>v{health.version ?? "?"}</small>}
          </span>
          {health && !health.db.ok && <span class="db-bad" title={health.db.detail}>Database degraded</span>}
        </div>
      </aside>

      <main id="main" ref={mainRef} tabIndex={-1}>
        <div class="topbar">
          <div class="topbar-tools">
            <span class={"policy-state " + (health?.supervision.manualOnly ? "manual" : health?.supervision.autoResume ? "auto" : "manual")}>
              {health?.supervision.manualOnly ? "Manual only" : health?.supervision.autoResume ? "Auto recovery on" : "Recovery manual"}
            </span>
            <button class="btn sm" onClick={refresh}>Refresh</button>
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
          {route.page === "settings" && <Settings theme={theme} setTheme={changeTheme} nav={nav} />}
        </div>
      </main>

      <div class="toast-stack" aria-live="polite" aria-atomic="false">
        {toasts.map(t => (
          <div class={"toast toast-" + t.kind} role={t.kind === "err" ? "alert" : "status"} key={t.id}>
            <span>{t.text}</span>
            <button class="link-btn" onClick={() => setToasts(current => current.filter(x => x.id !== t.id))}>Dismiss</button>
          </div>
        ))}
      </div>

      {paletteOpen && <CommandPalette entries={paletteEntries} close={() => setPaletteOpen(false)} />}
      {helpOpen && <ShortcutsSheet close={() => setHelpOpen(false)} />}

      {confirmState && (
        <ConfirmDialog
          options={confirmState.options}
          close={ok => { confirmState.resolve(ok); setConfirmState(null); }}
        />
      )}
    </UIContext.Provider>
  );
}

const NAV_ITEMS: Array<{ page: Page; label: string; icon: keyof typeof NAV_ICONS; key: string }> = [
  { page: "overview", label: "Overview", icon: "overview", key: "1" },
  { page: "sessions", label: "Sessions", icon: "sessions", key: "2" },
  { page: "launcher", label: "New session", icon: "launcher", key: "3" },
  { page: "providers", label: "Providers", icon: "providers", key: "4" },
  { page: "activity", label: "Activity", icon: "activity", key: "5" },
  { page: "diagnostics", label: "Diagnostics", icon: "diagnostics", key: "6" },
  { page: "settings", label: "Settings", icon: "settings", key: "7" },
];

/** Alt+1..7 opens the matching sidebar page (also shown in the item tooltip). */
const ALT_SHORTCUTS = NAV_ITEMS.map(item => ({ key: item.key, page: item.page }));

const NAV_ICONS: Record<string, ComponentChildren> = {
  overview: <><rect x="2" y="2" width="5" height="5" /><rect x="9" y="2" width="5" height="5" /><rect x="2" y="9" width="5" height="5" /><rect x="9" y="9" width="5" height="5" /></>,
  sessions: <><path d="M2 4h12M2 8h12M2 12h8" /></>,
  launcher: <><rect x="2" y="2" width="12" height="12" /><path d="M8 5.5v5M5.5 8h5" /></>,
  providers: <><rect x="4" y="4" width="8" height="8" rx="1" /><path d="M6 1.5v2.5M10 1.5v2.5M6 12v2.5M10 12v2.5M1.5 6h2.5M1.5 10h2.5M12 6h2.5M12 10h2.5" /></>,
  activity: <><path d="M1 8h3l2-4.5 3 9 2-4.5h4" /></>,
  diagnostics: <><rect x="3" y="2" width="10" height="12" rx="1.5" /><path d="M5.5 6h5M5.5 9h5M5.5 12h3" /></>,
  settings: <><path d="M2 5h4M9 5h5M2 11h7M12 11h2" /><circle cx="7.5" cy="5" r="1.6" /><circle cx="10.5" cy="11" r="1.6" /></>,
};

function NavItem(props: { page: Page; current: Page; nav: Nav; label: string; icon: keyof typeof NAV_ICONS }) {
  const shortcut = NAV_ITEMS.find(item => item.page === props.page)?.key;
  const hint = shortcut ? `${props.label} (Alt+${shortcut})` : props.label;
  return (
    <button class={"nav-item" + (props.current === props.page ? " active" : "")} aria-current={props.current === props.page ? "page" : undefined} aria-label={props.label} title={hint} onClick={() => props.nav(props.page)}>
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true">{NAV_ICONS[props.icon]}</svg>
      <span>{props.label}</span>
    </button>
  );
}

function ConfirmDialog(props: { options: ConfirmOptions; close: (ok: boolean) => void }) {
  const primary = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  // Keep the latest callback without re-running the mount effect. The app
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

/**
 * Route-scoped motion: scroll reveals for [data-reveal] blocks and one small
 * parallax value for the lead-session dial. Blocks already in view show at
 * once (only blocks below the fold animate in). It turns itself off under the
 * reduced-motion preference.
 */
function usePageMotion(mainRef: { current: HTMLElement | null }, routeKey: string): void {
  useEffect(() => {
    const main = mainRef.current;
    if (!main) return;
    const root = document.documentElement;
    if (globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true) {
      root.classList.remove("motion");
      return;
    }
    const reveal = (el: Element) => el.classList.add("is-visible");
    const inView = (el: Element) => el.getBoundingClientRect().top < (window.innerHeight || 800) * 0.94;
    let io: IntersectionObserver | undefined;
    if ("IntersectionObserver" in globalThis) {
      io = new IntersectionObserver(entries => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          reveal(entry.target);
          io!.unobserve(entry.target);
        }
      }, { rootMargin: "0px 0px -8% 0px", threshold: 0.08 });
    }
    const seen = new WeakSet<Element>();
    const adopt = (el: Element) => {
      if (seen.has(el)) return;
      seen.add(el);
      if (!io || inView(el)) reveal(el);
      else io.observe(el);
    };
    const scan = () => { for (const el of main.querySelectorAll("[data-reveal]")) adopt(el); };
    // Mark above-the-fold blocks before hiding anything, so they never flash.
    scan();
    root.classList.add("motion");
    const mo = new MutationObserver(scan);
    mo.observe(main, { childList: true, subtree: true });

    let raf = 0;
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        main.style.setProperty("--parallax", String(Math.min(24, Math.max(0, (main.scrollTop || window.scrollY) * 0.05))));
      });
    };
    main.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => {
      io?.disconnect();
      mo.disconnect();
      main.removeEventListener("scroll", onScroll);
      window.removeEventListener("scroll", onScroll);
      if (raf) cancelAnimationFrame(raf);
      main.style.removeProperty("--parallax");
    };
  }, [routeKey, mainRef]);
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
