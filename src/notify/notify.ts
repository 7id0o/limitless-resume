import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import type { AppConfig } from "../config/config.ts";

/**
 * Notification subsystem (spec §15): terminal log lines always; native OS
 * notifications when available. Message-hygiene: never include prompt text,
 * tokens or errors that could contain secrets.
 */

export type NotifyEvent =
  | "quota-exhausted"
  | "budget-warning"
  | "resume-scheduled"
  | "resume-successful"
  | "repeated-quota"
  | "auth-required"
  | "approval-required"
  | "session-completed"
  | "session-paused"
  | "recovery-failed"
  | "persistence-degraded"
  | "resume-refused";

const HEADLINES: Record<NotifyEvent, string> = {
  "quota-exhausted": "Usage limit reached — supervision maintained",
  "budget-warning": "Local supervision budget too short for this quota window",
  "resume-scheduled": "Resume scheduled",
  "resume-successful": "Resume successful — task continuing",
  "repeated-quota": "Usage limit hit again after resume",
  "auth-required": "Authentication required — supervisor waiting for you",
  "approval-required": "Manual approval required in the agent session",
  "session-completed": "Session completed",
  "session-paused": "Session paused — resume anytime with limitless resume",
  "recovery-failed": "Recovery failed — manual intervention needed",
  "persistence-degraded": "State database unavailable — supervision degraded, will auto-recover",
  "resume-refused": "Resume refused — original agent process still running",
};

export class Notifier {
  constructor(private cfg: AppConfig) {}

  notify(event: NotifyEvent, detail?: string): void {
    // Terminal lines are opt-out (cfg.notifications.terminal): while a live
    // full-screen TUI is running the interactive CLI turns this off so
    // supervisor events never corrupt the provider interface — they still flow
    // to structured logs and the desktop UI. Headless/daemon (default true)
    // keeps the banner.
    if (this.cfg.notifications.terminal) {
      const title = "LIMITLESS RESUME";
      const line = `${HEADLINES[event]}${detail ? ` — ${detail}` : ""}`;
      process.stderr.write(`🔔 [${title}] ${line}\n`);
    }
    if (this.cfg.notifications.native) {
      const title = "LIMITLESS RESUME";
      const line = `${HEADLINES[event]}${detail ? ` — ${detail}` : ""}`;
      this.native(title, line);
    }
  }

  private native(title: string, message: string): void {
    try {
      if (process.platform === "win32") {
        // PowerShell toast via BurntToast-free minimal baloon via msg.exe fallback
        const ps = `Add-Type -AssemblyName System.Windows.Forms; $n = New-Object System.Windows.Forms.NotifyIcon; $n.Icon=[System.Drawing.SystemIcons]::Information; $n.Visible=$true; $n.ShowBalloonTip(5000,'${title}','${message.replace(/'/g, "''")}','Info'); Start-Sleep -Seconds 6`;
        spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { detached: true, stdio: "ignore", shell: false, windowsHide: true }).unref();
      } else if (process.platform === "darwin") {
        spawn("osascript", ["-e", `display notification "${message.replace(/"/g, "\\\"")}" with title "${title}"`], { detached: true, stdio: "ignore" }).unref();
      } else {
        // Linux: try notify-send, tolerate absence
        const r = spawnSync("notify-send", [title, message], { encoding: "utf8", timeout: 5000 });
        if (r.error) process.stderr.write(`(no native notifications: ${r.error.message})\n`);
      }
    } catch {
      process.stderr.write("(native notification failed; continuing)\n");
    }
  }
}
