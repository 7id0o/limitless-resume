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
    const headless = !spec.interactive;
    const session = this.store.createSession({
      provider: spec.provider,
      providerVersion: probeInfo.version,
      displayName: adapter.displayName,
      workspace: resolve(spec.workspace),
      taskRef: spec.taskRef ?? spec.prompt?.slice(0, 80),
      // Full prompt is persisted ONLY for headless runs: restart recovery of a
      // background task must be able to re-deliver the original assignment
      // (spec §1.1/§1.3). Interactive sessions keep it in memory only.
      taskPrompt: headless ? spec.prompt : undefined,
      sessionRef: spec.attachExistingSessionRef,
      logPath: this.logFilePath(spec.provider),
    });
    if (spec.budgetMs) {
      this.store.updateSession(session.id, { budgetExpiresAtMs: this.clock.nowMs() + spec.budgetMs });
    }
    const sup = new SessionSupervisor(this.ctxFor(spec.provider, spec.interactive), session);
    sup.taskPrompt = spec.prompt;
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

  /**
   * Spawn a detached supervisor process that survives the calling terminal.
   * EVERY launch option is forwarded verbatim (spec §1.2); auto-resume is NOT
   * force-enabled — only the user's own configured preference is passed.
   */
  detachRun(spec: RunSpec, opts: { configPath?: string; stateFile?: string; bin?: string } = {}): { pid: number; logFile: string } {
    const logFile = this.logFilePath(spec.provider);
    const workspace = resolve(spec.workspace);
    const args: string[] = [];
    if (opts.configPath) args.push("--config", opts.configPath);
    if (opts.stateFile) args.push("--state-file", opts.stateFile);
    if (this.config.autoResume) args.push("--auto-resume");
    args.push("run", "--provider", spec.provider, "--workspace", workspace, "--headless", "--detached-internal");
    if (spec.prompt && spec.prompt.trim().length > 0) args.push("--prompt", spec.prompt);
    if (spec.budgetMs) args.push("--budget-ms", String(spec.budgetMs));
    if (spec.adapterArgs && spec.adapterArgs.length > 0) args.push("--", ...spec.adapterArgs);
    void logFile;
    const out = openSync(logFile, "a");
    const child = nodeSpawn(process.execPath, [opts.bin ?? process.argv[1] ?? join(process.cwd(), "bin", "limitless.mjs"), ...args], {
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

  /* ---------- restart recovery (spec §9/§16-Test6, §1.3) ---------- */

  /**
   * Claim every persisted session whose owner is provably gone, and start real
   * supervision again: persisted reset times and wake timers reload from the
   * store inside each supervisor (sup.start() recovery branch). Explicitly
   * PAUSED and WAITING_FOR_USER sessions are never auto-reactivated.
   */
  async recoverAndSupervise(): Promise<string[]> {
    const candidates = this.store.findOrphanable();
    const recovered: string[] = [];
    for (const s of candidates) {
      if (!this.store.claimSession(s.id, { heartbeatMs: 15_000 })) continue; // provably-live owner elsewhere
      if (this.supervisors.has(s.id)) continue;
      const rec = this.store.getSession(s.id);
      if (!rec) { this.store.releaseSession(s.id); continue; }
      const sup = new SessionSupervisor(this.ctxFor(rec.provider as ProviderId), rec);
      sup.taskPrompt = rec.taskPrompt;
      this.supervisors.set(s.id, sup);
      this.store.audit("recovery", `reclaimed restart-orphaned session=${s.id} (state=${s.state})`);
      await sup.start();
      recovered.push(s.id);
    }
    return recovered;
  }

  /**
   * Periodic orphan scan for the daemon: picks up sessions that became
   * orphanable (crashed supervisors, wakes that passed while the store was
   * closed) between scans. Returns ids newly claimed by THIS process.
   */
  async rescanOrphans(): Promise<string[]> {
    return this.recoverAndSupervise();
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
