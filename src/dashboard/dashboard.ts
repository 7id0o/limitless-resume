import { createInterface } from "node:readline";
import type { SessionRecord } from "../core/types.ts";
import { formatLocal, formatDuration } from "../time/resetTime.ts";

/**
 * Terminal dashboard (spec §11): live table of sessions with functional
 * controls. Deliberately keyboard-driven and dependency-free.
 */

export interface DashboardAction {
  key: string;
  label: string;
  run(sessionId: string): Promise<void> | void;
}

const CLEAR = "\x1b[2J\x1b[H";

export function renderTable(sessions: SessionRecord[], now: number): string {
  const lines: string[] = [];
  lines.push("LIMITLESS RESUME — supervision dashboard");
  lines.push("");
  if (sessions.length === 0) {
    lines.push("No sessions yet. Start one with: limitless run -- codex");
    return lines.join("\n");
  }
  lines.push("| # | Agent | Session | Status | Next action / Last activity | Retries |");
  lines.push("|---|-------|---------|--------|------------------------------|---------|");
  sessions.forEach((s, i) => {
    const next =
      s.state === "WAITING_FOR_RESET" && s.nextWakeAtMs
        ? `resume at ${formatLocal(s.nextWakeAtMs)} (in ${formatDuration(Math.max(0, s.nextWakeAtMs - now))})`
        : s.state === "WAITING_FOR_USER" || s.state === "PAUSED"
          ? s.stateReason ?? "waiting for you"
          : s.state === "RUNNING" ? "monitoring" : s.stateReason ?? "—";
    lines.push(`| ${i + 1} | ${s.displayName} | ${s.id.slice(0, 8)} | ${s.state} | ${next} | ${s.retryCount} |`);
  });
  return lines.join("\n");
}

const HELP = `
Keys: number selects session · p pause · r resume · c cancel · l logs · d diagnostics (events) · R refresh · q quit
`;

export async function runDashboard(listSessions: () => SessionRecord[], actions: DashboardAction[], refreshMs = 10_000): Promise<void> {
  let selected = "";
  let open = true;
  const draw = () => {
    const sessions = listSessions();
    process.stdout.write(CLEAR + renderTable(sessions, Date.now()) + HELP);
  };
  draw();
  const timer = setInterval(draw, refreshMs);

  const rl = createInterface({ input: process.stdin, escapeCodeTimeout: 50 });
  if (process.stdin.isTTY) { try { process.stdin.setRawMode?.(true); } catch { /* no TTY */ } }

  rl.on("line", async (raw) => {
    const line = raw.trim();
    if (/^[1-9]\d*$/.test(line)) {
      const sessions = listSessions();
      selected = sessions[Number(line) - 1]?.id ?? "";
      process.stdout.write(`selected ${selected.slice(0, 8) || "(none)"}\n`);
      return;
    }
    const ch = line.toLowerCase();
    if (ch === "q" || ch === "quit") {
      open = false;
      clearInterval(timer);
      if (process.stdin.isTTY) { try { process.stdin.setRawMode?.(false); } catch { /* TTY gone */ } }
      rl.close();
      process.exit(0);
    }
    if (ch === "r2") { draw(); return; }
    if (!selected && ch !== "") {
      process.stdout.write("select a session number first\n");
      return;
    }
    const action = actions.find(a => a.key === ch);
    if (!action) { process.stdout.write("unknown key\n"); return; }
    await action.run(selected);
    draw();
  });

  // Block until quit
  await new Promise<void>(resolve => {
    const iv = setInterval(() => {
      if (!open) { clearInterval(iv); clearInterval(timer); resolve(); }
    }, 500);
  });
}
