import { createContext } from "preact";
import { useContext } from "preact/hooks";
import type { ComponentChildren, JSX } from "preact";

/* ------------------------------------------------------------------ icons */

export type IconName =
  | "overview" | "plus" | "providers" | "settings" | "search" | "sun" | "moon"
  | "terminal" | "folder" | "copy" | "archive" | "pause" | "play" | "stop"
  | "clock" | "activity" | "check" | "alert" | "chevron" | "external" | "x"
  | "spark" | "database" | "shield" | "refresh" | "arrow-left" | "keyboard"
  | "sessions" | "diagnostics" | "download";

const PATHS: Record<IconName, JSX.Element> = {
  overview: <><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></>,
  plus: <><path d="M12 5v14M5 12h14" /></>,
  providers: <><path d="M12 3 3 7.5l9 4.5 9-4.5L12 3Z" /><path d="m3 12 9 4.5 9-4.5M3 16.5 12 21l9-4.5" /></>,
  settings: <><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06-2.83 2.83-.06-.06A1.7 1.7 0 0 0 15 19.4a1.7 1.7 0 0 0-1 .6 1.7 1.7 0 0 0-.4 1.1V21h-4v-.1A1.7 1.7 0 0 0 8.6 19.4a1.7 1.7 0 0 0-1.87.34l-.06.06-2.83-2.83.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-.6-1 1.7 1.7 0 0 0-1.1-.4H3v-4h.1A1.7 1.7 0 0 0 4.6 8.6a1.7 1.7 0 0 0-.34-1.87l-.06-.06 2.83-2.83.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-.6 1.7 1.7 0 0 0 .4-1.1V3h4v.1A1.7 1.7 0 0 0 15.4 4.6a1.7 1.7 0 0 0 1.87-.34l.06-.06 2.83 2.83-.06.06A1.7 1.7 0 0 0 19.4 9c.12.37.33.7.6 1 .3.27.7.4 1.1.4h.1v4h-.1a1.7 1.7 0 0 0-1.7.6Z" /></>,
  search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" /></>,
  sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.42 1.42M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.42-1.42M17.66 6.34l1.41-1.41" /></>,
  moon: <path d="M21 12.8A8.5 8.5 0 1 1 11.2 3a6.6 6.6 0 0 0 9.8 9.8Z" />,
  terminal: <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="m7 9 3 3-3 3M13 15h4" /></>,
  folder: <path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />,
  copy: <><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" /></>,
  archive: <><rect x="3" y="4" width="18" height="5" rx="1" /><path d="M5 9v9a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9M10 13h4" /></>,
  pause: <><path d="M9 5v14M15 5v14" /></>,
  play: <path d="m8 5 11 7-11 7V5Z" />,
  stop: <rect x="5" y="5" width="14" height="14" rx="2" />,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
  activity: <path d="M3 12h4l2.5-7 5 14 2.5-7h4" />,
  check: <path d="m5 12 4 4L19 6" />,
  alert: <><path d="M12 3 2.5 20h19L12 3Z" /><path d="M12 9v5M12 17.5v.01" /></>,
  chevron: <path d="m9 6 6 6-6 6" />,
  external: <><path d="M14 4h6v6M20 4l-9 9" /><path d="M18 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5" /></>,
  x: <path d="M6 6l12 12M18 6 6 18" />,
  spark: <><path d="m12 3 1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3Z" /><path d="m19 16 .8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16Z" /></>,
  database: <><ellipse cx="12" cy="5" rx="8" ry="3" /><path d="M4 5v6c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 11v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6" /></>,
  shield: <><path d="M12 3 4 6v5c0 5 3.4 8.4 8 10 4.6-1.6 8-5 8-10V6l-8-3Z" /><path d="m9 12 2 2 4-4" /></>,
  refresh: <><path d="M20 11a8 8 0 1 0-2.3 6.7" /><path d="M20 4v7h-7" /></>,
  "arrow-left": <path d="M19 12H5m6-7-7 7 7 7" />,
  keyboard: <><rect x="2" y="5" width="20" height="14" rx="2" /><path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 13h.01M10 13h.01M14 13h.01M18 13h.01M8 16h8" /></>,
  sessions: <><rect x="3" y="4" width="18" height="5" rx="1.5" /><rect x="3" y="12" width="18" height="8" rx="1.5" /><path d="M7 6.5h.01M7 16h.01M11 16h6" /></>,
  diagnostics: <><path d="M3 12h3l2-6 3 12 3-9 2 3h5" /><circle cx="19" cy="5" r="1.5" /></>,
  download: <><path d="M12 3v12m0 0 4-4m-4 4-4-4" /><path d="M4 19h16" /></>,
};

export function Icon(props: { name: IconName; size?: number; class?: string }) {
  return (
    <svg class={"icon " + (props.class ?? "")} width={props.size ?? 16} height={props.size ?? 16}
      viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
      stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      {PATHS[props.name]}
    </svg>
  );
}

/* --------------------------------------------------------------- chrome */

