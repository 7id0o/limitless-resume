import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { resolveHome } from "../config/config.ts";

/**
 * Login autostart plumbing (spec Phase 3). ONLY installed when the user
 * explicitly opts in (`limitless setup` question or direct command).
 *
 * Platform behavior:
 *  - Windows: per-user scheduled task at logon when the host allows it; a
 *    Startup-folder guardian launcher otherwise (no admin rights).
 *  - Linux: systemd user service with Restart=on-failure.
 *  - macOS: LaunchAgent in ~/Library/LaunchAgents.
 *
 * The entry starts `daemon guardian`, not a one-shot `daemon start`. The
 * guardian keeps one daemon supervised, restarts it after a crash, and honors
 * a same-boot manual stop. Persisted wake times are restored by the daemon.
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

/**
 * Where the no-admin launcher scripts live. NOT the Startup folder: a real
 * Windows restart showed that this build skips a .vbs dropped there, while an
 * HKCU Run entry is processed for the interactive user at every logon.
 */
function launcherDir(): string {
  const base = process.env.LOCALAPPDATA?.trim() || join(homedir(), "AppData", "Local");
  return join(base, "LimitlessResume");
}

const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const RUN_VALUE = "LimitlessResumeDaemon";

function removeLegacyStartupScripts(): void {
  for (const name of ["LimitlessResumeDaemon.vbs", "LimitlessResumeDaemon.cmd"]) {
    const p = join(startupFolder(), name);
    if (existsSync(p)) { try { rmSync(p); } catch { /* keep going */ } }
  }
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

export function installLoginAutostart(configPath?: string, logDir?: string): AutostartResult {
  const node = process.execPath;
  const bin = resolve(binPath());
  // logDir comes from config and is often written as "~/..."; resolve() alone
  // would treat "~" as a literal folder name next to the working directory.
  const guardianLog = logDir ? join(resolveHome(logDir), "guardian.log") : undefined;
  if (guardianLog) mkdirSync(dirname(guardianLog), { recursive: true });
  // A login entry runs from an OS-chosen working directory (System32 on
  // Windows). A relative --config would silently target the wrong profile.
  const absoluteConfig = configPath ? resolveHome(configPath) : undefined;
  // Referenced in ExecStart (systemd) — quote when the path has spaces so the
  // shell words stay single arguments.
  const shQ = (p: string) => (/[\s]/.test(p) && !p.startsWith('"') ? `"${p}"` : p);
  switch (process.platform) {
    case "win32": {
      // The task runs node.exe directly — no cmd wrapper, so no nested-quoting
      // problems inside /TR. Node's own argv quoting (shell:false) gives
      // schtasks exactly one /TR argument.
      const trArgs = [node, bin];
      if (absoluteConfig) trArgs.push("--config", absoluteConfig);
      trArgs.push("daemon", "guardian");
      const tr = trArgs.map(a => (a.includes(" ") ? `"${a}"` : a)).join(" ");
      const r = run("schtasks", ["/Create", "/F", "/SC", "ONLOGON", "/TN", "LimitlessResumeDaemon", "/TR", tr]);
      if (r.ok) return { ok: true, detail: "scheduled task LimitlessResumeDaemon created (runs the crash guardian at logon)" };
      // Non-elevated shells cannot create logon-trigger tasks (schtasks says
      // "Access is denied"). Fall back to the per-user Startup folder, which
      // needs NO admin rights and runs the same hidden detached daemon.
      // Put the real command in a .cmd launcher. WScript.Shell.Run's nested
      // quoting is easy to get subtly wrong when node, script and config all
      // contain spaces; a single quoted .cmd path is unambiguous at logon.
      const cmdPath = join(launcherDir(), "guardian.cmd");
      const cmdLines = [
        "@echo off",
        // The logon entry has no console. Append the guardian's own diagnostics
        // to the profile log so a logon failure can be diagnosed later.
        `"${node}" "${bin}"${absoluteConfig ? ` --config "${absoluteConfig}"` : ""} daemon guardian${guardianLog ? ` >> "${guardianLog}" 2>&1` : ""}`,
      ].join("\r\n") + "\r\n";
      const vbsPath = join(launcherDir(), "guardian.vbs");
      const vbs = `CreateObject("WScript.Shell").Run """${cmdPath}""", 0, False\r\n`;
      try {
        mkdirSync(launcherDir(), { recursive: true });
        writeFileSync(cmdPath, cmdLines, { encoding: "utf8" });
        writeFileSync(vbsPath, vbs, { encoding: "utf8" });
      } catch (e) {
        return { ok: false, detail: `${r.detail}; launcher write failed: ${e}` };
      }
      // No admin rights needed: an HKCU Run value is processed for this user at
      // every logon, and Windows does not skip it the way it skipped the script
      // in the Startup folder on this build.
      const runAdd = run("reg", ["add", RUN_KEY, "/v", RUN_VALUE, "/t", "REG_SZ", "/d", `wscript.exe //B "${vbsPath}"`, "/f"]);
      if (!runAdd.ok) return { ok: false, detail: `${runAdd.detail}; scheduled task unavailable (${r.detail})` };
      const readBack = run("reg", ["query", RUN_KEY, "/v", RUN_VALUE]);
      if (!readBack.ok || !readBack.detail.includes("wscript.exe")) {
        return { ok: false, detail: `Run entry could not be verified: ${readBack.detail}` };
      }
      // Remove the older Startup-folder pair so one logon cannot start it twice.
      removeLegacyStartupScripts();
      return { ok: true, detail: "user Run entry installed (no admin rights required; scheduled task unavailable in this session)" };
    }
    case "linux": {
      const unitDir = join(homedir(), ".config/systemd/user");
      mkdirSync(unitDir, { recursive: true });
      const unit = [
        "[Unit]", "Description=Limitless Resume background supervisor", "", "[Install]", "WantedBy=default.target", "",
        `[Service]`, `ExecStart=${shQ(node)} ${shQ(bin)}${absoluteConfig ? ` --config ${shQ(absoluteConfig)}` : ""} daemon guardian`, "Restart=on-failure", "RestartSec=10", "KillMode=process",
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
      const plist = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n  <key>Label</key><string>com.limitless.resume.daemon</string>\n  <key>ProgramArguments</key><array><string>${node}</string><string>${bin}</string>${absoluteConfig ? `<string>--config</string><string>${absoluteConfig}</string>` : ""}<string>daemon</string><string>guardian</string></array>\n  <key>RunAtLoad</key><true/>\n</dict></plist>\n`;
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
      const runDel = run("reg", ["delete", RUN_KEY, "/v", RUN_VALUE, "/f"]);
      const removedRun = runDel.ok;
      let removedFiles = false;
      for (const p of [join(launcherDir(), "guardian.vbs"), join(launcherDir(), "guardian.cmd"), join(startupFolder(), "LimitlessResumeDaemon.vbs"), join(startupFolder(), "LimitlessResumeDaemon.cmd")]) {
        if (existsSync(p)) { try { rmSync(p); removedFiles = true; } catch { /* keep going */ } }
      }
      if (removedRun || removedFiles) return { ok: true, detail: "login autostart entry removed" };
      if (r.ok) return { ok: true, detail: "scheduled task deleted" };
      return { ok: true, detail: "no task, Run entry or launcher found (nothing to remove)" };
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
