import { resolve } from "node:path";
import type { Store } from "../persist/store.ts";
import type { SessionManager } from "../supervisor/manager.ts";
import type { Logger } from "../core/types.ts";
import { getAdapter, listAdapters } from "../providers/registry.ts";
import { capabilityMatrixFor } from "../providers/capabilities.ts";
import { type AppConfig, resolveHome } from "../config/config.ts";
import { startControlPlane, type ControlPlaneHandle, type RunSpecInput } from "./controlPlane.ts";

/**
 * Daemon-side control-plane assembly: the daemon is the ONE authoritative
 * supervisor, so the control plane lives HERE and hands out view/control ops
 * against the same store/manager the CLI already uses. No second supervisor
 * process is ever created by the UI.
 */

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

  const deps = {
    store,
    controlDir: dir,
    getConfig: () => config,
    configPath: () => configPath ?? "",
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
        else await manager.cancel(id);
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
    providerDiagnostics: async () => {
      const out: Array<Record<string, unknown>> = [];
      for (const a of listAdapters()) {
        const pc = config.providers[a.id];
        if (pc?.enabled === false) {
          const m = capabilityMatrixFor(a.id);
          out.push({
            provider: a.id, displayName: a.displayName, enabled: false, installed: false,
            note: "disabled in config", matrix: m?.capabilities, limitations: m?.limitations,
            evidence: m?.evidence, verifiedAt: m?.verifiedAt, docsUrl: m?.docsUrl,
          });
          continue;
        }
        try {
          const p = await a.probe(pc?.bin);
          const matrix = capabilityMatrixFor(a.id);
          out.push({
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
          });
        } catch (e) {
          out.push({ provider: a.id, displayName: a.displayName, enabled: true, installed: false, error: e instanceof Error ? e.message : String(e) });
        }
      }
      return out;
    },
    daemonPid: () => process.pid,
  };

  const handle = await startControlPlane(deps, {
    port: config.ui.controlPlane.port,
    staticDir: resolve(import.meta.dirname, "../../ui"),
    log: line => log.warn(line),
  });
  log.info(`control plane listening on 127.0.0.1:${handle.port}`);
  return handle;
}
