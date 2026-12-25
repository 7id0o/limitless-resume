import { createContext } from "preact";
import { useContext } from "preact/hooks";
import type { ComponentChildren } from "preact";

/* --------------------------------------------------------------- chrome */

export function PageHeader(props: { title: string; subtitle?: ComponentChildren; actions?: ComponentChildren }) {
  return (
    <header class="page-head">
      <div>
        <h1>{props.title}</h1>
        {props.subtitle && <p class="sub">{props.subtitle}</p>}
      </div>
      {props.actions && <div class="page-actions">{props.actions}</div>}
    </header>
  );
}

export function EmptyState(props: { title: string; children?: ComponentChildren; action?: ComponentChildren }) {
  return (
    <div class="empty-state">
      <b>{props.title}</b>
      {props.children && <div class="empty-copy">{props.children}</div>}
      {props.action}
    </div>
  );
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
  WAITING_FOR_RESET: "Waiting",
  WAITING_FOR_USER: "Needs you",
  PAUSED: "Paused",
  COMPLETED: "Done",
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
    "waiting-original-tui": "Waiting for the open window",
    "quota-wait": "Waiting",
    "needs-action": "Needs a look",
    armed: "Ready",
    terminal: "History",
  } as Record<string, string>)[readiness] ?? readiness;
}

export function projectName(path: string): string {
  const clean = path.replace(/[\\/]+$/, "");
  return clean.split(/[\\/]/).pop() || clean;
}

export function providerName(id: string, display?: string): string {
  return display ?? ({ codex: "Codex", claude: "Claude Code", gemini: "Gemini", opencode: "OpenCode", cursor: "Cursor", copilot: "Copilot", freebuff: "Freebuff" } as Record<string, string>)[id] ?? id;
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
