import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadConfig, resolveHome, type AppConfig } from "../config/config.ts";
import { daemonStatus, startDaemon } from "../daemon/daemon.ts";
import { controlDirFor } from "../ui/daemonControl.ts";

/**
 * `limitless ui` (release spec Part 4):
 *  1. guarantees exactly ONE background supervisor (the daemon) is running;
 *  2. performs the one-time handoff nonce exchange against the loopback
 *     control plane (the long-lived token NEVER appears on a command line
 *     or in a URL — only the 60-second nonce does);
 *  3. launches the native desktop shell when installed, otherwise falls back
 *     to the default browser pointed at the same authenticated UI.
 *
 * A second `limitless ui` never duplicates the backend: the desktop shell is
 * single-instance and `daemon start` is idempotent.
 */

export interface UiLaunchOptions {
  /** Force the browser even when the desktop shell is installed. */
  web?: boolean;
  /** Ask the desktop shell to start minimized (tray). */
  minimized?: boolean;
  configPath?: string;
}

function readCtlFile(dir: string, name: string): string | undefined {
  try {
    const p = join(dir, name);
    if (!existsSync(p)) return undefined;
    return readFileSync(p, "utf8").trim();
  } catch { return undefined; }
}

function waitPortFile(dir: string, mtimeBefore: number, timeoutMs = 15_000): Promise<{ port: string; fresh: boolean }> {
  const deadline = Date.now() + timeoutMs;
  return new Promise(res => {
    const iv = setInterval(() => {
      const p = join(dir, "control-port.txt");
      if (existsSync(p)) {
        let mtime = 0;
        try { mtime = statSync(p).mtimeMs; } catch { mtime = 0; }
        const port = readCtlFile(dir, "control-port.txt");
        if (port && mtime > 0) { clearInterval(iv); res({ port, fresh: mtime > mtimeBefore }); return; }
      }
      if (Date.now() > deadline) { clearInterval(iv); res({ port: "", fresh: false }); }
    }, 200);
  });
}

