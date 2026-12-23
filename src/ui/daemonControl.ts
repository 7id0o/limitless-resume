import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { Store } from "../persist/store.ts";
import type { SessionManager } from "../supervisor/manager.ts";
import type { Logger } from "../core/types.ts";
import { getAdapter, listAdapters } from "../providers/registry.ts";
import { capabilityMatrixFor } from "../providers/capabilities.ts";
import type { ProviderProbe } from "../providers/types.ts";
import { DEFAULT_CONFIG_PATH, type AppConfig, resolveHome } from "../config/config.ts";
import { VERSION } from "../core/version.ts";
import { installLoginAutostart, uninstallLoginAutostart } from "../daemon/autostart.ts";
import { guardianStatus, startGuardian, stopGuardian } from "../daemon/guardian.ts";
import { readLastExit } from "../daemon/lifecycleState.ts";
import { startControlPlane, type ControlPlaneHandle, type RunSpecInput } from "./controlPlane.ts";

/**
 * Daemon-side control-plane assembly: the daemon is the ONE authoritative
 * supervisor, so the control plane lives HERE and hands out view/control ops
 * against the same store/manager the CLI already uses. No second supervisor
 * process is ever created by the UI.
 */

type ProbeOutcome = ProviderProbe | Error;

/**
 * Adapter probes call `spawnSync`, which blocks the thread that runs them. On a
 * slow machine one refresh froze the control plane, the SSE stream and every
 * other API call for seconds. Run the probes in a worker instead, so the daemon
 * keeps answering. Returns undefined when the worker cannot start, and the
 * caller falls back to an in-process probe.
 */
async function probeOffThread(jobs: Array<{ id: string; bin?: string }>): Promise<Map<string, ProbeOutcome> | undefined> {
  if (jobs.length === 0) return new Map();
  let worker: Worker;
  try {
    const entry = fileURLToPath(new URL("../providers/probeWorker.js", import.meta.url));
    if (!existsSync(entry)) return undefined;
    worker = new Worker(entry, { workerData: { jobs } });
  } catch {
    return undefined;
  }
  const timeout = setTimeout(() => { void worker.terminate(); }, 40_000);
  timeout.unref();
  try {
    const rows = await new Promise<Array<{ id: string; ok: boolean; probe?: ProviderProbe; error?: string }>>((resolveRows, rejectRows) => {
      worker.once("message", (message) => resolveRows(message as Array<{ id: string; ok: boolean; probe?: ProviderProbe; error?: string }>));
      worker.once("error", rejectRows);
      worker.once("exit", (code) => rejectRows(new Error(`provider probe worker exited with code ${code}`)));
    });
    const out = new Map<string, ProbeOutcome>();
    for (const row of rows) out.set(row.id, row.ok && row.probe ? row.probe : new Error(row.error ?? "probe failed"));
    return out;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timeout);
    void worker.terminate();
  }
}

export function controlDirFor(config: AppConfig): string {
  return resolveHome(config.background.logDir.replace(/\/+$/, ""));
}