export function PageHeader(props: { eyebrow?: string; title: string; subtitle?: ComponentChildren; actions?: ComponentChildren }) {
  return (
    <header class="page-head">
      <div>
        {props.eyebrow && <div class="eyebrow">{props.eyebrow}</div>}
        <h1>{props.title}</h1>
        {props.subtitle && <p class="sub">{props.subtitle}</p>}
      </div>
      {props.actions && <div class="page-actions">{props.actions}</div>}
    </header>
  );
}

/**
 * Orbit mark used by empty states: an infinity path inside two drifting rings.
 * It is drawn with the same stroke weight as the icon set, so it reads as part
 * of the product rather than as decoration.
 */
function OrbitArt() {
  return (
    <svg width="34" height="34" viewBox="0 0 40 40" fill="none" stroke="currentColor"
      stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <ellipse cx="20" cy="20" rx="17" ry="9.5" opacity="0.28" transform="rotate(-24 20 20)" />
      <ellipse cx="20" cy="20" rx="17" ry="9.5" opacity="0.16" transform="rotate(38 20 20)" />
      <path d="M13.4 20c0-2.3 1.5-4 3.4-4 2.6 0 4.6 8 6.9 8 1.9 0 3.3-1.7 3.3-4s-1.4-4-3.3-4c-2.3 0-4.3 8-6.9 8-1.9 0-3.4-1.7-3.4-4Z" />
      <circle cx="33.6" cy="12.4" r="1.6" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function EmptyState(props: { icon?: IconName; title: string; children?: ComponentChildren; action?: ComponentChildren }) {
  return (
    <div class="empty-state">
      <div class="empty-icon"><OrbitArt /></div>
      <b>{props.title}</b>
      {props.children && <div class="empty-copy">{props.children}</div>}
      {props.action}
    </div>
  );
}

export function Kbd(props: { children: ComponentChildren }) {
  return <kbd>{props.children}</kbd>;
}

/* ------------------------------------------------------------- feedback */

export type NotifyKind = "ok" | "err" | "info";
export interface ConfirmOptions {
  title: string;
  body: ComponentChildren;
  confirmLabel: string;
  danger?: boolean;
}
export interface UIControls {
  notify: (kind: NotifyKind, text: string) => void;
  confirm: (options: ConfirmOptions) => Promise<boolean>;
}

export const UIContext = createContext<UIControls>({
  notify: () => {},
  confirm: async () => false,
});
export const useUI = () => useContext(UIContext);

export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  document.execCommand("copy");
  ta.remove();
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/* --------------------------------------------------------------- badges */

const STATE_LABEL: Record<string, string> = {
  INITIALIZING: "Starting",
  RUNNING: "Running",
  RESUMING: "Resuming",
  WAITING_FOR_RESET: "Quota wait",
  WAITING_FOR_USER: "Needs you",
  PAUSED: "Stopped",
  COMPLETED: "Completed",
  FAILED: "Failed",
  CANCELLED: "Cancelled",
  CHECKING_AVAILABILITY: "Checking",
  RATE_LIMITED: "Rate limited",
};

export function stateLabel(state: string): string {
  return STATE_LABEL[state] ?? state;
}

export function StateBadge(props: { state: string }) {
  return <span class={"badge state-" + props.state}>{stateLabel(props.state)}</span>;
}

export function ReadinessBadge(props: { readiness?: string; label?: string }) {
  const readiness = props.readiness ?? "needs-action";
  return <span class={"readiness readiness-" + readiness}>{props.label ?? readinessLabel(readiness)}</span>;
}

export function readinessLabel(readiness: string): string {
  return ({
    "agent-running": "Agent running",
    "waiting-original-tui": "Waiting for original TUI",
    "quota-wait": "Quota wait",
    "needs-action": "Needs action",
    armed: "Recovery armed",
    terminal: "History",
  } as Record<string, string>)[readiness] ?? readiness;
}

export function projectName(path: string): string {
  const clean = path.replace(/[\\/]+$/, "");
  return clean.split(/[\\/]/).pop() || clean;
}

export function providerName(id: string, display?: string): string {
  return display ?? ({ codex: "Codex", claude: "Claude Code", gemini: "Gemini", opencode: "OpenCode", cursor: "Cursor", copilot: "Copilot" } as Record<string, string>)[id] ?? id;
}

export function providerGlyph(id: string): string {
  return ({ codex: "CX", claude: "CL", gemini: "GM", opencode: "OC", cursor: "CU", copilot: "CP" } as Record<string, string>)[id] ?? id.slice(0, 2).toUpperCase();
}

export function modelFromArgs(args?: string[]): string | undefined {
  if (!args) return undefined;
  const eq = args.find(a => a.startsWith("--model="));
  if (eq) return eq.slice(8);
  const i = args.indexOf("--model");
  return i >= 0 ? args[i + 1] : undefined;
}

export function isBypassFlag(arg: string): boolean {
  return /^(--yolo|--dangerously-skip-permissions|--dangerously-bypass-approvals-and-sandbox|--allow-all|--auto|--force)$/.test(arg);
}
