import { emitKeypressEvents } from "node:readline";
import type { SessionRecord } from "../core/types.ts";
import { formatLocal, formatDuration } from "../time/resetTime.ts";
import { basename } from "node:path";

/**
 * Terminal dashboard: live session table with real
 * single-keypress controls (raw-mode keypress events, NOT line input — pressing
 * "p" must act immediately). The dashboard process is a pure VIEWER:
 * quitting it never stops background supervision.
 */

export interface DashboardAction {
  key: string;
  label: string;
  run(sessionId: string): Promise<void> | void;
}

const CLEAR = "\x1b[2J\x1b[H";
// The live table is drawn on the terminal's alternate screen buffer, so each
// refresh clears only the viewer's own screen: the user's scrollback is never
// wiped and the previous terminal contents return when the viewer quits.
const ENTER_ALT = "\x1b[?1049h\x1b[?25l";
const LEAVE_ALT = "\x1b[?25h\x1b[?1049l";

export function renderTable(sessions: SessionRecord[], now: number): string {
  const lines: string[] = [];
  lines.push("LIMITLESS RESUME — supervision dashboard");
  lines.push("");
  if (sessions.length === 0) {
    lines.push("No sessions yet. Start one with: limitless codex  (or limitless run --provider codex)");
    return lines.join("\n");
  }
  const rows = sessions.map((s, i) => {
    const status = s.state;
    const next =
      s.state === "WAITING_FOR_RESET" && s.nextWakeAtMs
        ? `resume ${formatLocal(s.nextWakeAtMs)} · in ${formatDuration(Math.max(0, s.nextWakeAtMs - now))}`
        : s.state === "WAITING_FOR_USER" || s.state === "PAUSED"
          ? s.stateReason ?? "waiting for you"
          : s.state === "RUNNING" || s.state === "RESUMING" ? "monitoring agent…" : s.stateReason ?? "—";
    const err = s.lastError ? s.lastError.slice(0, 48) : "";
    return {
      n: String(i + 1),
      agent: basename(s.displayName).slice(0, 16),
      project: basename(s.workspace).slice(0, 18) || "—",
      id: s.id.slice(0, 8),
      status,
      next: next.slice(0, 52),
      resumes: String(s.resumeCount ?? 0),
      retries: String(s.retryCount),
      err,
    };
  });
  const head = ["#", "Agent", "Project", "Session", "Status", "Next action", "Resumes", "Retries", "Last error"];
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map(r => (Object.values(r) as string[])[i].length)));
  const line = (cells: string[]) => cells.map((c, i) => (i === cells.length - 1 ? ` ${c}` : ` ${c.padEnd(widths[i])}`)).join("│");
  const sep = "├" + widths.map(w => "─".repeat(w + 2)).join("┼") + "┤";
  lines.push(line(head));
  lines.push(sep);
  for (const r of rows) lines.push(line(Object.values(r) as string[]));
  return lines.join("\n");
}

const HELP = `
Keys: 1-9 select session · p pause · r resume · c cancel/stop · l logs · d diagnostics · k refresh · q quit
(q only closes this viewer — background supervision keeps running)`;

export async function runDashboard(listSessions: () => SessionRecord[], actions: DashboardAction[], refreshMs = 10_000): Promise<void> {
  let selected = "";
  let open = true;
  // Only a real terminal gets alternate-screen control codes (pipes stay clean).
  const fullScreen = Boolean(process.stdout.isTTY);
  let leftAlt = !fullScreen;
  const leaveAlt = (): void => {
    if (leftAlt) return;
    leftAlt = true;
    try { process.stdout.write(LEAVE_ALT); } catch { /* terminal gone */ }
  };
  const draw = () => {
    if (!open) return;
    const sessions = listSessions();
    process.stdout.write(CLEAR + renderTable(sessions, Date.now()) + HELP + "\n");
  };
  if (fullScreen) process.stdout.write(ENTER_ALT);
  process.on("exit", leaveAlt);
  draw();
  const timer = setInterval(draw, refreshMs);

  // Real-time single keypress handling (raw mode keeps the terminal clean).
  if (process.stdin.isTTY) {
    try { process.stdin.setRawMode?.(true); } catch { /* no TTY */ }
    process.stdin.resume();
    emitKeypressEvents(process.stdin);
    process.stdin.on("keypress", (str: string, key: { name?: string; ctrl?: boolean; sequence?: string }) => {
      // Ctrl+C behaves like q (quit the viewer only).
      if (key?.ctrl && key?.name === "c") { quit(); return; }
      if (key?.name === "q" || str === "q") { quit(); return; }
      if (key?.name === "k") { draw(); return; }
      if (/^[1-9]$/.test(str ?? "")) {
        const sessions = listSessions();
        selected = sessions[Number(str) - 1]?.id ?? "";
        process.stdout.write(`\nselected ${selected.slice(0, 8) || "(no such row)"}\n`);
        return;
      }
      if (!selected) {
        if (str && str.trim()) process.stdout.write("\nselect a session number first (1-9)\n");
        return;
      }
      const action = actions.find(a => a.key === (str ?? ""));
      if (!action) {
        if (str && str.trim()) process.stdout.write(`\nunknown key "${str}" — ${HELP}`);
        return;
      }
      void Promise.resolve(action.run(selected)).then(() => process.stdout.write(`\n${action.label} ok\n`)).catch(e => process.stdout.write(`\n${action.label} failed: ${e instanceof Error ? e.message : String(e)}\n`));
      draw();
    });
  } else {
    process.stdout.write("(stdin is not a TTY — dashboard keys disabled, showing read-only view)\n");
  }

  const onSignal = (): void => { quit(); };
  process.on("SIGTERM", onSignal);
  process.on("SIGBREAK", onSignal);

  function quit(): void {
    if (!open) return;
    open = false;
    clearInterval(timer);
    process.removeListener("SIGTERM", onSignal);
    process.removeListener("SIGBREAK", onSignal);
    if (process.stdin.isTTY) {
      try { process.stdin.setRawMode?.(false); } catch { /* TTY gone */ }
      process.stdin.pause();
    }
    leaveAlt();
  }

  // Block until quit (the interval watch is the exit path; key handler ends it).
  await new Promise<void>(resolve => {
    const iv = setInterval(() => {
      if (!open) { clearInterval(iv); clearInterval(timer); resolve(); }
    }, 200);
  });
}