async function handoffNonce(port: string, token: string): Promise<{ nonce?: string; health?: Record<string, unknown>; error?: string }> {
  try {
    const h = await fetch(`http://127.0.0.1:${port}/api/handoff`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
    if (h.ok) return { nonce: ((await h.json()) as { nonce: string }).nonce };
    return { error: `handoff refused: HTTP ${h.status}` };
  } catch {
    // health check produces a human-readable diagnosis (401 == server OK, auth only)
    try {
      const h = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (h.status === 401) return { error: "control plane is up but refused the handoff token — remove stale control-*.txt in the log dir and restart the daemon" };
      return { error: `control plane unreachable on port ${port} (HTTP ${h.status})` };
    } catch {
      return { error: `control plane unreachable on port ${port} — is the daemon still starting?` };
    }
  }
}

export function findDesktopShell(): string | undefined {
  const local = process.env.LOCALAPPDATA ?? process.env.USERPROFILE ?? ".";
  const candidates = [
    process.env.LIMITLESS_UI_EXE,
    // Cargo's actual output (the workspace lives in src-tauri).
    resolve(import.meta.dirname, "../../desktop/tauri/src-tauri/target/release/limitless-resume-ui.exe"),
    resolve(import.meta.dirname, "../../desktop/tauri/src-tauri/target/debug/limitless-resume-ui.exe"),
    // Legacy/alternate target layouts.
    resolve(import.meta.dirname, "../../desktop/tauri/target/release/limitless-resume-ui.exe"),
    resolve(import.meta.dirname, "../../desktop/tauri/target/debug/limitless-resume-ui.exe"),
    // NSIS installer output (per-user install: %LOCALAPPDATA%\{productName}).
    join(local, "Limitless Resume UI", "limitless-resume-ui.exe"),
    join(local, "Programs", "Limitless Resume UI", "limitless-resume-ui.exe"),
    join(local, "LimitlessResume", "limitless-resume-ui.exe"),
  ].filter((p): p is string => Boolean(p));
  for (const p of candidates) {
    try { if (existsSync(p) && statSync(p).isFile()) return p; } catch { /* probe next */ }
  }
  return undefined;
}

/**
 * Open the authenticated UI. Returns false when no launcher could be started,
 * so the caller can print the one-time link instead of claiming success.
 * On Windows `explorer.exe <url>` needs a default-browser association and is
 * the usual reason "the UI never opened"; `cmd /c start` goes through the
 * shell association and works on every install.
 */
function openInBrowser(url: string): boolean {
  const attempts: Array<[string, string[]]> =
    process.platform === "win32"
      ? [["cmd.exe", ["/c", "start", "", url]], ["explorer.exe", [url]]]
      : process.platform === "darwin"
        ? [["open", [url]]]
        : [["xdg-open", [url]]];
  for (const [exe, args] of attempts) {
    const r = spawnSync(exe, args, { stdio: "ignore", windowsHide: false, timeout: 15_000 });
    if (!r.error && r.status === 0) return true;
  }
  return false;
}

export async function runUi(opts: UiLaunchOptions = {}): Promise<{ ok: boolean; message: string; url?: string }> {
  const { config } = loadConfig(opts.configPath);
  const dir = controlDirFor(config);
  // Fresh install: the control/log directory does not exist until the daemon
  // starts, but the boot marker is written first. Create it here (found by the
  // desktop release smoke test: first-run `limitless ui` crashed with ENOENT).
  mkdirSync(dir, { recursive: true });
  if (!config.ui.controlPlane.enabled) {
    return { ok: false, message: "the control plane is disabled in config (ui.controlPlane.enabled=false); enable it or use `limitless dashboard` / `limitless sessions` instead" };
  }
  const portBefore = readCtlFile(dir, "control-port.txt") ?? "";
  const portWasFreshAt = (() => {
    try { return statSync(join(dir, "control-port.txt")).mtimeMs; } catch { return 0; }
  })();

  // Exactly one supervisor: `start` is idempotent (daemonStatus is authoritative).
  const st = daemonStatus(config);
  if (!st.running) {
    let mtimeBefore = 0;
    try { if (existsSync(join(dir, "control-port.txt"))) mtimeBefore = statSync(join(dir, "control-port.txt")).mtimeMs; } catch { mtimeBefore = 0; }
    writeFileSync(join(dir, ".limitless-ui-boot"), String(Date.now()));
    const r = startDaemon(config, { configPath: opts.configPath });
    if ("alreadyRunning" in r) {
      // Nothing to do: the verified daemon is already supervising.
    } else if (!r.ready) {
      return { ok: false, message: `the supervisor daemon did not become ready: ${r.detail ?? "unknown cause"}` };
    } else {
      console.log(`supervisor daemon started and ready (pid ${r.pid})…`);
    }
    void portBefore; void portWasFreshAt; void mtimeBefore; // diagnostics retained for log prose
  }

  const waited = await waitPortFile(dir, portWasFreshAt);
  const token = readCtlFile(dir, "control-token.txt");
  if (!waited.port || !token) {
    return { ok: false, message: `the daemon's control plane did not come up on time — check ${resolveHome(config.background.logDir)}/daemon.log` };
  }

  const ex = await handoffNonce(waited.port, token);
  if (!ex.nonce) return { ok: false, message: ex.error ?? "handoff failed" };

  const url = `http://127.0.0.1:${waited.port}/auth?t=${ex.nonce}`;
  const shellExe = opts.web ? undefined : findDesktopShell();
  if (shellExe) {
    const args = ["--ctl-port", waited.port, "--handoff-nonce", ex.nonce!];
    if (opts.minimized) args.push("--minimized");
    const child = spawn(shellExe, args, { detached: true, stdio: "ignore" });
    child.unref();
    return { ok: true, message: `desktop UI launched (${shellExe})`, url: url.replace(/token|nonce=.*/, "redacted") };
  }
  if (config.ui.controlPlane.webFallback) {
    if (openInBrowser(url)) {
      return { ok: true, message: `browser opened on the Limitless control center (desktop shell not built). Keep this terminal open: the daemon is serving the UI.` };
    }
    // No launcher worked: hand the user the link. It is single-use and valid
    // for 60 seconds, so it is printed here on purpose.
    return { ok: false, message: `could not open a browser automatically. Open this link within 60 seconds: ${url}` };
  }
  return { ok: false, message: `desktop shell not built and browser fallback disabled; URL would have been ${url.replace(/[?&]t=.*/, "?t=<redacted>")}` };
}

/** Ensures the daemon AND control plane respond — used by `limitless doctor` too. */
export async function controlPlaneHealth(config: AppConfig): Promise<{ up: boolean; port?: string; counts?: Record<string, unknown>; error?: string }> {
  const dir = controlDirFor(config);
  const port = readCtlFile(dir, "control-port.txt");
  const token = readCtlFile(dir, "control-token.txt");
  if (!port || !token) return { up: false, error: "no control-port.txt/control-token.txt (daemon never started with the control plane)" };
  try {
    const h = await fetch(`http://127.0.0.1:${port}/api/health`, { headers: { authorization: `Bearer ${token}` } });
    if (!h.ok) return { up: false, port, error: `HTTP ${h.status} from /api/health` };
    return { up: true, port, counts: (await h.json() as { counts?: Record<string, unknown> }).counts };
  } catch (e) {
    return { up: false, port, error: e instanceof Error ? e.message : String(e) };
  }
}
