import { spawn as nodeSpawn } from "node:child_process";
import { mkdirSync, existsSync, openSync, closeSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Clock, Logger, SessionRecord, SessionState as S } from "../core/types.ts";
import type { Store } from "../persist/store.ts";
import { RealClock } from "../core/clock.ts";
import { Scheduler } from "../scheduler/scheduler.ts";
import { ResumeCoordinator } from "../resume/coordinator.ts";
import { Notifier } from "../notify/notify.ts";
import { getAdapter } from "../providers/registry.ts";
import type { AppConfig } from "../config/config.ts";
import { SessionSupervisor, type SupervisorContext } from "./sessionSupervisor.ts";
import { isTerminal } from "../core/stateMachine.ts";
import type { ProviderId } from "../detect/rules.ts";

/**
 * Multi-agent orchestration (spec §10): many independent sessions, each with its
 * own adapter instance, wake time, retry budget and recovery history. Session
 * locks + concurrency limits prevent cross-session interference.
 */

export interface RunSpec {
  provider: ProviderId;
  workspace: string;
  prompt?: string;
  taskRef?: string;
  interactive?: boolean;
  adapterArgs?: string[];
  attachExistingSessionRef?: string;
  budgetMs?: number;
}

export class SessionManager {
  private supervisors = new Map<string, SessionSupervisor>();
  private scheduler: Scheduler;
  private coordinator: ResumeCoordinator;
  readonly notifier: Notifier;
  readonly store: Store;
  readonly clock: Clock;
  readonly log: Logger;

  constructor(
    readonly config: AppConfig,
    store: Store,
    clock?: Clock,
    log?: Logger
  ) {
    this.config = config;
    this.clock = clock ?? new RealClock();
    this.log = log ?? ((() => { throw new Error("log required"); })() as Logger);
    this.store = store;
    this.scheduler = new Scheduler(this.clock, this.log);
    this.coordinator = new ResumeCoordinator(store, this.log, this.clock);
    this.notifier = new Notifier(config);
  }

  ctxFor(provider: ProviderId, interactive = false): SupervisorContext {
    return {
      store: this.store,
      clock: this.clock,
      scheduler: this.scheduler,
      log: this.log,
      notifier: this.notifier,
      config: this.config,
      adapter: getAdapter(provider),
      coordinator: this.coordinator,
      interactive,
    };
  }

  activeSessionCount(): number {
    return [...this.supervisors.values()].filter(s => !isTerminal(s.session.state)).length;
  }

  /** Launch or attach a supervised run (foreground unless detached below). */
  async run(spec: RunSpec): Promise<SessionRecord> {
    const active = this.activeSessionCount();
    if (active >= this.config.concurrency.maxActiveSessions) {
      throw new Error(`concurrent session limit reached (${this.config.concurrency.maxActiveSessions}); pause or cancel an existing session first`);
    }
    const adapter = getAdapter(spec.provider);
    if (!spec.adapterArgs) {
      spec.adapterArgs = this.config.providers[spec.provider]?.adapterArgs ?? [];
    }
    const probeInfo = await adapter.probe(this.config.providers[spec.provider]?.bin);
    const session = this.store.createSession({
      provider: spec.provider,
      providerVersion: probeInfo.version,
      displayName: adapter.displayName,
      workspace: resolve(spec.workspace),
      taskRef: spec.taskRef ?? spec.prompt?.slice(0, 80),
      sessionRef: spec.attachExistingSessionRef,
      logPath: this.logFilePath(spec.provider),
    });
    if (spec.budgetMs) {
      this.store.updateSession(session.id, { budgetExpiresAtMs: this.clock.nowMs() + spec.budgetMs });
    }
    const sup = new SessionSupervisor(this.ctxFor(spec.provider, spec.interactive), session);
    this.supervisors.set(session.id, sup);
    await sup.start();
    return this.store.getSession(session.id)!;
  }

  private logFilePath(provider: string): string {
    const dir = resolve(this.config.background.logDir.replace("~", process.env.HOME ?? process.env.USERPROFILE ?? "."));
    mkdirSync(dir, { recursive: true });
    return join(dir, `${provider}-${Date.now()}.log`);
  }

  /* ---------- control plane ---------- */