export async function startDaemonControlPlane(
  config: AppConfig,
  store: Store,
  manager: SessionManager,
  log: Logger,
  configPath: string | undefined,
): Promise<ControlPlaneHandle | undefined> {
  if (!config.ui.controlPlane.enabled) return undefined;
  const dir = controlDirFor(config);
  const effectiveConfigPath = resolveHome(configPath ?? DEFAULT_CONFIG_PATH);
  // CLI probes are synchronous in the adapters, so each refresh blocks the
  // daemon event loop. Serve a short-lived snapshot and probe only when it is
  // missing, stale, or explicitly refreshed.
  let providerCache: { atMs: number; data: Array<Record<string, unknown>> } | undefined;
  const PROVIDER_CACHE_MS = 60_000;
  const launchTerminal = async (spec: RunSpecInput): Promise<{ ok: boolean; detail: string }> => {
    const adapter = listAdapters().find(a => a.id === spec.provider);
    if (!adapter) return { ok: false, detail: `unknown provider: ${spec.provider}` };
    const workspace = resolve(spec.workspace);
    try {
      if (!existsSync(workspace) || !statSync(workspace).isDirectory()) {
        return { ok: false, detail: `project directory does not exist: ${workspace}` };
      }
    } catch (e) {
      return { ok: false, detail: `project directory is not readable: ${e instanceof Error ? e.message : String(e)}` };
    }
    if (process.platform !== "win32") {
      return { ok: false, detail: "the desktop native-terminal launcher currently opens Windows Terminal/PowerShell; use the copied CLI command on this platform" };
    }
    if (!process.argv[1]) return { ok: false, detail: "cannot determine the LIMITLESS RESUME entry script" };
    const psQuote = (v: string): string => `'${v.replace(/'/g, "''")}'`;
    const argv = [
      process.execPath, process.argv[1],
      "--state-file", store.file,
      "--config", effectiveConfigPath,
      "run", "--provider", spec.provider, "--workspace", workspace,
      ...(spec.adapterArgs?.length ? ["--", ...spec.adapterArgs] : []),
    ];
    const command = ["&", ...argv.map(psQuote)].join(" ");
    const trySpawn = (exe: string, args: string[], cwd?: string): Promise<boolean> => new Promise(done => {
      let settled = false;
      const finish = (ok: boolean): void => { if (!settled) { settled = true; done(ok); } };
      try {
        const child = spawn(exe, args, { cwd, detached: true, stdio: "ignore", windowsHide: true });
        child.once("spawn", () => { child.unref(); finish(true); });
        child.once("error", () => finish(false));
      } catch { finish(false); }
    });
    // Windows Terminal is preferred: a new tab/window with its own lifetime.
    if (await trySpawn("wt.exe", ["-w", "new", "-d", workspace, "powershell.exe", "-NoLogo", "-NoExit", "-Command", command])) {
      return { ok: true, detail: `opened Windows Terminal in ${workspace}; the session appears when the CLI registers it` };
    }
    if (await trySpawn("powershell.exe", ["-NoLogo", "-NoExit", "-Command", command], workspace)) {
      return { ok: true, detail: `opened PowerShell in ${workspace}; the session appears when the CLI registers it` };
    }
    return { ok: false, detail: "could not open Windows Terminal or PowerShell; use the copied command in your own terminal" };
  };

  const openFolder = async (workspace: string): Promise<{ ok: boolean; detail: string }> => {
    const target = resolve(workspace);
    try {
      if (!existsSync(target) || !statSync(target).isDirectory()) {
        return { ok: false, detail: `project directory does not exist: ${target}` };
      }
    } catch (e) {
      return { ok: false, detail: `project directory is not readable: ${e instanceof Error ? e.message : String(e)}` };
    }
    const [exe, args] = process.platform === "win32"
      ? ["explorer.exe", [target]]
      : process.platform === "darwin"
        ? ["open", [target]]
        : ["xdg-open", [target]];
    return new Promise(done => {
      let settled = false;
      const finish = (ok: boolean, detail: string): void => { if (!settled) { settled = true; done({ ok, detail }); } };
      try {
        const child = spawn(exe, args, { cwd: target, detached: true, stdio: "ignore", windowsHide: true });
        child.once("spawn", () => { child.unref(); finish(true, `opened ${target} in the system file manager`); });
        child.once("error", e => finish(false, `could not open the project directory: ${e.message}`));
      } catch (e) {
        finish(false, `could not open the project directory: ${e instanceof Error ? e.message : String(e)}`);
      }
    });
  };

  const deps = {
    store,
    controlDir: dir,
    getConfig: () => config,
    configPath: () => effectiveConfigPath,
    openFolder,
    saveConfigInto: (next: AppConfig) => {
      // Live-apply: the daemon shares ONE config instance with every running
      // supervisor (ctx.config is this same object), so mutating it updates
      // behavior without a restart; the file write persists it for restarts.
      Object.assign(config, next);
      try {
        // Dynamic import avoids a static cycle config <- ui <- config is fine
        // because config.ts imports nothing from ui/ — still keep it lazy.
        void import("../config/config.ts").then(m => m.saveConfig(next, configPath));
      } catch { /* disk-full etc: live config is still in effect */ }
      store.audit("settings-update", "config updated through the control plane");
      log.info("config updated through the control plane");
    },
    launchSession: async (spec: RunSpecInput) => {
      if (spec.interactive) {
        // Honestly limited: an interactive TUI needs a real terminal; the UI
        // cannot show one. Direct the user to the CLI rather than pretending.
        throw new TypeError("interactive launches require a real terminal — run `limitless run/codex` in your terminal; the UI supervises headless sessions");
      }
      const r = await manager.run({
        provider: spec.provider as never,
        workspace: spec.workspace,
        prompt: spec.prompt,
        interactive: false,
        adapterArgs: spec.adapterArgs,
        budgetMs: spec.budgetMs,
      });
      log.info("session launched from the control plane", { sessionId: r.id, provider: spec.provider });
      return { sessionId: r.id, detail: `supervised by the daemon (pid ${process.pid})` };
    },
    setSessionResetTime: async (id: string, atMs: number, timezone?: string) => manager.setUserResetTime(id, atMs, timezone),
    extendSessionBudget: async (id: string, extendMs: number) => manager.extendBudget(id, extendMs),
    archiveSession: (id: string) => {
      try {
        store.archiveSession(id);
        return { ok: true, detail: "archived as history; provider conversation untouched" };
      } catch (e) {
        return { ok: false, detail: e instanceof Error ? e.message : String(e) };
      }
    },
    controlSession: async (id: string, action: "pause" | "resume" | "cancel") => {
      // Preferred path: THIS process owns the session → authoritative teardown.
      try {
        if (action === "pause") await manager.pause(id);
        else if (action === "resume") await manager.resumeManual(id);
        else await manager.cancel(id, { source: "desktop UI control" });
        return { ok: true, detail: `${action} verified by the owning daemon supervisor` };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // Owned elsewhere (CLI foreground supervisor / detached process): route
        // through the cross-process control_requests channel instead — the
        // owning supervisor processes it on its tick with a VERIFIED outcome.
        if (/not found|already terminal/.test(msg)) return { ok: false, detail: msg };
        const req = store.requestControl(id, action);
        const done = await store.waitForControl(req.id, 15_000);
        if (!done) return { ok: false, detail: `the owning supervisor did not answer within 15s (owner may be a terminal without a daemon tick): request ${req.id} stays pending` };
        if (done.status === "done") return { ok: true, detail: done.detail ?? `${action} completed through the cross-process control channel` };
        return { ok: false, detail: done.detail ?? `${action} failed in the owning supervisor` };
      }
    },
    providerDiagnostics: async (refresh = false) => {
      if (!refresh && providerCache && Date.now() - providerCache.atMs < PROVIDER_CACHE_MS) {
        return providerCache.data;
      }
      const adapters = listAdapters();
      const jobs = adapters
        .filter(a => config.providers[a.id]?.enabled !== false)
        .map(a => ({ id: a.id as string, bin: config.providers[a.id]?.bin }));
      const offThread = await probeOffThread(jobs);
      const data = await Promise.all(adapters.map(async (a): Promise<Record<string, unknown>> => {
        const pc = config.providers[a.id];
        if (pc?.enabled === false) {
          const m = capabilityMatrixFor(a.id);
          return {
            provider: a.id, displayName: a.displayName, enabled: false, installed: false,
            note: "disabled in config", matrix: m?.capabilities, limitations: m?.limitations,
            evidence: m?.evidence, verifiedAt: m?.verifiedAt, docsUrl: m?.docsUrl,
          };
        }
        try {
          const outcome = offThread?.get(a.id);
          if (outcome instanceof Error) throw outcome;
          const p = outcome ?? await a.probe(pc?.bin);
          const matrix = capabilityMatrixFor(a.id);
          return {
            provider: a.id,
            displayName: a.displayName,
            enabled: true,
            installed: p.available,
            version: p.version,
            binPath: p.binPath,
            detail: p.detail,
            capabilities: a.capabilities,
            verifiedAgainstVersion: a.verifiedAgainstVersion,
            matrix: matrix?.capabilities,
            limitations: matrix?.limitations,
            evidence: matrix?.evidence,
            verifiedAt: matrix?.verifiedAt,
            docsUrl: matrix?.docsUrl,
          };
        } catch (e) {
          return { provider: a.id, displayName: a.displayName, enabled: true, installed: false, error: e instanceof Error ? e.message : String(e) };
        }
      }));
      providerCache = { atMs: Date.now(), data };
      return data;
    },
    setLoginAutostart: async (enabled: boolean) => {
      if (enabled) {
        const r = installLoginAutostart(effectiveConfigPath, config.background.logDir);
        if (!r.ok) return r;
        const g = startGuardian(config, { configPath: effectiveConfigPath });
        log.info("login autostart installed and guardian ensured from the desktop UI", { guardianPid: g.pid, alreadyRunning: g.alreadyRunning });
        if (!g.started && !g.alreadyRunning) return { ok: false, detail: `startup entry installed, but the guardian did not start: ${g.detail ?? "unknown"}` };
        return { ok: true, detail: `${r.detail}; crash guardian ${g.alreadyRunning ? `already running (pid ${g.pid})` : `started (pid ${g.pid})`}` };
      }
      const g = await stopGuardian(config);
      const r = uninstallLoginAutostart();
      log.info("login autostart removed from the desktop UI", { ok: r.ok, guardianStopped: g.stopped });
      return { ok: r.ok, detail: `${r.detail}${g.stopped ? "; crash guardian stopped" : ""}` };
    },
    daemonPid: () => process.pid,
    version: VERSION,
    statePath: store.file,
    defaultStatePath: resolveHome("~/.limitless-resume/state.db"),
    openTerminal: launchTerminal,
  };

  const handle = await startControlPlane(deps, {
    port: config.ui.controlPlane.port,
    staticDir: resolve(import.meta.dirname, "../../ui"),
    log: line => log.warn(line),
  });
  log.info(`control plane listening on 127.0.0.1:${handle.port}`);
  // Warm the provider snapshot now, off-thread. The first Providers page then
  // opens with real numbers instead of five seconds of skeletons.
  void deps.providerDiagnostics().catch(() => { /* the page can still refresh */ });
  return handle;
}
