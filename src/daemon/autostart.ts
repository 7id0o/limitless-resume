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

function startupFolder(): string {
  return process.env.APPDATA?.trim()
    ? join(process.env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", "Startup")
    : join(homedir(), "AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
}

function run(cmd: string, args: string[]): AutostartResult {
  // IMPORTANT: shell:false. With shell:true, Windows argument re-quoting
  // mangles /TR values that contain quotes/spaces (schtasks sees '/c').
  // spawnSync's native argv building quotes each element exactly once, which
  // is what Windows argument parsing expects.
  const r = spawnSync(cmd, args, { encoding: "utf8", shell: false, windowsVerbatimArguments: false, timeout: 30_000 });
  const ok = r.status === 0;
  const detail = ((r.stdout ?? "") + " " + (r.stderr ?? "")).trim().slice(0, 300);
  return { ok, detail: ok ? detail : `${cmd} failed: ${detail || `exit ${r.status}`}` };
}

export function installLoginAutostart(configPath?: string): AutostartResult {
  const node = process.execPath;
  const bin = binPath();
  // Referenced in ExecStart (systemd) — quote when the path has spaces so the
  // shell words stay single arguments.
  const shQ = (p: string) => (/[\s]/.test(p) && !p.startsWith('"') ? `"${p}"` : p);
  switch (process.platform) {
    case "win32": {
      // The task runs node.exe directly — no cmd wrapper, so no nested-quoting
      // problems inside /TR. Node's own argv quoting (shell:false) gives
      // schtasks exactly one /TR argument.
      const trArgs = [node, bin];
      if (configPath) trArgs.push("--config", configPath);
      trArgs.push("daemon", "start");
      const tr = trArgs.map(a => (a.includes(" ") ? `"${a}"` : a)).join(" ");
      const r = run("schtasks", ["/Create", "/F", "/SC", "ONLOGON", "/TN", "LimitlessResumeDaemon", "/TR", tr]);
      if (r.ok) return { ok: true, detail: "scheduled task LimitlessResumeDaemon created (runs at logon)" };
      // Non-elevated shells cannot create logon-trigger tasks (schtasks says
      // "Access is denied"). Fall back to the per-user Startup folder, which
      // needs NO admin rights and runs the same hidden detached daemon.
      const runCmd = `"${node}" "${bin}"${configPath ? ` --config "${configPath}"` : ""} daemon start`;
      // VBS double-quote escaping: an inner " becomes "" inside the literal.
      // Do NOT pre-wrap runCmd again — Run must receive exactly:
      //   "node.exe" "bin" [--config "x"] daemon start
      const vbsInner = runCmd.replace(/"/g, '""');
      const vbs = `CreateObject("WScript.Shell").Run "${vbsInner}", 0, False\n`;
      try {
        writeFileSync(join(startupFolder(), "LimitlessResumeDaemon.vbs"), vbs);
      } catch (e) {
        return { ok: false, detail: `${r.detail}; Startup-folder fallback failed: ${e}` };
      }
      return { ok: true, detail: "user Startup-folder script installed (no admin rights required; scheduled task unavailable in non-elevated session)" };
    }
    case "linux": {
      const unitDir = join(homedir(), ".config/systemd/user");
      mkdirSync(unitDir, { recursive: true });
      const unit = [
        "[Unit]", "Description=Limitless Resume background supervisor", "", "[Install]", "WantedBy=default.target", "",
        `[Service]`, `ExecStart=${shQ(node)} ${shQ(bin)}${configPath ? ` --config ${shQ(configPath)}` : ""} daemon start`, "Restart=on-failure", "RestartSec=10",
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
      const plist = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n  <key>Label</key><string>com.limitless.resume.daemon</string>\n  <key>ProgramArguments</key><array><string>${node}</string><string>${bin}</string>${configPath ? `<string>--config</string><string>${configPath}</string>` : ""}<string>daemon</string><string>start</string></array>\n  <key>RunAtLoad</key><true/>\n</dict></plist>\n`;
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
      const r = run("schtasks", ["/Delete", "/F", "/TN", "LimitlessResumeDaemon"]); // not present is fine
      const vbs = join(startupFolder(), "LimitlessResumeDaemon.vbs");
      let removedStartup = false;
      if (existsSync(vbs)) { try { rmSync(vbs); removedStartup = true; } catch { /* keep going */ } }
      if (removedStartup) return { ok: true, detail: "Startup-folder script removed" };
      if (r.ok) return { ok: true, detail: "scheduled task deleted" };
      return { ok: true, detail: "task not present and no Startup script found (nothing to remove)" };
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