  async pause(id: string): Promise<void> {
    const rec = this.store.getSession(id);
    if (!rec) throw new Error(`session not found: ${id}`);
    this.scheduler.cancel(id);
    const updated = this.store.updateSession(id, {
      state: "PAUSED",
      stateReason: "paused by user; wake timer cancelled",
      nextWakeAtMs: rec.nextWakeAtMs,
    });
    this.store.audit("pause", `session=${id}`);
    const sup = this.supervisors.get(id);
    if (sup) { await sup.stop(); this.supervisors.delete(id); }
    return void updated;
  }

  /** Manual resume: re-arm supervision for a persisted session immediately. */
  async resumeManual(id: string): Promise<void> {
    const rec = this.store.getSession(id);
    if (!rec) throw new Error(`session not found: ${id}`);
    if (isTerminal(rec.state)) throw new Error(`session already terminal (${rec.state})`);
    if (this.supervisors.has(id)) throw new Error("session already supervised in this process");
    // Wake now (respecting config gates; resumeManual counts as user consent for this attempt).
    const sup = new SessionSupervisor(this.ctxFor(rec.provider as ProviderId), rec);
    this.supervisors.set(id, sup);
    const updated = this.store.updateSession(id, {
      state: "WAITING_FOR_RESET",
      nextWakeAtMs: this.clock.nowMs(),
      wakeReason: "manual resume requested",
      stateReason: "manual resume requested",
    });
    void updated;
    await sup.start();
  }

  async cancel(id: string): Promise<void> {
    const rec = this.store.getSession(id);
    if (!rec) throw new Error(`session not found: ${id}`);
    if (isTerminal(rec.state)) throw new Error(`session already terminal (${rec.state})`);
    this.scheduler.cancel(id);
    this.store.updateSession(id, { state: "CANCELLED", stateReason: "cancelled by user", nextWakeAtMs: undefined, wakeReason: undefined });
    this.store.releaseSession(id);
    this.store.audit("cancel", `session=${id}`);
    const sup = this.supervisors.get(id);
    if (sup) {
      sup.session = rec; // so stop() sees fresh state
      sup.session = this.store.getSession(id)!;
      await sup.stop();
      this.supervisors.delete(id);
    }
  }

  /* ---------- background (detach) ---------- */

  /** Spawn a detached supervisor process that survives the calling terminal. */
  detachRun(spec: RunSpec): { pid: number; logFile: string } {
    const logFile = this.logFilePath(spec.provider);
    const workspace = resolve(spec.workspace);
    const args = ["--auto-resume", "run", "--provider", spec.provider, "--workspace", workspace, "--detached-internal", "--budget-ms", String(spec.budgetMs ?? 0)];
    if (spec.prompt && spec.prompt.trim().length > 0) {
      args.push("--prompt", spec.prompt);
    }
    void logFile;
    const out = openSync(logFile, "a");
    const child = nodeSpawn(process.execPath, [process.argv[1] ?? join(process.cwd(), "bin", "limitless.mjs"), ...args], {
      cwd: workspace,
      detached: true,
      stdio: ["ignore", out, out],
      env: process.env,
      shell: false,
    });
    child.unref();
    closeSync(out);
    return { pid: child.pid!, logFile };
  }

  /* ---------- restart recovery (spec §9/§16-Test6) ---------- */

  /** Called at CLI startup: claim persisted waiting sessions whose owner is gone. */
  async recoverOrphans(): Promise<string[]> {
    const now = this.clock.nowMs();
    const waiting = this.store.findWaitingNeedingWake(now);
    const recovered: string[] = [];
    for (const s of waiting) {
      let owned: boolean;
      try { owned = this.store.claimSession(s.id, { heartbeatMs: 15_000 }); } catch { owned = false; }
      if (!owned) continue; // still owned by a live supervisor
      this.store.releaseSession(s.id); // release immediately; supervisor re-claims
      recovered.push(s.id);
      // schedule wake if not already scheduled; leave next_wake_at_ms persisted so any supervisor can pick it up.
      this.store.updateSession(s.id, { wakeReason: s.wakeReason ?? "recovered" });
    }
    return recovered;
  }

  /** List with live supervision overlay. */
  sessions(): SessionRecord[] {
    return this.store.findSessions() as SessionRecord[];
  }

  supervisor(id: string): SessionSupervisor | undefined {
    return this.supervisors.get(id);
  }

  dispose(): void {
    this.scheduler.dispose();
  }
}

export function stateLabel(s: S): string { return s; }
