import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Login autostart plumbing (spec Phase 3). ONLY installed when the user
 * explicitly opts in (`limitless setup` question or direct command).
 *
 * Platform behavior:
 *  - Windows: per-user scheduled task at logon (schtasks), no admin required.
 *  - Linux: systemd user service (`systemctl --user enable`).
 *  - macOS: LaunchAgent in ~/Library/LaunchAgents.
 *
 * NOTE (honest limitation): login autostart starts the daemon — it does not
 * survive OS logout/shutdown mid-wait beyond what the persisted wake time
 * already recovers on the next launch.
 */

export type AutostartResult = { ok: boolean; detail: string };

function binPath(): string {
  // Prefer the installed global shim; fall back to the project bin.
  return process.argv[1] ?? resolve("bin/limitless.mjs");
}

function run(cmd: string, args: string[]): AutostartResult {
  const r = spawnSync(cmd, args, { encoding: "utf8", shell: process.platform === "win32", timeout: 30_000 });
  const ok = r.status === 0;
  const detail = ((r.stdout ?? "") + " " + (r.stderr ?? "")).trim().slice(0, 200);
  return { ok, detail: ok ? detail : `${cmd} failed: ${detail || `exit ${r.status}`}` };
}

export function installLoginAutostart(configPath?: string): AutostartResult {
  const node = process.execPath;
  const bin = binPath();
  const extra = configPath ? ` ${JSON.stringify(configPath)}` : "";
  const cmdline = `"${node}" "${bin}"${extra} daemon start`;
  switch (process.platform) {
    case "win32": {
      // schtasks needs the inner quotes; wrap the TR with escaped quotes.
      const tr = `cmd /c ${cmdline}`;
      const r = run("schtasks", ["/Create", "/F", "/SC", "ONLOGON", "/TN", "LimitlessResumeDaemon", "/TR", tr]);
      return r.ok ? { ok: true, detail: "scheduled task LimitlessResumeDaemon created (runs at logon)" } : r;
    }
    case "linux": {
      const unitDir = join(homedir(), ".config/systemd/user");
      mkdirSync(unitDir, { recursive: true });
      const unit = [
        "[Unit]", "Description=Limitless Resume background supervisor", "", "[Install]", "WantedBy=default.target", "",
        "[Service]", `ExecStart=${node} ${bin}${extra} daemon start`, "Restart=on-failure", "RestartSec=10",
      ].join("\n") + "\n";
      try { writeFileSync(join(unitDir, "limitless-resume.service"), unit); } catch (e) { return { ok: false, detail: `cannot write unit: ${e}` }; }
      const r = run("systemctl", ["--user", "daemon-reload"]);
      const r2 = run("systemctl", ["--user", "enable", "--now", "limitless-resume.service"]);
      if (!r2.ok || !r.ok) return { ok: false, detail: `${r.detail}; ${r2.detail}` };
      return { ok: true, detail: "systemd user service limitless-resume.service enabled" };
    }
    case "darwin": {
      const dir = join(homedir(), "Library/LaunchAgents");
      mkdirSync(dir, { recursive: true });
      const plist = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n  <key>Label</key><string>com.limitless.resume.daemon</string>\n  <key>ProgramArguments</key><array><string>${node}</string><string>${bin}</string>${extra ? `<string>${configPath}</string>` : ""}<string>daemon</string><string>start</string></array>\n  <key>RunAtLoad</key><true/>\n</dict></plist>\n`;
      try { writeFileSync(join(dir, "com.limitless.resume.daemon.plist"), plist); } catch (e) { return { ok: false, detail: `cannot write LaunchAgent: ${e}` }; }
      const r = run("launchctl", ["load", join(dir, "com.limitless.resume.daemon.plist")]);
      return r.ok ? { ok: true, detail: "LaunchAgent loaded" } : r;
    }
    default:
      return { ok: false, detail: `unsupported platform: ${process.platform}` };
  }
}

export function uninstallLoginAutostart(): AutostartResult {
  switch (process.platform) {
    case "win32": {
      const r = run("schtasks", ["/Delete", "/F", "/TN", "LimitlessResumeDaemon"]);
      if (existsSync("C:\\Windows\\System32\\Tasks\\LimitlessResumeDaemon")) {
        try { rmSync("C:\\Windows\\System32\\Tasks\\LimitlessResumeDaemon"); } catch { /* access */ }
      }
      return { ok: true, detail: r.ok ? "scheduled task deleted" : "task not present" };
    }
    case "linux": {
      const unit = join(homedir(), ".config/systemd/user/limitless-resume.service");
      run("systemctl", ["--user", "disable", "--now", "limitless-resume.service"]);
      try { rmSync(unit); } catch { /* missing */ }
      return { ok: true, detail: "user service disabled/removed" };
    }
    case "darwin": {
      const p = join(homedir(), "Library/LaunchAgents/com.limitless.resume.daemon.plist");
      run("launchctl", ["unload", p]);
      try { rmSync(p); } catch { /* missing */ }
      return { ok: true, detail: "LaunchAgent unloaded/removed" };
    }
    default:
      return { ok: false, detail: `unsupported platform: ${process.platform}` };
  }
}
