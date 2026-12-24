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
import { loadConfig, type AppConfig } from "../config/config.ts";
import { SessionSupervisor, type SupervisorContext } from "./sessionSupervisor.ts";
import { isTerminal } from "../core/stateMachine.ts";
import type { ProviderId } from "../detect/rules.ts";
import { killTreePid } from "./treeKill.ts";
import { isPidAlive } from "../persist/store.ts";
import { assessUnattendedBudget, effectiveUnattendedCapMs, initialUnattendedBudgetDeadline, MAX_UNATTENDED_MS } from "../core/unattended.ts";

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
  private readonly configPath?: string;

  constructor(
    readonly config: AppConfig,
    store: Store,
    clock?: Clock,
    log?: Logger,
    opts: { configPath?: string } = {}
  ) {
    this.configPath = opts.configPath;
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
      reloadResumeDeliverySettings: this.configPath
        ? () => {
            try {
              const latest = loadConfig(this.configPath).config.resume;
              return { continuationMessage: latest.continuationMessage, allowPtyInjection: latest.allowPtyInjection };
            } catch { return undefined; }
          }
        : undefined,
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
    // NOTE: spec.adapterArgs (per-session user intent) is deliberately NOT
    // defaulted here — the supervisor merges provider defaults and per-session
    // overrides with clear precedence (mergeAdapterArgs).
    const probeInfo = await adapter.probe(this.config.providers[spec.provider]?.bin);
    const headless = !spec.interactive;
    if (spec.budgetMs !== undefined && (!Number.isFinite(spec.budgetMs) || spec.budgetMs < 60_000 || spec.budgetMs > MAX_UNATTENDED_MS)) {
      throw new Error(`--budget-ms must be between 1 minute and ${MAX_UNATTENDED_MS / 86_400_000} days`);
    }
    // Detached/headless input validation (audit §4): a FRESH launch with NO
    // assignment and NO provider conversation reference must fail loudly
    // before anything is persisted — never silently launch an agent that has
    // nothing to do. Interactive runs are exempt (the live user supplies the
    // assignment in the TUI itself).
    if (headless && !spec.prompt && !spec.attachExistingSessionRef) {
      throw new Error(
        "headless launch requires an assignment: pass -p '<prompt>' (or -w <workspace> plus a prompt), or attach to an existing provider session"
      );
    }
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
    // Persist the per-session argv so restart recovery re-launches with the
    // SAME options (release-blocker: argument forwarding) — not just locally.
    if (spec.adapterArgs && spec.adapterArgs.length > 0) {
      this.store.updateSession(session.id, { adapterArgs: [...spec.adapterArgs] });
    }
    const sup = new SessionSupervisor(this.ctxFor(spec.provider, spec.interactive), session);
    sup.taskPrompt = spec.prompt;
    sup.adapterArgs = spec.adapterArgs;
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
    const sup = this.supervisors.get(id);
    if (sup) {
      // Authoritative teardown through the owning supervisor, VERIFIED:
      // state moves to PAUSED only after the child is provably gone.
      const r = await sup.forceStop("PAUSED", "paused by user; wake timer cancelled");
      this.supervisors.delete(id);
      if (!r.verified) throw new Error(`pause not verified: ${r.detail}`);
      return;
    }
    this.scheduler.cancel(id);
    this.store.updateSession(id, {
      state: "PAUSED",
      stateReason: "paused by user; wake timer cancelled",
      nextWakeAtMs: rec.nextWakeAtMs,
    });
    this.store.releaseSession(id);
    this.store.audit("pause", `session=${id}`);
  }

  /**
   * Manual resume (release-blocker: explicit user resumption works even with
   * autoResume disabled). One-shot intent (manualWake) authorizes EXACTLY ONE
   * continuation attempt without ever enabling automatic resumption. Claim
   * FIRST: an ownership conflict must be reported without touching the other
   * supervisor's session state.
   */
  async resumeManual(id: string): Promise<void> {
    const rec = this.store.getSession(id);
    if (!rec) throw new Error(`session not found: ${id}`);
    if (isTerminal(rec.state)) throw new Error(`session already terminal (${rec.state})`);
    if (this.supervisors.has(id)) throw new Error("session already supervised in this process");
    if (rec.budgetExpiresAtMs !== undefined && rec.budgetExpiresAtMs <= this.clock.nowMs()) {
      throw new Error(`local supervision budget expired at ${new Date(rec.budgetExpiresAtMs).toLocaleString()}; authorize an extension (limitless budget ${id.slice(0, 8)} --cover-reset) before resuming; nothing was started`);
    }
    if (!this.store.claimSession(id, { heartbeatMs: 15_000 })) {
      const owner = this.store.ownerInfo(id);
      this.store.audit("ownership-conflict", `session=${id} manual resume refused: owned by pid ${owner?.pid} on ${owner?.host ?? "(remote)"}`);
      throw new Error(`already owned by another running supervisor (pid ${owner?.pid}); the owning process was not touched`);
    }
    // One authorized, supervised continuation: wake NOW with the one-shot flag.
    this.store.updateSession(id, {
      state: "WAITING_FOR_RESET",
      nextWakeAtMs: this.clock.nowMs(),
      wakeReason: "manual resume requested",
      stateReason: "manual resume requested",
      manualWake: true,
    });
    const sup = new SessionSupervisor(this.ctxFor(rec.provider as ProviderId), rec);
    sup.taskPrompt = rec.taskPrompt;
    sup.adapterArgs = rec.adapterArgs;
    this.supervisors.set(id, sup);
    try {
      await sup.start(); // recovery branch schedules the immediate manual wake
    } catch (e) {
      this.supervisors.delete(id);
      this.store.releaseSession(id);
      throw e;
    }
  }

  /**
   * Explicitly set a user-provided reset time for a parked session. Never
   * kills a child and never records the value as provider-confirmed.
   */
  async setUserResetTime(id: string, atMs: number, timezone?: string): Promise<{ ok: boolean; detail: string }> {
    const rec = this.store.getSession(id);
    if (!rec) throw new Error(`session not found: ${id}`);
    if (rec.archivedAtMs) throw new Error("archived sessions cannot be scheduled; this is history only");
    if (isTerminal(rec.state)) throw new Error(`session already terminal (${rec.state})`);
    if (rec.detachPid && isPidAlive(rec.detachPid)) {
      throw new Error(`agent pid ${rec.detachPid} is still alive; close it before scheduling a continuation`);
    }
    if (!Number.isFinite(atMs) || atMs <= this.clock.nowMs()) throw new Error("reset time must be in the future");
    const sup = this.supervisors.get(id);
    if (sup) {
      // A supervisor object may exist after a restart even though it released
      // ownership for a parked session. Re-claim before scheduling so no other
      // daemon can race this plan; never touch another live owner.
      const ownedHere = this.store.ownerInfo(id)?.pid === process.pid;
      const claimed = ownedHere || this.store.claimSession(id, { heartbeatMs: 15_000 });
      if (!claimed) throw new Error("session is owned by another live supervisor; it was not touched");
      const r = sup.applyUserResetTime(atMs);
      if (!r.ok && !ownedHere) this.store.releaseSession(id);
      if (r.ok) {
        this.store.audit("reset-time-user-provided", `session=${id} timezone=${timezone ?? "unspecified"}; user supplied, not provider-confirmed`);
      }
      return r;
    }
    if (!this.store.claimSession(id, { heartbeatMs: 15_000 })) {
      throw new Error("session is owned by another live supervisor; it was not touched");
    }
    const wake = atMs + this.config.resumeSafetyMarginMs + this.config.postResetExtraDelayMs;
    const now = this.clock.nowMs();
    const started = rec.unattendedStartedAtMs ?? now;
    let budget = rec.budgetExpiresAtMs;
    if (budget === undefined) {
      const cap = effectiveUnattendedCapMs(this.config);
      const initial = initialUnattendedBudgetDeadline(started, wake, cap, this.config.unattendedRecoveryWindowMs);
      if (initial !== undefined) {
        this.store.updateSession(id, { unattendedStartedAtMs: started, budgetExpiresAtMs: initial });
        budget = initial;
        this.store.audit("budget-initialized", `session=${id} localBudget=${new Date(initial).toISOString()} providerReset=${new Date(atMs).toISOString()} providerSafeWake=${new Date(wake).toISOString()} recoveryWindowMs=${this.config.unattendedRecoveryWindowMs}; local cap only, no provider deadline changed`);
      }
    }
    const assessment = assessUnattendedBudget({ nowMs: now, budgetExpiresAtMs: budget, resetAtMs: atMs, wakeAtMs: wake, recoveryWindowMs: this.config.unattendedRecoveryWindowMs });
    const budgetWarning = assessment.coverage === "expires-before-wake"
      ? ` WARNING: local supervision budget ${budget ? new Date(budget).toLocaleString() : "is unset"} ends before the provider-safe wake; that wake will pause. This is separate from the provider reset and was not extended automatically.`
      : assessment.coverage === "short-recovery-window"
        ? ` WARNING: local supervision budget ends before the full recovery window after the wake (${new Date(assessment.requiredBudgetDeadlineMs!).toLocaleString()} recommended). It was not extended automatically.`
        : "";
    this.store.updateSession(id, {
      state: "WAITING_FOR_RESET",
      stateReason: "user-provided reset time; not provider-confirmed",
      resetAtMs: atMs,
      resetBasis: "user-provided",
      nextWakeAtMs: wake,
      wakeReason: "user-provided reset time",
      resumeAfterChildExit: false,
    });
    this.store.audit("reset-time-user-provided", `session=${id} at=${new Date(atMs).toISOString()} timezone=${timezone ?? "unspecified"}; never provider-confirmed`);
    const fresh = new SessionSupervisor(this.ctxFor(rec.provider as ProviderId), this.store.getSession(id)!);
    fresh.taskPrompt = rec.taskPrompt;
    fresh.adapterArgs = rec.adapterArgs;
    this.supervisors.set(id, fresh);
    try {
      await fresh.start();
    } catch (e) {
      this.supervisors.delete(id);
      this.store.releaseSession(id);
      throw e;
    }
    return { ok: true, detail: `scheduled at ${new Date(wake).toLocaleString()} — user-provided, not provider-confirmed.${budgetWarning}` };
  }

  /**
   * Explicit budget-only extension. Never touches the recovery plan or starts
   * work: a WAITING session keeps its exact reset/wake plan, and a PAUSED
   * session remains paused until the user resumes it.
   */
  async extendBudget(id: string, extendMs: number): Promise<{
    ok: boolean;
    detail: string;
    previousDeadlineMs: number;
    newDeadlineMs: number;
    state: string;
  }> {
    const rec = this.store.getSession(id);
    if (!rec) throw new Error(`session not found: ${id}`);
    const r = this.store.extendSessionBudget(id, extendMs, "user:explicit-budget-extension");
    return {
      ok: true,
      detail: `unattended budget extended for ${id.slice(0, 8)}: ${new Date(r.previousDeadlineMs).toLocaleString()} → ${new Date(r.newDeadlineMs).toLocaleString()}; state ${r.state}, reset time, wake time, retry counters and provider conversation unchanged${r.state === "PAUSED" ? " (still paused; resume explicitly)" : ""}`,
      previousDeadlineMs: r.previousDeadlineMs,
      newDeadlineMs: r.newDeadlineMs,
      state: r.state,
    };
  }

  async cancel(id: string, opts: { source?: string } = {}): Promise<void> {
    const rec = this.store.getSession(id);
    if (!rec) throw new Error(`session not found: ${id}`);
    if (isTerminal(rec.state)) throw new Error(`session already terminal (${rec.state})`);
    const source = opts.source ?? "explicit user request";
    const reason = `cancelled by explicit user request (${source})`;
    this.store.audit("cancel-requested", `session=${id} actor=user source=${source} child=${rec.detachPid ?? "none"}; explicit cancellation, not inferred from an exit`);
    const sup = this.supervisors.get(id);
    try {
      if (sup) {
        // Authoritative teardown through the owning supervisor, VERIFIED: the
        // state moves to CANCELLED only after the child tree is provably gone.
        const r = await sup.forceStop("CANCELLED", reason);
        this.supervisors.delete(id);
        if (!r.verified) throw new Error(`termination not verified: ${r.detail}`);
        return;
      }
      this.scheduler.cancel(id);
      // Tear down any stray child a dead supervisor left behind — verified.
      if (rec.detachPid && isPidAlive(rec.detachPid)) {
        const k = await killTreePid(rec.detachPid, 5_000);
        if (!k.killed) {
          this.store.audit("cancel-unverified", `session=${id} source=${source} child pid ${rec.detachPid} survived: ${k.detail}`);
          throw new Error(`child pid ${rec.detachPid} survived termination: ${k.detail}; session state left at ${rec.state}`);
        }
        this.store.updateSession(id, { detachPid: undefined });
        this.store.audit("cancel-child-terminated", `session=${id} source=${source} pid=${rec.detachPid} verified dead`);
      }
      this.store.updateSession(id, { state: "CANCELLED", stateReason: reason, nextWakeAtMs: undefined, wakeReason: undefined, manualWake: false });
      this.store.releaseSession(id);
      this.store.audit("cancel", `session=${id} source=${source} actor=user outcome=CANCELLED`);
    } catch (e) {
      this.store.audit("cancel-failed", `session=${id} source=${source} actor=user state=${this.store.getSession(id)?.state ?? "unknown"}: ${e instanceof Error ? e.message : String(e)}`);
      throw e;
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

  /**
   * Detach manual supervision: spawns an independent CLI supervisor process
   * (`limitless resume <id>`) that owns and supervises the session from now
   * on. Used by viewers (dashboard) that must never host supervision in their
   * own process. NOT silent: the caller verifies the handoff took effect.
   */
  detachResume(id: string, opts: { configPath?: string; stateFile?: string; bin?: string } = {}): { pid: number; logFile: string } {
    const rec = this.store.getSession(id);
    if (!rec) throw new Error(`session not found: ${id}`);
    const logFile = this.logFilePath("resume");
    const args: string[] = [];
    if (opts.configPath) args.push("--config", opts.configPath);
    if (opts.stateFile) args.push("--state-file", opts.stateFile);
    args.push("resume", id);
    const out = openSync(logFile, "a");
    const child = nodeSpawn(process.execPath, [opts.bin ?? process.argv[1] ?? join(process.cwd(), "bin", "limitless.mjs"), ...args], {
      cwd: rec.workspace,
      detached: true,
      stdio: ["ignore", out, out],
      env: process.env,
      shell: false,
    });
    child.unref();
    closeSync(out);
    this.store.audit("detach-resume", `session=${id} supervisor pid=${child.pid} log=${logFile}`);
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
      if (!this.store.claimSession(s.id, { heartbeatMs: 15_000 })) {
        // Provably-live owner elsewhere — with the release-blocker policy this
        // also covers LIVE-but-unresponsive owners (stale heartbeat), which
        // are never taken over; log the exact verdict for diagnosis.
        const r = this.store.lastClaimResult;
        this.log.warn("recovery claim refused", { sessionId: s.id, verdict: r?.verdict, detail: r?.detail });
        continue;
      }
      if (this.supervisors.has(s.id)) continue;
      const rec = this.store.getSession(s.id);
      if (!rec) { this.store.releaseSession(s.id); continue; }
      const sup = new SessionSupervisor(this.ctxFor(rec.provider as ProviderId), rec);
      sup.taskPrompt = rec.taskPrompt;
      sup.adapterArgs = rec.adapterArgs;
      this.supervisors.set(s.id, sup);
      try {
        await sup.start();
      } catch (e) {
        // Ownership conflict (claim raced with another supervisor): the other
        // process's session state must stay untouched; we just back off.
        this.supervisors.delete(s.id);
        this.store.releaseSession(s.id);
        this.log.warn("recovery contestant lost the claim", { sessionId: s.id, error: e instanceof Error ? e.message : String(e) });
        continue;
      }
      this.store.audit("recovery", `reclaimed restart-orphaned session=${s.id} (state=${s.state})`);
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
