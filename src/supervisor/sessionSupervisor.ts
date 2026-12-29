import type { Clock, Logger, SessionRecord } from "../core/types.ts";
import type { Store } from "../persist/store.ts";
import type { LaunchSpec, ProviderAdapter, ResumeOptions } from "../providers/types.ts";
import { Scheduler } from "../scheduler/scheduler.ts";
import { ResumeCoordinator } from "../resume/coordinator.ts";
import { Notifier } from "../notify/notify.ts";
import { fingerprint, type WorkspaceFingerprint } from "./fingerprint.ts";
import { AgentProcessFactory } from "./process.ts";
import type { AppConfig } from "../config/config.ts";
import { isTerminal } from "../core/stateMachine.ts";
import { classify, classifyInteractive, isAutoResumeGrade, kindRequiresUserAttention, type StructuredCandidate } from "../detect/classifier.ts";
import { splitStructuredSegments, stripStructuredSegments } from "../providers/structured.ts";
import type { ClassifiedEvent, EventKind } from "../core/types.ts";
import { parseResetTime, formatLocal, formatDuration } from "../time/resetTime.ts";
import type { ProviderId } from "../detect/rules.ts";
import { drainStreamBuffer, Utf8ChunkDecoder } from "./streamBuffer.ts";
import { killTreePid } from "./treeKill.ts";
import { InteractiveEventAccumulator, stableTailKey } from "../detect/interactiveAccumulator.ts";
import { isPidAlive, type SessionRecordWithMeta } from "../persist/store.ts";
import { mergeAdapterArgs } from "../providers/argv.ts";
import { precreateSessionRef } from "./identity.ts";
import { assessUnattendedBudget, effectiveUnattendedCapMs, initialUnattendedBudgetDeadline } from "../core/unattended.ts";

/**
 * Delay before typing a continuation into an agent that starts a NEW provider
 * session on the next message (Freebuff's hourly free session).
 */
const CONTINUE_ON_NEXT_MESSAGE_DELAY_MS = 2_000;

/**
 * Session supervisor engine: owns one agent session. Runs the FSM,
 * watches the agent stream, keeps exactly one pending wake per session, and
 * delivers continuations only through provider-supported commands. Delivery is
 * at-most-once with explicit reconciliation (never blind re-send).
 */

export interface SupervisorContext {
  store: Store;
  clock: Clock;
  scheduler: Scheduler;
  log: Logger;
  notifier: Notifier;
  config: AppConfig;
  adapter: ProviderAdapter;
  coordinator: ResumeCoordinator;
  interactive?: boolean;
  /**
   * Interactive only: re-open the provider's TUI for an automatic resume. The
   * CLI supplies the real terminal/PTY attach; absent → headless delivery.
   */
  reattachInteractive?: (spec: LaunchSpec) => Promise<InteractiveAttach>;
  /**
   * Optional: re-read the user's delivery settings (continuation message and
   * PTY-injection toggle) from disk at send time, so a long-running CLI
   * supervisor applies Settings changes without a restart.
   */
  reloadResumeDeliverySettings?: () => { continuationMessage?: string; allowPtyInjection?: boolean } | undefined;
}

/**
 * Live interactive agent handle (real terminal or PTY) owned by the CLI. The
 * supervisor binds to it exactly like the initially attached child, so the
 * resumed conversation is rendered to — and typed into by — the same terminal.
 */
export interface InteractiveAttach {
  pid?: number;
  write(data: string): void;
  onRaw(cb: (chunk: Buffer | string) => void): void;
  onExit(cb: (info: { code: number | null; signal: string | null }) => void): void;
  cleanup(): void;
}

const LOW_CONFIDENCE_REPEAT_LIMIT = 3;
/** bytes of agent output that count as "the resumed agent acted on our continuation" */
const CONFIRM_MIN_OUTPUT_BYTES = 40;
/** Consecutive persistence failures tolerated BEFORE the degraded state is entered. */
const PERSISTENCE_FAILURE_LIMIT = 5;
/** Backoff band for persistence-failure heartbeats (bounded, jittered). */
const PERSISTENCE_RETRY_MIN_MS = 1_000;
const PERSISTENCE_RETRY_MAX_MS = 2_000;
/** Grace period before a terminal session's still-alive child is killed. */
const TERMINAL_CHILD_GRACE_MS = 30_000;
/**
 * Full-screen TUIs can leave a quota notice's reset-time fragment without a
 * trailing newline indefinitely (static dialog). Poll the live tail so a
 * pending interruption is completed while the session is still running.
 * The tail must remain byte-stable (modulo ANSI/whitespace repaints) for
 * INTERACTIVE_TAIL_STABLE_MS before it is flushed: that keeps actively
 * streaming text buffered so a reset time appearing later in the same logical
 * line is still associated instead of being orphaned by an early flush.
 */
const INTERACTIVE_TAIL_POLL_MS = 250;
const INTERACTIVE_TAIL_STABLE_MS = 500;

export class SessionSupervisor {
  private outputBytes = 0;
  /** stderr carry-over; stderr is NEVER evidence of delivery or completion. */
  private stderrBuf = "";
  private activeChildPid?: number;
  /** Monotonic child token: only the newest child's exit mutates state. */
  private childToken = 0;
  private fpAtQuota?: WorkspaceFingerprint;
  private lowConfidenceRepeat = 0;
  private childKiller?: () => void;
  /** Handle for verified control-plane termination (cancel/pause). */
  private activeProc?: { exited: Promise<{ code: number | null; signal: string | null }> };
  /** Live interactive attach currently owning the terminal (for same-window Continue). */
  private activeAttach?: InteractiveAttach;
  /** Resume op sent by typing into the open TUI; confirmed by later output. */
  private pendingTuiConfirm?: string;
  /** Set synchronously by stop/forceStop so an in-flight launch cannot resurrect the session. */
  private stopping = false;
  /** Pending CLI wait: resolved with the newly attached TUI (or undefined to exit). */
  private reattachWaiter?: { resolve: (attach: InteractiveAttach | undefined) => void };
  /** Reattached TUI delivered before the CLI parked its wait (wake raced the exit loop). */
  private pendingReattach?: InteractiveAttach;
  /** When the session reached a terminal state while its child was still alive. */
  private terminalAtMs?: number;
  /**
   * Interactive terminal event accumulator: reassembles multiline provider
   * interruption messages (the real Codex quota message spans two lines) across
   * chunks, ANSI codes and CRLF, deduplicates terminal redraws, and yields ONE
   * logical event with the associated reset time. Recreated per child launch.
   */
  private interactiveAccumulator?: InteractiveEventAccumulator;
  /**
   * Set when a wake was refused because the original interactive TUI was still
   * alive (two-agents guard). Once that exact child exits, the durable wake
   * plan must resume the same conversation automatically — parking forever in
   * WAITING_FOR_USER after the TUI closes would violate the README contract.
   * In-memory on purpose: a supervisor restart while parked still requires an
   * explicit resume (the safety rule for manually-parked sessions).
   */
  private resumeAfterLiveChildExit = false;
  /** True only during an explicit, verified idle-quota TUI handoff. */
  private handoffInProgress = false;
  /** Last byte observed from the current child; gates the safe handoff. */
  private lastAgentOutputAtMs = 0;

  /** Original task prompt (in-memory only). Set by the manager from RunSpec. */
  taskPrompt?: string;
  /** Per-session adapter args (user intent for THIS run; overrides provider defaults). */
  adapterArgs?: string[];

  /** Effective adapter argv for launches: per-session override > provider defaults. */
  private adapterArgsForLaunch(): string[] {
    return mergeAdapterArgs(
      this.ctx.config.providers[this.res.provider]?.adapterArgs,
      this.adapterArgs ?? this.res.adapterArgs,
    );
  }

  private get log(): Logger { return this.ctx.log; }

  constructor(private ctx: SupervisorContext, public session: SessionRecord) {
    this.satisfiedQuotaResetAtMs = session.satisfiedResetAtMs;
  }

  private get res(): SessionRecord {
    this.session = this.ctx.store.getSession(this.session.id) ?? this.session;
    return this.session;
  }

  /* ================= lifecycle ================= */

  async  start(): Promise<void> {
    const { store, scheduler, clock } = this.ctx;
    if (!store.claimSession(this.session.id, { heartbeatMs: 15_000 })) {
      // Ownership conflict: the other supervisor's session
      // must not be mutated into FAILED just because we failed to claim it.
      const owner = store.ownerInfo(this.session.id);
      this.log.warn("refusing to start: session already owned by a live supervisor", { sessionId: this.session.id, ownerPid: owner?.pid });
      store.audit("ownership-conflict", `session=${this.session.id} already owned by pid ${owner?.pid} on ${owner?.host ?? "(remote)"}; existing session state left untouched`);
      throw new Error(`already owned by another running supervisor (pid ${owner?.pid}); stopping does not affect that supervisor`);
    }
    scheduler.schedule(this.session.id, clock.nowMs() + 5_000, "heartbeat", () => { void this.heartbeatTick(); });
    store.audit("supervisor-start", `session=${this.session.id}`);

    const res = this.res;
    // Durable two-agents-guard plan: a wake was refused because the original
    // interactive TUI was still alive. That plan must survive a daemon restart.
    // If the child is now gone, re-arm the EXACT saved conversation; if it is
    // still alive, keep ownership + heartbeat and wait for it to close. No
    // second agent is ever launched while the verified pid is alive.
    if (res.state === "WAITING_FOR_USER" && res.resumeAfterChildExit === true) {
      this.resumeAfterLiveChildExit = true;
      if (res.detachPid && isPidAlive(res.detachPid)) {
        store.audit("waiting-original-child-restored", `session=${res.id} pid=${res.detachPid}; polling for exit, no duplicate agent`);
        this.rearmHeartbeat();
        return;
      }
      if (res.detachPid) store.updateSession(res.id, { detachPid: undefined });
      if (res.nextWakeAtMs !== undefined && this.apply({
        state: "WAITING_FOR_RESET",
        reason: "original interactive agent is gone; restored the durable exact-session plan",
        resumeAfterChildExit: false,
      })) {
        const due = Math.max(clock.nowMs() + 100, res.nextWakeAtMs);
        scheduler.schedule(res.id, due, "quota-reset", () => { void this.wakeCheck("restored original-child plan"); });
        store.audit("resume-armed-after-restart", `session=${res.id}; persisted plan restored`);
        this.rearmHeartbeat();
        return;
      }
      store.audit("waiting-original-child-no-plan", `session=${res.id}; flag persisted but no wake time remains`);
      this.rearmHeartbeat();
      return;
    }
    if (isTerminal(res.state) || res.state === "PAUSED" || res.state === "WAITING_FOR_USER") {
      // Other user-controlled states must never be auto-adopted by a restarted
      // supervisor: PAUSED means the user stopped supervision, and a parked
      // WAITING_FOR_USER session without a durable plan needs a human decision.
      // Releasing the claim keeps the session resumable via the explicit CLI.
      scheduler.cancel(this.session.id);
      store.releaseSession(this.session.id);
      store.audit("supervisor-start-skipped", `session=${this.session.id} state=${res.state}; requires explicit user action`);
      this.log.info("supervisor start skipped: session requires explicit user action", { sessionId: this.session.id, state: res.state });
      return;
    }
    if (res.manualWake) {
      // One-shot manual resume intent survived a restart/handoff: replace the
      // reload wake with an immediate attempt (the flag itself is consumed by
      // wakeCheck, so exactly one authorized continuation follows).
      scheduler.schedule(this.session.id, clock.nowMs() + 100, "quota-reset", () => { void this.wakeCheck("manual resume requested"); });
    }
    if (res.state === "WAITING_FOR_RESET" || (res.state === "INITIALIZING" && res.sessionRef)) {
      // Recovery path after supervisor restart.
      // Restore the persisted quota-pause fingerprint (Bug 7): without it a
      // restarted supervisor would skip external-change detection entirely.
      const fpRaw = (this.res as SessionRecordWithMeta).fpAtQuota ?? (this.session as SessionRecordWithMeta).fpAtQuota;
      if (!this.fpAtQuota && fpRaw) {
        try { this.fpAtQuota = JSON.parse(fpRaw) as WorkspaceFingerprint; } catch { /* corrupt fp: ignore, proceed with fresh capture */ }
      }
      const nextWake = res.nextWakeAtMs ?? (res.resetAtMs
        ? res.resetAtMs + this.ctx.config.resumeSafetyMarginMs + this.ctx.config.postResetExtraDelayMs
        : clock.nowMs() + this.ctx.config.retry.noResetTimeDelayMs);
      this.apply({
        state: "WAITING_FOR_RESET",
        reason: "restored persisted session; wake time reloaded",
        nextWakeAtMs: nextWake,
        wakeReason: "recovered after restart",
      });
      // Persisting the wake is not enough: the in-process timer must be
      // recreated or a restarted daemon would own the session with no timer.
      this.ctx.scheduler.schedule(res.id, Math.max(clock.nowMs() + 100, nextWake), "quota-reset", () => {
        void this.wakeCheck("recovered after restart");
      });
      this.rearmHeartbeat();
      return;
    }
    if (["RUNNING", "RESUMING", "CHECKING_AVAILABILITY", "RATE_LIMITED"].includes(res.state)) {
      // Restart reconciliation for interrupted transitional states: never
      // blindly restart — verify what happened, then resume only when safe.
      await this.reconcileInterrupted();
      return;
    }
    // Fresh launch.
    await this.launch("fresh", undefined);
  }

  /**
   * Re-arm exactly one heartbeat timer (reason-keyed; the scheduler cancels a
   * pending "heartbeat" before scheduling, so duplicates are impossible).
   * Terminal sessions are only re-armed while their child is still alive so
   * the reaper can verify/kill it; ownership is never silently dropped while
   * an agent process may still be running.
   */
  private rearmHeartbeat(delayMs = 5_000): void {
    if (isTerminal(this.res.state) && !this.activeChildPid) return;
    this.ctx.scheduler.schedule(this.session.id, this.ctx.clock.nowMs() + delayMs, "heartbeat", () => { void this.heartbeatTick(); });
  }

  /**
   * Supervise an ALREADY-SPAWNED interactive child (the CLI attach path).
   * Avoids double-launching the agent TUI: one process is both the user's
   * terminal session and the supervised child.
   */
  async startWithAttach(attach: InteractiveAttach): Promise<void> {
    const { store, scheduler, clock } = this.ctx;
    if (this.stopping || isTerminal(this.res.state) || this.res.state === "PAUSED" || this.res.state === "WAITING_FOR_USER") {
      store.audit("supervisor-start-skipped", `session=${this.session.id} state=${this.res.state} (attached interactive)`);
      this.log.info("attached supervisor start skipped: session requires explicit user action", { sessionId: this.session.id, state: this.res.state });
      return;
    }
    if (!store.claimSession(this.session.id, { heartbeatMs: 15_000 })) {
      this.fail("already owned by another running supervisor");
      return;
    }
    store.audit("supervisor-start", `session=${this.session.id} (attached interactive)`);
    scheduler.schedule(this.session.id, clock.nowMs() + 5_000, "heartbeat", () => { void this.heartbeatTick(); });

    if (!this.apply({ state: "RUNNING", reason: "attached interactive agent running" })) {
      store.audit("supervisor-start-skipped", `session=${this.session.id} state=${this.res.state}; transition rejected (attached interactive)`);
      store.releaseSession(this.session.id);
      return;
    }
    this.wireAttach(attach);
  }

  /**
   * Bind the supervisor to a live interactive child (initial attach or TUI
   * reattach). Extracted from startWithAttach so both paths use identical
   * token/exit/accounting semantics.
   */
  private wireAttach(attach: InteractiveAttach): void {
    const { store } = this.ctx;
    const token = ++this.childToken;
    this.activeChildPid = attach.pid;
    this.activeAttach = attach;
    this.pendingTuiConfirm = undefined;
    this.interactiveAccumulator = undefined; // one accumulator per child generation
    this.activeProc = { exited: new Promise(resolve => attach.onExit(exit => resolve(exit))) };
    if (attach.pid) store.updateSession(this.session.id, { detachPid: attach.pid });
    this.outputBytes = 0;
    this.stderrBuf = "";
    this.lineBuf = ""; // never carry a previous child's screen tail into a reattach
    this.tailKey = undefined;
    this.tailKeySince = 0;
    this.lastAgentOutputAtMs = this.ctx.clock.nowMs();
    this.handoffInProgress = false; // new validated generation is now owned here

    attach.onRaw(chunk => {
      if (token !== this.childToken) return;
      const s = String(chunk);
      this.lastAgentOutputAtMs = this.ctx.clock.nowMs();
      this.outputBytes += s.length;
      // A same-window "Continue" delivery is confirmed by output arriving in
      // the still-open TUI afterwards (same evidence rule as headless streams).
      if (this.pendingTuiConfirm && this.outputBytes > CONFIRM_MIN_OUTPUT_BYTES) {
        const opId = this.pendingTuiConfirm;
        this.pendingTuiConfirm = undefined;
        const op = this.ctx.store.resumeOp(opId);
        if (op && op.state === "sent-unconfirmed") {
          this.ctx.coordinator.markConfirmed(op);
          if (this.res.state === "RESUMING") {
            this.apply({ state: "RUNNING", reason: "resumed agent output observed; continuation confirmed" });
          }
        }
      }
      // Interactive TUIs redraw heavily; classify per line but only react to strong signals.
      this.feedInteractiveText(s);
    });
    this.stopInteractiveTailPoll();
    const tailPoll = setInterval(() => {
      if (token !== this.childToken) return;
      // A static dialog may have produced complete newline-terminated rows and
      // then gone idle. Emit the bounded no-reset event so automatic recovery
      // starts; a later reset line still enriches the same plan.
      const expired = this.interactiveAccumulator?.flushExpired();
      if (expired) this.applyEvent(expired);
      const rest = this.lineBuf;
      const key = stableTailKey(rest);
      if (!key) {
        this.tailKey = undefined;
        this.tailKeySince = 0;
        return;
      }
      const now = Date.now();
      if (key !== this.tailKey) {
        // Still changing (streaming/repainting): keep buffering; a reset time
        // later in the same logical line must not be orphaned by an early flush.
        this.tailKey = key;
        this.tailKeySince = now;
        return;
      }
      if (now - this.tailKeySince < INTERACTIVE_TAIL_STABLE_MS) return;
      if (!this.ensureAccumulator().wantsEarlyFlush(rest)) return;
      this.flushInteractiveTail();
    }, INTERACTIVE_TAIL_POLL_MS);
    tailPoll.unref?.();
    this.interactiveTailPoll = tailPoll;
    attach.onExit(info => {
      if (token !== this.childToken) return;
      if (this.activeAttach === attach) this.activeAttach = undefined;
      this.pendingTuiConfirm = undefined;
      this.stopInteractiveTailPoll();
      this.flushInteractiveTail(); // classify a newline-less final screen before flushing
      this.flushInteractive(); // emit any buffered interruption tail
      store.audit("agent-exit", `session=${this.session.id} code=${info.code} signal=${info.signal}`);
      void this.onAgentExit(info, "interactive");
    });
  }

  private interactiveTailPoll?: ReturnType<typeof setInterval>;
  /** Last observed live-tail identity + when it last changed (flush only when settled). */
  private tailKey?: string;
  private tailKeySince = 0;

  private stopInteractiveTailPoll(): void {
    if (!this.interactiveTailPoll) return;
    clearInterval(this.interactiveTailPoll);
    this.interactiveTailPoll = undefined;
  }

  /**
   * CLI wait after the attached TUI exits: resolves with the reattached TUI
   * when an automatic resume fires, or undefined when the session no longer
   * wants an interactive child (terminal, paused, blocked on the user, or the
   * feature is unavailable). WAITING_FOR_RESET/RATE_LIMITED keep waiting.
   */
  async waitForInteractiveAttach(): Promise<InteractiveAttach | undefined> {
    const { adapter, config } = this.ctx;
    if (!this.ctx.reattachInteractive || !config.resume.reopenTui || adapter.capabilities.interactiveResumePrompt !== true) return undefined;
    const res = this.res;
    if (this.stopping || isTerminal(res.state) || res.state === "PAUSED" || res.state === "WAITING_FOR_USER") return undefined;
    if (this.pendingReattach) {
      const attach = this.pendingReattach;
      this.pendingReattach = undefined;
      return attach;
    }
    return new Promise<InteractiveAttach | undefined>(resolve => { this.reattachWaiter = { resolve }; });
  }

  /** Resolve a parked CLI wait exactly once (attach delivered, or exit). */
  private resolveReattachWaiter(attach?: InteractiveAttach): void {
    const waiter = this.reattachWaiter;
    this.reattachWaiter = undefined;
    if (waiter) waiter.resolve(attach);
    else if (attach) this.pendingReattach = attach; // wake raced the CLI exit loop
  }

  /** Heartbeat tick serialization: never two overlapping ticks for this session. */
  private tickInFlight = false;
  /** Wake serialization: a quota-reset timer and the heartbeat watchdog may both
   * fire near-simultaneously — exactly ONE wakeCheck execution may run at a
   * time, or two racing resume deliveries could be committed. */
  private wakeInFlight = false;
  private persistenceFailures = 0;
  private degradedNotified = false;

  async heartbeatTick(): Promise<void> {
    const { scheduler, clock, store } = this.ctx;
    if (this.tickInFlight) return; // prevent overlapping executions while a tick awaits
    this.tickInFlight = true;
    try {
      if (isTerminal(this.res.state) && !this.activeChildPid) { store.releaseSession(this.session.id); return; }
      try {
        store.heartbeat(this.session.id);
        const wasDegraded = this.persistenceFailures > 0;
        this.persistenceFailures = 0; // any successful write ends the degraded band
        if (wasDegraded) {
          this.degradedNotified = false;
          this.log.info("persistence recovered; heartbeat cadence restored", { sessionId: this.session.id });
          store.audit("persistence-recovered", `session=${this.session.id}`);
        }
      } catch (e) {
        // Persistence error: NEVER fatal. Classify, log once, retry on a
        // bounded band, and keep every independent quota-reset timer running.
        this.persistenceFailures++;
        this.log.warn(
          this.persistenceFailures > 1 ? `heartbeat persistence still failing (${this.persistenceFailures}/${PERSISTENCE_FAILURE_LIMIT})`
          : "heartbeat persistence failed; supervisor stays alive and will retry",
          { sessionId: this.session.id, error: (e as Error).message });
        const delay = PERSISTENCE_RETRY_MIN_MS + Math.floor(Math.random() * (PERSISTENCE_RETRY_MAX_MS - PERSISTENCE_RETRY_MIN_MS));
        scheduler.schedule(this.session.id, clock.nowMs() + delay, "heartbeat", () => { void this.heartbeatTick(); });
        if (this.persistenceFailures >= PERSISTENCE_FAILURE_LIMIT && !this.degradedNotified) {
          this.degradedNotified = true;
          // Safe degraded state: no continuation launches, no ownership
          // assumptions, no rewrites — history and the quota plan stay durable;
          // probes continue every ~2s until SQLite becomes available again.
          try {
            store.audit("persistence-degraded", `session=${this.session.id} after ${this.persistenceFailures} failed writes; continuing probes without launching continuations`);
          } catch { /* audit best-effort */ }
          this.ctx.notifier.notify("persistence-degraded",
            `state database unavailable for ${this.res.provider} session ${this.session.id.slice(0, 8)} — supervision paused in degraded mode, the session will resume monitoring automatically when SQLite is reachable`);
          this.log.error(
            "state database persistently unavailable; entering degraded mode " +
            "(no auto-continuation while state cannot be persisted; existing session plan preserved)",
            { sessionId: this.session.id, error: (e as Error).message });
        }
        return;
      }
      // In degraded mode (failures just cleared below the limit) skip
      // continuation work until one clean write cycle passed.
      if (this.persistenceFailures > 0) return; // wait for a clean cycle (never reached: set to 0 above)
      if (isTerminal(this.res.state)) {
        // The session reached a terminal state while its child was still
        // alive. Keep ownership (and heartbeat) until the child is verifiably
        // gone, then release — otherwise a later daemon could adopt the
        // session while the old agent still runs on the same workspace.
        await this.reapTerminalChild();
        return;
      }
      // Cross-process control plane: execute any pending CLI cancel/pause first.
      await this.applyControlRequests();
      const res = this.res;
      // Durable two-agents-guard poll after restart: this supervisor did not
      // spawn the original TUI and cannot observe its exit event, so liveness
      // is checked here. A dead pid re-arms the saved exact conversation; a
      // live pid keeps the plan parked and is never duplicated.
      if (res.state === "WAITING_FOR_USER" && res.resumeAfterChildExit === true) {
        if (res.detachPid && !isPidAlive(res.detachPid)) {
          store.updateSession(res.id, { detachPid: undefined });
          if (res.nextWakeAtMs !== undefined && this.apply({
            state: "WAITING_FOR_RESET",
            reason: "original interactive agent exited; resuming the durable exact-session plan",
            resumeAfterChildExit: false,
          })) {
            const due = Math.max(clock.nowMs() + 100, res.nextWakeAtMs);
            scheduler.schedule(res.id, due, "quota-reset", () => { void this.wakeCheck("original agent closed"); });
            store.audit("resume-armed-after-child-exit", `session=${res.id} pid=${res.detachPid}; original process gone`);
          }
        }
        this.rearmHeartbeat();
        return;
      }
      if (res.state === "WAITING_FOR_RESET" && res.nextWakeAtMs && clock.nowMs() >= res.nextWakeAtMs) {
        await this.wakeCheck("quota-reset-watchdog");
        // wakeCheck does not reliably re-arm the heartbeat on
        // every path (all of its exits return without scheduling). Without
        // this explicit re-arm, any overdue-quota wake leaves the supervised
        // session permanently unmonitored: no ownership heartbeat (CLI control
        // hang), no retries, no recovery. Re-arm ALL nonterminal wake outcomes
        // here; terminal outcomes never re-arm.
        this.rearmHeartbeat();
        return;
      }
      this.rearmHeartbeat();
    } catch (e) {
      // Absolute backstop: a bug or OS error in any step (control plane, wake
      // check, state write) must not terminate the supervisor process.
      this.log.error("heartbeat tick failed; supervisor stays alive and retries", { sessionId: this.session.id, error: (e as Error).message });
      try {
        scheduler.schedule(this.session.id, clock.nowMs() + PERSISTENCE_RETRY_MIN_MS, "heartbeat", () => { void this.heartbeatTick(); });
      } catch {
        this.log.error("could not reschedule heartbeat after tick failure", { sessionId: this.session.id });
      }
    } finally {
      this.tickInFlight = false;
    }
  }

  /**
   * Terminal sessions whose child is still alive are not "done": the child is
   * an orphaned agent client. Keep ownership while giving it a short grace
   * window to exit on its own, then kill and verify before releasing.
   */
  private async reapTerminalChild(): Promise<void> {
    const { store, clock, scheduler } = this.ctx;
    const pid = this.activeChildPid;
    if (!pid) {
      this.terminalAtMs = undefined;
      store.releaseSession(this.session.id);
      return;
    }
    if (!isPidAlive(pid)) {
      this.activeChildPid = undefined;
      this.activeProc = undefined;
      this.childKiller = undefined;
      this.terminalAtMs = undefined;
      store.updateSession(this.session.id, { detachPid: undefined });
      store.releaseSession(this.session.id);
      return;
    }
    const since = this.terminalAtMs ?? clock.nowMs();
    this.terminalAtMs = since;
    if (clock.nowMs() - since < TERMINAL_CHILD_GRACE_MS) {
      this.rearmHeartbeat();
      return;
    }
    const r = await killTreePid(pid, 5_000);
    store.audit("terminal-child-kill", `session=${this.session.id} pid=${pid} killed=${r.killed} (${r.detail})`);
    if (isPidAlive(pid)) {
      store.updateSession(this.session.id, { lastError: `terminal session child pid ${pid} did not exit after kill — ${r.detail}` });
      scheduler.schedule(this.session.id, clock.nowMs() + 5_000, "heartbeat", () => { void this.heartbeatTick(); });
      return;
    }
    this.activeChildPid = undefined;
    this.activeProc = undefined;
    this.childKiller = undefined;
    this.terminalAtMs = undefined;
    store.updateSession(this.session.id, { detachPid: undefined });
    store.releaseSession(this.session.id);
  }

  async stop(_cancel?: boolean): Promise<{ verified: boolean; detail: string }> {
    const { scheduler, store } = this.ctx;
    this.stopping = true;
    this.resolveReattachWaiter(undefined); // a parked CLI wait must not outlive teardown
    this.pendingReattach = undefined;
    this.flushInteractive(); // no buffered interruption may be lost at teardown
    scheduler.cancel(this.session.id);
    // Real teardown: tree-kill the supervised child and VERIFY it is gone;
    // releasing ownership without that would leak a running agent client
    // (never report success on a DB write alone).
    const pid = this.activeChildPid;
    let verified = true;
    let detail = "no child process";
    if (pid) {
      const r = await killTreePid(pid, 5_000);
      detail = `child pid ${pid}: ${r.detail}`;
      verified = !isPidAlive(pid);
      store.audit("child-tree-kill", `session=${this.session.id} pid=${pid} killed=${r.killed} (${r.detail})`);
      this.childKiller?.(); // belt & suspenders for attach-path wrappers
    }
    if (!verified) {
      // The child was NOT verifiably terminated: keep ownership and process
      // metadata so a retried control request / intervention still routes here.
      this.stopping = false;
      store.updateSession(this.session.id, { lastError: `supervisor stop did not verify child termination — ${detail}` });
      store.audit("supervisor-stop-unverified", `session=${this.session.id} (${detail}); ownership and pid metadata PRESERVED`);
      return { verified: false, detail };
    }
    this.activeChildPid = undefined;
    this.childKiller = undefined;
    this.activeProc = undefined;
    this.terminalAtMs = undefined;
    store.releaseSession(this.session.id);
    store.audit("supervisor-stop", `session=${this.session.id} (${detail})`);
    return { verified: true, detail };
  }

  /**
   * Restart reconciliation for a session left in a transitional state by a
   * crashed/restarted supervisor (orphan recovery).
   * Conservative ladder:
   *   1. the original child process was checked before anything is re-run;
   *   2. a still-alive child is NEVER duplicated — the session is parked for
   *      human review while the agent keeps its pid recorded;
   *   3. delivery happens through the at-most-once coordinator, so an unclear
   *      continuation parks instead of re-sending blindly;
   *   4. only then is the work continued (exact-session resume when the
   *      provider thread exists; fresh prompt re-delivery when it does not;
   *      park when nothing persisted can be re-delivered safely).
   */
  private async reconcileInterrupted(): Promise<void> {
    const { store, clock, scheduler, config, notifier, coordinator } = this.ctx;
    const res = this.res;
    if (res.detachPid && isPidAlive(res.detachPid)) {
      store.audit("recovery-parked", `session=${res.id} supervisor crashed while agent pid ${res.detachPid} is STILL running`);
      this.apply({
        state: "WAITING_FOR_USER",
        reason: `supervisor crashed while agent (pid ${res.detachPid}) is still running; the agent was left untouched — verify it manually, then resume`,
        lastError: undefined,
      });
      return;
    }
    if (res.detachPid) store.updateSession(res.id, { detachPid: undefined });

    // Crash recovery MUST honor the same delivery policy as a normal wake:
    // recovery is automatic resumption, so it may not bypass the budget,
    // retry limits, workspace continuity, or the autoResume/manualOnly/dryRun
    // modes. The one-shot manualWake intent remains its own authorization.
    if (res.budgetExpiresAtMs && clock.nowMs() > res.budgetExpiresAtMs) {
      store.audit("recovery-paused-budget", `session=${res.id}`);
      this.apply({ state: "PAUSED", reason: "unattended budget exhausted" });
      scheduler.cancelReason(res.id, "quota-reset");
      return;
    }
    if (res.retryCount >= config.retry.maxRetriesPerInterruption || res.usageWindow >= config.retry.maxUsageWindows) {
      if (this.humanize({ kind: "UNKNOWN_ERROR", confidence: 1, source: "inference", summary: "retry budget exhausted; manual resumption required", rulesetVersion: 0 })) {
        notifier.notify("recovery-failed", `session ${res.id.slice(0, 8)} needs manual resume`);
      }
      return;
    }
    // The quota-pause fingerprint is only meaningful when the agent has not
    // run since it was captured. A RUNNING/RESUMING crash may have left the
    // agent's own writes in the workspace, so continuity is only checked when
    // a fingerprint was actually persisted (crash during/around a quota wake).
    const fpRaw = (res as SessionRecordWithMeta).fpAtQuota;
    if (!this.fpAtQuota && fpRaw) {
      try { this.fpAtQuota = JSON.parse(fpRaw) as WorkspaceFingerprint; } catch { /* corrupt fp: ignore */ }
    }
    if (this.fpAtQuota && fingerprintDiffers(this.fpAtQuota, fingerprint(res.workspace))) {
      if (this.humanize({ kind: "UNKNOWN_ERROR", confidence: 1, source: "inference", summary: "workspace changed externally while waiting; continuity not guaranteed", rulesetVersion: 0 })) {
        notifier.notify("recovery-failed", "workspace changed while waiting — manual review required");
      }
      return;
    }

    const manualAttempt = res.manualWake === true;
    if (manualAttempt) store.updateSession(res.id, { manualWake: false }); // consume: exactly one attempt
    if (config.dryRun) {
      store.audit("dry-run-recovery", `session=${res.id}`);
      this.log.info("[dry-run] recovery resume would happen now", { sessionId: res.id });
      this.apply({ state: "PAUSED", reason: "dry-run: recovery plan verified, no delivery made" });
      scheduler.cancelReason(res.id, "quota-reset");
      return;
    }
    if (!manualAttempt && (config.manualOnly || !config.autoResume)) {
      this.humanize({ kind: "UNKNOWN_ERROR", confidence: 1, source: "inference",
        summary: config.manualOnly ? "manual-only mode (automatic recovery disabled; use `limitless resume <id>` for one authorized attempt)" : "auto-resume not enabled (run `limitless resume <id>` or enable autoResume)", rulesetVersion: 0 });
      return;
    }

    // Unclear continuation delivery (case D FIRST): the at-most-once
    // coordinator decides — wait-for-user when the previous op is
    // sent-unconfirmed without confirming evidence, never a blind resend.
    const decision = coordinator.decide(res);
    if (decision.action === "wait-for-user") {
      this.apply({ state: "WAITING_FOR_USER", reason: decision.reason, lastError: decision.reason });
      return;
    }
    if (res.sessionRef) {
      // Exact-session restoration (case A): a provider-supported resume does
      // NOT require the original prompt — the continuation prompt is the
      // adapter's, and the conversation identity is the saved sessionRef.
      // The old rule ("no prompt → park") stranded interactive sessions whose
      // prompt was deliberately not persisted.
      if (!res.taskPrompt) {
        this.log.info("recovery: exact-session restore without a persisted prompt (sessionRef present)", { sessionId: res.id, sessionRef: res.sessionRef });
      }
      await this.deliverResume();
      return;
    }
    if (res.taskPrompt) {
      // Fresh task delivery (case B): no provider thread to keep continuity,
      // but the original task IS persisted — the coordinator has already
      // reconciled uncertain prior deliveries above, so re-delivery of the
      // task itself is not an unconfirmed continuation resend.
      await this.launch("fresh", undefined);
      return;
    }
    // Neither persisted (case C): nothing safe to (re)deliver — park for
    // manual resumption instead of guessing.
    this.apply({ state: "WAITING_FOR_USER", reason: "supervisor crashed; no persisted task prompt and no provider conversation id — resume manually", lastError: undefined });
  }

  /**
   * Cross-process control plane: the CLI writes a control_requests
   * row; the OwNING supervisor — the authoritative process lifecycle owner —
   * executes it here from its ≤5s heartbeat tick and records a VERIFIED
   * outcome. The CLI never merely flips DB rows for a live owner.
   */
  async applyControlRequests(): Promise<void> {
    const { store } = this.ctx;
    const req = store.takePendingControl(this.session.id);
    if (!req) return;
    if (req.action === "resume") {
      const r = await this.resumeNow("resume by user (control channel)");
      store.completeControl(req.id, r.ok ? "done" : "failed", r.detail);
      return;
    }
    const target = req.action === "cancel" ? "CANCELLED" : "PAUSED";
    const reason = req.action === "cancel"
      ? "cancelled by explicit user request (cross-process control channel)"
      : "paused by explicit user request (cross-process control channel)";
    store.audit("cancel-requested", `session=${this.session.id} actor=user source=control-channel action=${req.action}`);
    const r = await this.forceStop(target, reason);
    store.completeControl(req.id, r.verified ? "done" : "failed", r.detail);
  }

  /**
   * One authorized manual continuation attempt, executed by the process that
   * already owns this session. Consumes the one-shot manualWake intent and
   * reports the OUTCOME (delivery/park), not a mere DB write.
   */
  async resumeNow(reason: string): Promise<{ ok: boolean; detail: string }> {
    const { clock } = this.ctx;
    const res = this.res;
    if (this.stopping) return { ok: false, detail: "supervisor is stopping; manual resume refused" };
    if (isTerminal(res.state)) return { ok: false, detail: `session already terminal (${res.state})` };
    if (res.state === "RUNNING" || res.state === "RESUMING" || res.state === "CHECKING_AVAILABILITY") {
      return { ok: true, detail: "supervised agent already active; continuing to supervise it here" };
    }
    if (!this.apply({
      state: "WAITING_FOR_RESET",
      reason,
      wakeReason: "manual resume requested",
      manualWake: true,
      nextWakeAtMs: clock.nowMs(),
    })) {
      return { ok: false, detail: `manual resume rejected by state machine (state=${this.res.state})` };
    }
    await this.wakeCheck(reason);
    const after = this.res;
    if (after.state === "RESUMING" || after.state === "RUNNING") {
      return { ok: true, detail: "continuation delivered; supervision continues here" };
    }
    return { ok: false, detail: `resume attempt did not continue (state=${after.state}, reason=${after.stateReason ?? ""})` };
  }

  /** Terminate to a terminal/paused target with tree-kill + exit verification. */
  async forceStop(target: "CANCELLED" | "PAUSED", reason: string): Promise<{ verified: boolean; detail: string }> {
    const { store, scheduler, clock } = this.ctx;
    this.stopping = true;
    this.resolveReattachWaiter(undefined);
    this.pendingReattach = undefined;
    scheduler.cancel(this.session.id);
    const pid = this.activeChildPid;
    let verified = true;
    let detail = "no child process";
    if (pid) {
      const r = await killTreePid(pid, 5_000);
      detail = `child pid ${pid}: ${r.detail}`;
      if (r.killed) {
        if (this.activeProc) {
          const loser = { code: null as number | null, signal: "killed-by-controller" };
          const win = await Promise.race([this.activeProc.exited, new Promise<typeof loser>(resolve => setTimeout(() => resolve(loser), 2_000))]);
          if (win === loser) { verified = false; detail += "; exit event not observed"; }
        }
      }
      // A kill that reports false can still have won the race; the pid is the
      // only source of truth. Never report success on `killed` alone.
      if (isPidAlive(pid)) { verified = false; detail += "; pid still alive"; }
    }
    if (!verified) {
      // Failed-termination coherence: the DB must never say
      // the agent is stopped while the process is still alive. Keep the prior
      // state and ownership, record the failure, cancel every future wake, and
      // keep the heartbeat alive so a retried control request still reaches us.
      this.stopping = false;
      store.updateSession(this.session.id, {
        lastError: `${reason} NOT completed: ${detail}`,
        nextWakeAtMs: undefined,
        wakeReason: undefined,
        manualWake: false,
      });
      store.audit(`control-${target.toLowerCase()}-unverified`, `session=${this.session.id} (${detail}); session state LEFT UNCHANGED at ${this.res.state}`);
      scheduler.schedule(this.session.id, clock.nowMs() + 1_000, "heartbeat", () => { void this.heartbeatTick(); });
      return { verified: false, detail: `termination not verified — ${detail}; session left in ${this.res.state}` };
    }

    this.activeChildPid = undefined;
    this.activeProc = undefined;
    this.childKiller = undefined;
    this.terminalAtMs = undefined;
    store.updateSession(this.session.id, { state: target, stateReason: reason, nextWakeAtMs: undefined, wakeReason: undefined, detachPid: undefined, manualWake: false });
    store.releaseSession(this.session.id);
    store.audit(`control-${target.toLowerCase()}`, `session=${this.session.id} verified (${detail})`);
    return { verified, detail };
  }

  /* ================= launching / monitoring ================= */

  private async launch(kind: "fresh" | "resume", resumeOpts?: Omit<ResumeOptions, "sessionRef" | "continuation" | "workspace">): Promise<void> {
    const { adapter, store, config } = this.ctx;
    void resumeOpts;
    if (this.stopping) return;
    const mode = (kind === "resume" ? "non-interactive" : this.ctx.interactive ? "interactive" : "non-interactive") as "interactive" | "non-interactive";
    const adapterArgs = this.adapterArgsForLaunch();
    const binOverride = config.providers[this.res.provider]?.bin;
    // Providers with deterministic server-side ids receive one at launch, for
    // headless runs too (Gemini, Copilot). Providers that announce the id in
    // their stream leave this undefined; identity is captured from structured
    // output instead of being guessed.
    let sessionRef = this.res.sessionRef || (kind === "fresh" ? adapter.newSessionId?.() : undefined);

    if (!sessionRef && kind === "fresh" && mode === "interactive") {
      sessionRef = await precreateSessionRef({
        adapter,
        store,
        sessionId: this.session.id,
        workspace: this.res.workspace,
        adapterArgs,
        binOverride,
        log: this.log,
      });
      // Identity precreation is async; a stop may have landed meanwhile.
      if (this.stopping) {
        store.audit("launch-abandoned", `session=${this.session.id}; stop observed during identity precreation`);
        return;
      }
    }

    const opts = {
      workspace: this.res.workspace,
      // Fresh headless launches MUST carry the original task.
      // In interactive attach mode the CLI already delivers the prompt.
      prompt: kind === "fresh" && !this.ctx.interactive
        ? (this.taskPrompt ?? this.res.taskPrompt)
        : undefined,
      mode,
      adapterArgs,
      binOverride,
      sessionRef,
    };
    if (opts.sessionRef && !this.res.sessionRef) store.updateSession(this.session.id, { sessionRef: opts.sessionRef });
    // A resumed run starts a NEW turn: the previous interruption's lastKind is
    // historical. Keep it, and a provider that only signals completion by a
    // clean exit (OpenCode JSON, Copilot text) would be misread as "exited
    // after a quota report" even though the continuation worked. A genuine
    // quota during this turn re-sets lastKind when its event arrives.
    if (kind === "resume") {
      store.updateSession(this.session.id, { lastKind: undefined, lastError: undefined });
      this.res.lastKind = undefined;
    }
    let spec: LaunchSpec;
    try {
      spec = adapter.launch(opts);
    } catch (e) {
      // A provider that refuses this launch shape (e.g. TUI-only Freebuff in
      // non-interactive mode) must park, never crash the supervisor.
      const reason = `agent launch refused: ${(e as Error).message}`;
      store.audit("launch-refused", `session=${this.session.id}: ${reason}`);
      this.apply({ state: "WAITING_FOR_USER", reason, lastError: reason });
      return;
    }
    if (!this.apply({ state: "RUNNING", reason: "agent launched" })) {
      store.audit("launch-abandoned", `session=${this.session.id} state=${this.res.state}; launch not started (transition rejected)`);
      return;
    }
    store.updateSession(this.session.id, { masterArgv: spec.argv.join(" "), lastError: undefined });
    this.log.info("launching agent", { sessionId: this.session.id, argv: spec.argv.join(" "), cwd: spec.cwd, mode: opts.mode });
    await this.spawn(spec, opts.mode);
    // A stop may have landed while the child was spawning; the supervisor is
    // already torn down, so kill the fresh child instead of leaving an orphan.
    if (this.stopping) {
      const pid = this.activeChildPid;
      if (pid) {
        const kill = await killTreePid(pid, 5_000);
        if (isPidAlive(pid)) {
          store.updateSession(this.session.id, { lastError: `stop raced launch; child ${pid} could not be verified dead` });
          store.audit("launch-abandoned-race", `session=${this.session.id} pid=${pid} kill=${kill.detail}; child may still be alive`);
        } else {
          this.activeChildPid = undefined;
          this.activeProc = undefined;
          this.childKiller = undefined;
          store.audit("launch-abandoned-race", `session=${this.session.id} pid=${pid} verified dead after stop raced launch`);
        }
      }
    }
  }

  private async spawn(spec: { argv: string[]; cwd: string; usePty: boolean; streamFormat: "jsonl" | "text" }, mode: "interactive" | "non-interactive"): Promise<void> {
    const { store, clock } = this.ctx;
    const factory = new AgentProcessFactory(this.log);
    const { proc, onData, onErr } = await factory.spawn(spec);
    this.activeChildPid = proc.pid;
    this.activeProc = proc;
    const token = ++this.childToken;
    this.utf8acer = new Utf8ChunkDecoder();
    this.interactiveAccumulator = undefined; // one accumulator per child generation
    this.stderrBuf = "";
    this.childKiller = () => { try { proc.kill("SIGKILL"); } catch { /* gone */ } };
    if (proc.pid) store.updateSession(this.session.id, { detachPid: proc.pid });
    this.outputBytes = 0;
    this.lastAgentOutputAtMs = this.ctx.clock.nowMs();

    onData(chunk => { if (token === this.childToken && this.utf8acer) this.feedLines(chunk); });
    onErr(chunk => { if (token === this.childToken) this.handleStderr(chunk); });
    void clock;
    proc.exited.then(info => {
      if (token !== this.childToken) {
        // A previous child's late close must not disturb the current resume.
        this.log.debug("stale child exit ignored", { token, code: info.code });
        return;
      }
      this.feedLines(this.utf8acer?.final() ?? ""); // multi-byte tail, if any
      this.flushLines();
      this.flushInteractive(); // emit any buffered interruption tail
      void this.onAgentExit(info, mode);
    });
  }

  private utf8acer?: Utf8ChunkDecoder;

  private feedLines(chunk: Buffer | string): void {
    this.lineBuf += this.utf8acer?.feed(chunk) ?? String(chunk);
    const { lines, rest } = drainStreamBuffer(this.lineBuf);
    this.lineBuf = rest;
    for (const line of lines) {
      if (line.trim().length > 0) this.outputBytes += line.length;
      this.handleLineSafe(line);
    }
  }

  /** Flush any buffered partial line (called when the child exits). */
  private flushLines(): void {
    const rest = this.lineBuf;
    this.lineBuf = "";
    if (rest.trim().length === 0) return;
    this.outputBytes += rest.length;
    this.handleLineSafe(rest);
  }

  /**
   * Exception boundary for provider output.
   * `handleLine` runs synchronously inside a child-stream data callback: a
   * throw there is an UNCAUGHT EXCEPTION that terminates the whole supervisor
   * (observed: a SQLITE_BUSY fingerprint write inside prepareWait during a held
   * write lock killed the daemon and stranded a legitimate wake). A transient
   * persistence failure must instead retry the line shortly; the quota plan
   * and dedupe guards make re-processing the same line safe.
   */
  private handleLineSafe(line: string): void {
    try {
      this.handleLine(line);
    } catch (e) {
      this.log.error("provider output handling failed; line queued for retry (supervisor stays alive)", {
        sessionId: this.session.id, error: (e as Error).message, line: line.slice(0, 200),
      });
      if (this.pendingOutputRetry.length < 100) this.pendingOutputRetry.push(line);
      this.scheduleOutputRetry(1_000);
    }
  }

  private pendingOutputRetry: string[] = [];
  private outputRetryScheduled = false;

  private scheduleOutputRetry(delayMs: number): void {
    if (this.outputRetryScheduled || this.stopping) return;
    this.outputRetryScheduled = true;
    this.ctx.scheduler.schedule(this.session.id, this.ctx.clock.nowMs() + delayMs, "output-retry", () => {
      this.outputRetryScheduled = false;
      const lines = this.pendingOutputRetry.splice(0);
      for (const line of lines) {
        try {
          this.handleLine(line);
        } catch (e) {
          this.log.warn("provider output retry still failing", { sessionId: this.session.id, error: (e as Error).message });
          if (this.pendingOutputRetry.length < 100) this.pendingOutputRetry.push(line);
        }
      }
      if (this.pendingOutputRetry.length > 0) this.scheduleOutputRetry(2_000);
    });
  }

  /**
   * stderr is a DIAGNOSTIC channel: it must never confirm continuation
   * delivery, complete a session, or supply a session identity. It is still
   * inspected for hard auth failures so an expired credential parks instead of
   * retrying forever.
   */
  private handleStderr(chunk: Buffer | string): void {
    this.stderrBuf += String(chunk);
    const lines = this.stderrBuf.split(/\r?\n/);
    this.stderrBuf = lines.pop() ?? "";
    if (this.stderrBuf.length > 8000) this.stderrBuf = this.stderrBuf.slice(-8000);
    for (const line of lines) {
      if (line.trim().length === 0) continue;
      this.log.debug("agent stderr", { sessionId: this.session.id, line: line.slice(0, 400) });
      const ev = classify(this.res.provider as ProviderId, line);
      if (ev?.kind === "AUTH_EXPIRED" && ev.confidence >= 0.75) this.humanize(ev);
    }
  }

  private lineBuf = "";

  /**
   * Interactive (TUI) streams arrive as ANSI-heavy redraws without a stable
   * line discipline. Keep line-aware classification, route through the
   * multiline accumulator, and never accumulate a giant buffer.
   */
  private feedInteractiveText(chunk: string): void {
    let pending = (this.lineBuf + chunk).slice(-8000); // bounded redraw window
    const split = pending.split(/\r?\n/);
    pending = split.pop()!;
    this.lineBuf = pending;
    for (const line of split) {
      try {
        this.handleLinePty(line);
      } catch (e) {
        // Same uncaught-exception hazard as the pipe path: a transient write
        // failure here must not terminate the supervisor. TUI repaints re-emit
        // most lines, so no line is queued (retrying a redraw could double-count
        // accumulator state); the failure is logged and supervision continues.
        this.log.error("interactive output handling failed; supervisor stays alive", {
          sessionId: this.session.id, error: (e as Error).message,
        });
      }
    }
  }

  private handleLinePty(line: string): void {
    if (line.trim().length === 0) return;
    // Interactive TUIs still emit structured identity events in their stream
    // (real Codex 0.16x prints `{"type":"thread.started","thread_id":…}` even
    // in TUI mode). Extracting the provider conversation id here gives the
    // exact-session identification the recovery planner needs: no invented ids
    // and no "latest session" guessing. A bare reassembled quota line alone
    // could never provide this. The identity is persisted via noteSessionRef
    // before any wait state.
    if (line.includes("{\"") || line.includes("{ \"")) {
      for (const seg of splitStructuredSegments(line)) {
        const ext = this.ctx.adapter.parseStreamLine(seg);
        for (const ref of ext.sessionRefs) this.noteSessionRef(ref);
      }
    }
    const acc = this.ensureAccumulator();
    const ev = acc.push(line);
    if (ev) this.applyEvent(ev);
  }

  /**
   * Persist a freshly observed provider conversation id. NEVER invented and
   * never chosen from a session list — it is only ever what the provider
   * itself announced in its own output (structured thread/session events).
   */
  /**
   * Adapters that can name the conversation from their own local store
   * (Freebuff chat directories) expose `discoverSessionRef`. Used only for
   * diagnostics and exact-id display; it never selects the newest chat.
   */
  private discoverSessionRefFromStore(): void {
    if (this.res.sessionRef) return;
    const a = this.ctx.adapter as ProviderAdapter & { discoverSessionRef?: (ws: string) => string | undefined };
    if (!a.discoverSessionRef) return;
    let ref: string | undefined;
    try { ref = a.discoverSessionRef(this.res.workspace); } catch { ref = undefined; }
    if (ref) this.noteSessionRef(ref);
  }

  private noteSessionRef(ref: string | undefined): void {
    if (!ref) return;
    if (ref === this.res.sessionRef) return;
    this.ctx.store.updateSession(this.session.id, { sessionRef: ref });
    this.log.info("provider conversation id captured from structured output", {
      sessionId: this.session.id, sessionRef: ref });
  }

  private ensureAccumulator(): InteractiveEventAccumulator {
    this.interactiveAccumulator ??= new InteractiveEventAccumulator(
      // provider can upgrade mid-session (CLI re-attach); read it live
      () => this.res.provider as ProviderId,
    );
    return this.interactiveAccumulator;
  }

  /**
   * Classify the trailing interactive text that never received a newline.
   * Full-screen TUIs (Codex 0.16x) redraw with cursor addressing, so the final
   * quota notice can sit in `lineBuf` until exit; without this it would be lost
   * exactly when the user closes the TUI so supervision can schedule the wake.
   * Raw bytes were already counted in onRaw; this only feeds classification.
   */
  private flushInteractiveTail(): void {
    const rest = this.lineBuf;
    this.lineBuf = "";
    this.tailKey = undefined;
    this.tailKeySince = 0;
    if (rest.trim().length === 0) return;
    this.handleLinePty(rest);
  }

  /** Emit any buffered interruption context. */
  private flushInteractive(): void {
    if (!this.interactiveAccumulator) return;
    const ev = this.interactiveAccumulator.flush();
    this.interactiveAccumulator = undefined;
    if (ev) this.applyEvent(ev);
  }

  private lastInfoAt = 0;

  /**
   * Interactive-resume replay guard: the reset instant that was already waited
   * for when the provider TUI was reopened for the continuation. A reopened TUI
   * redraws the persisted rollout, including the historical quota banner whose
   * reset has already passed — that redraw must not be mistaken for a fresh
   * interruption (live run: wake → reattach → replayed banner → re-park →
   * refusal loop). Captured from the persisted plan at reattach time, so it
   * survives supervisor restarts.
   */
  private satisfiedQuotaResetAtMs?: number;

  private handleLine(line: string): void {
    const { adapter, store, clock } = this.ctx;
    let textForRules = line;
    if (adapter.capabilities.structuredEvents && line.includes("{") && /"(?:type|event)"\s*:/.test(line)) {
      // A glued blob can start with `{` when no stderr prose precedes it. Only
      // treat the line as a single clean event when it actually parses as one;
      // otherwise split it so newline-stripped JSONL is never dropped.
      const trimmed = line.trimStart();
      const clean = trimmed.startsWith("{") && adapter.parseStreamLine(trimmed).candidates.length > 0;
      const segs = clean ? [trimmed] : splitStructuredSegments(line);
      for (const seg of segs) {
        const ext = adapter.parseStreamLine(seg);
        for (const ref of ext.sessionRefs) {
          if (ref && ref !== this.res.sessionRef) {
            store.updateSession(this.session.id, { sessionRef: ref });
          }
        }
        // Confirmation: any agent activity after delivery confirms the op.
        // OpenCode's JSON stream is activity-only (step_start/text/tool_use are
        // INFO until exit); the first envelope from the resumed process carries
        // the exact sessionID and is itself proof the continuation was accepted.
        const confirms = ext.candidates.some(c => c.kind !== "INFO")
          || (this.ctx.adapter.id === "opencode" && ext.sessionRefs.length > 0);
        if (this.res.resumeOpState === "sent-unconfirmed" && confirms) {
          const rid = this.res.resumeOpId;
          if (rid) {
            const op = this.ctx.store.resumeOp(rid);
            if (op && op.state === "sent-unconfirmed") {
              // Single authoritative increment: coordinator.markConfirmed() bumps
              // exactly once. Duplicate structured events are deduplicated by the
              // op-state guard; calling bumpResumeCount here would multiply-count
              // one successful resumption (recorded 3x historically).
              this.ctx.coordinator.markConfirmed(op);
              // The continuation is proven live: the session is running again,
              // not merely "resuming". This also lets a later clean exit be
              // classified as a normal completion instead of unconfirmed delivery.
              if (this.res.state === "RESUMING") {
                this.apply({ state: "RUNNING", reason: "resumed agent activity observed; continuation confirmed" });
              }
              this.applyEvent({
                kind: "INFO", confidence: 1, source: "structured",
                summary: "resumed agent activity observed; continuation confirmed", rulesetVersion: 0,
              });
            }
          }
        }
        const ev = classify(this.res.provider as ProviderId, seg, ext.candidates.filter(c => c.kind !== "INFO"));
        if (ev) this.applyEvent(ev);
      }
      if (clean) return; // clean JSONL line: prose rules add nothing here
      // Glued blob (newline-stripped stream): textual rules must see only the
      // prose, never JSON payloads. Live codex 0.163.0 matched its own backoff
      // rule from a command_execution item's aggregated_output.
      textForRules = stripStructuredSegments(line);
      if (!textForRules) return;
    }
    // Confirmation via plain-text streams too — resumed child said anything meaningful.
    if (this.res.resumeOpState === "sent-unconfirmed" && this.outputBytes > CONFIRM_MIN_OUTPUT_BYTES && !isTerminal(this.res.state)) {
      const rid = this.res.resumeOpId;
      if (rid) {
        const op = this.ctx.store.resumeOp(rid);
        if (op && op.state === "sent-unconfirmed") {
          this.ctx.coordinator.markConfirmed(op);
          if (this.res.state === "RESUMING") {
            this.apply({ state: "RUNNING", reason: "resumed agent output observed; continuation confirmed" });
          }
        }
      }
    }
    const ev = classify(this.res.provider as ProviderId, textForRules);
    if (!ev) return;
    if (ev.kind === "INFO") {
      if (clock.nowMs() - this.lastInfoAt < 400) return;
      this.lastInfoAt = clock.nowMs();
      store.appendEvent({ sessionId: this.session.id, kind: "INFO", confidence: ev.confidence, source: ev.source, summary: ev.summary, raw: undefined });
      return;
    }
    // Persistence happens once, inside applyEvent (the single event sink for
    // text, structured, interactive-accumulator, and confirmation paths).
    this.applyEvent(ev);
  }

  /* ================= event handling ================= */

  private applyEvent(ev: ClassifiedEvent): void {
    const res = this.res;
    this.log.debug("event", { sessionId: res.id, kind: ev.kind, confidence: ev.confidence, summary: ev.summary });
    // A repeated repaint (live parse + exit-tail flush) of the SAME quota
    // interruption must not persist a second QUOTA_EXHAUSTED row. The plan is
    // already armed, and the duplicate is ignored below for scheduling; skip
    // the audit row too so one interruption is one event. A later, materially
    // different reset still falls through and is persisted as an update.
    if (
      ev.kind === "QUOTA_EXHAUSTED" && res.state === "WAITING_FOR_RESET" && res.nextWakeAtMs &&
      (!ev.resetAtMs || !res.resetAtMs || Math.abs(ev.resetAtMs - res.resetAtMs) <= 60_000)
    ) {
      this.log.debug("duplicate quota event while a recovery plan is already scheduled — not persisted", {
        sessionId: res.id, plannedWake: res.nextWakeAtMs,
      });
      return;
    }
    if (ev.kind !== "INFO") {
      this.ctx.store.appendEvent({
        sessionId: res.id, kind: ev.kind, confidence: ev.confidence, source: ev.source,
        summary: ev.summary, raw: ev.raw, atMs: this.ctx.clock.nowMs(),
      });
    }

    if (ev.kind === "COMPLETED") {
      if (ev.source === "structured" || ev.confidence >= 0.8) {
        if (this.markTerminalState("COMPLETED", ev.summary)) {
          this.ctx.notifier.notify("session-completed", `${res.provider} session ${res.id.slice(0, 8)}`);
        }
      }
      return;
    }
    if (kindRequiresUserAttention(ev.kind)) {
      this.humanize(ev);
      return;
    }
    if (ev.kind === "CONTEXT_EXHAUSTED") {
      this.humanize({ ...ev, summary: "context window exhausted — provider-side context management unavailable to the supervisor" });
      return;
    }
    if (ev.kind === "NETWORK") {
      // Agent streams typically self-recover; only persist the note.
      this.ctx.store.updateSession(res.id, { lastKind: ev.kind, lastConfidence: ev.confidence, lastError: ev.summary });
      return;
    }
    if (ev.kind === "RATE_LIMIT_TRANSIENT") {
      if (isAutoResumeGrade(ev) && ev.source !== "text") {
        this.prepareWait(ev.retryAfterMs ? this.ctx.clock.nowMs() + ev.retryAfterMs : undefined, ev.summary, ev.kind);
      } else if (ev.confidence >= 0.75) {
        this.prepareWait(undefined, ev.summary, ev.kind);
      }
      return;
    }
    if (ev.kind === "QUOTA_EXHAUSTED") {
      // Replayed-transcript guard (live run 7): a TUI reopened by
      // --reopen-tui redraws the persisted conversation, including the quota
      // banner whose reset was already waited for before the reattach. Treating
      // that stale banner as a fresh interruption re-parks a healthy RUNNING
      // session and loops the resume (wake → reattach → re-park → refusal).
      // The satisfied instant is the persisted plan's reset captured at
      // reattach, so an identical past-due reset is provably the same replay.
      if (this.isReplayedSatisfiedQuota(ev.resetAtMs)) {
        this.ctx.store.appendEvent({
          sessionId: res.id, kind: "INFO", confidence: 1, source: "inference",
          summary: `ignored replayed quota message for an already-satisfied reset (${new Date(ev.resetAtMs!).toISOString()})`,
        });
        this.log.info("ignored replayed quota message for an already-satisfied reset", {
          sessionId: res.id, resetAtMs: ev.resetAtMs, satisfiedResetAtMs: this.satisfiedQuotaResetAtMs });
        return;
      }
      // An open TUI keeps the quota banner in its scrollback, and a repaint can
      // lose the reset-time line. Once this session has delivered a
      // continuation for a known reset, a text-only quota event with NO reset
      // time is not new evidence: live codex redrew its old banner 13 s after
      // "Continue" was typed, and that false positive parked a WORKING session
      // as WAITING_FOR_USER and never continued again. A real new limit
      // carries its own reset time and falls through to the plan logic below.
      // Providers that start a NEW session on the next message (Freebuff's
      // hourly free session) never print a reset time for that message, so
      // their quota text is the live continuation trigger, not a repaint.
      // Those are handled below on every occurrence.
      if (
        ev.resetAtMs === undefined && ev.source === "text" && this.satisfiedQuotaResetAtMs !== undefined &&
        isAutoResumeGrade(ev) && this.ctx.adapter.capabilities.continuesOnNextMessage !== true
      ) {
        this.ctx.store.appendEvent({
          sessionId: res.id, kind: "INFO", confidence: 1, source: "inference",
          summary: "ignored quota text with no reset time: the session already satisfied a known reset and the agent is working",
        });
        this.log.info("ignored no-reset quota text after a satisfied reset", {
          sessionId: res.id, satisfiedResetAtMs: this.satisfiedQuotaResetAtMs, state: res.state,
        });
        return;
      }
      // Duplicate-terminal-event protection: while a quota wait is
      // already planned, a repeated repaint of the same interruption must not
      // create a second recovery schedule or consume another usage window.
      // A LATER event with a DIFFERENT authoritative reset time safely UPDATES
      // the existing plan instead.
      if (res.state === "WAITING_FOR_RESET" && res.nextWakeAtMs) {
        const now = this.ctx.clock.nowMs();
        if (ev.resetAtMs && ev.resetAtMs > now && Math.abs(ev.resetAtMs - (res.resetAtMs ?? 0)) > 60_000) {
          // Authoritative upgrade of the same interruption's reset plan.
          this.log.info("updating existing quota plan with a later, more precise reset time", {
            sessionId: res.id, from: res.resetAtMs, to: ev.resetAtMs });
          // SAME interruption (release requirement): the extra post-reset delay
          // applies EXACTLY ONCE per interruption — never doubled by updates.
          const withMargin = ev.resetAtMs + this.ctx.config.resumeSafetyMarginMs + this.ctx.config.postResetExtraDelayMs;
          this.apply({ resetAtMs: ev.resetAtMs, resetBasis: ev.resetBasis, nextWakeAtMs: withMargin, wakeReason: "reset time updated from provider output" });
          this.ctx.store.appendEvent({ sessionId: res.id, kind: "INFO", confidence: 1, source: "inference", summary: `quota reset plan updated to ${new Date(withMargin).toISOString()}` });
          this.ctx.scheduler.schedule(res.id, withMargin, "quota-reset", () => { void this.wakeCheck("quota-reset"); });
        } else if (ev.resetAtMs && ev.resetAtMs <= this.ctx.clock.nowMs()) {
          // A past-due reset can never move a still-future plan: scheduling
          // withMargin here would fire the wake immediately and could loop the
          // resume (stale replay after a conservative retry lost the plan).
          this.ctx.store.appendEvent({
            sessionId: res.id, kind: "INFO", confidence: 1, source: "inference",
            summary: `stale quota reset time ${new Date(ev.resetAtMs).toISOString()} ignored; existing plan kept`,
          });
          this.log.debug("stale quota reset time while a recovery plan is already scheduled — ignored", {
            sessionId: res.id, staleResetAtMs: ev.resetAtMs, plannedWake: res.nextWakeAtMs });
        } else {
          this.log.debug("duplicate quota message while a recovery plan is already scheduled — ignored", {
            sessionId: res.id, plannedWake: res.nextWakeAtMs });
        }
        return;
      }
      const auto = isAutoResumeGrade(ev);
      if (this.res.state === "RESUMING") {
        // Quota again right after a resume — notify. NOTE: the usage window is
        // NOT bumped here; prepareWait (the single source of truth) bumps it
        // for the resulting wait. Double-bumping one interruption made every
        // refresh-after-resume consume TWO retry-budget windows (verified in
        // the lifecycle e2e: one interruption → window jumped 1→3).
        this.ctx.notifier.notify("repeated-quota", ev.summary);
      }
      if (!auto) {
        // Weak evidence: park instead of avoid acting on guesswork.
        this.lowConfidenceRepeat++;
        this.ctx.store.updateSession(res.id, { lastKind: ev.kind, lastConfidence: ev.confidence, lastError: ev.summary });
        if (this.lowConfidenceRepeat >= LOW_CONFIDENCE_REPEAT_LIMIT) {
          this.humanize({ ...ev, summary: `weak limit signal repeated ${this.lowConfidenceRepeat}×; ${ev.summary}` });
        }
        return;
      }
      // A provider that starts a NEW session on the next message (Freebuff's
      // hourly free session) needs no reset wait: type the continuation into
      // the open window shortly. Without an open window + explicit injection
      // opt-in, park with exact guidance instead of guessing.
      if (ev.resetAtMs === undefined && this.ctx.adapter.capabilities.continuesOnNextMessage === true) {
        this.discoverSessionRefFromStore();
        const pid = this.activeChildPid ?? res.detachPid;
        if (pid && isPidAlive(pid) && this.canInjectContinueIntoTui(pid)) {
          const at = this.ctx.clock.nowMs() + CONTINUE_ON_NEXT_MESSAGE_DELAY_MS;
          this.ctx.store.audit("continue-on-next-message", `session=${res.id} pid=${pid}; provider starts a new session on the next message`);
          this.prepareWait(at, `${ev.summary} — a new message starts a new provider session`, ev.kind, ev.raw, "relative-delay", { extraDelayMs: 0 });
          return;
        }
        const reopen = res.sessionRef ? ` Reopen the exact chat with: freebuff --continue ${res.sessionRef}.` : "";
        this.humanize({
          kind: ev.kind, confidence: 1, source: "inference", rulesetVersion: 0,
          summary: `${this.ctx.adapter.displayName} starts a new session on the next message, but no open window with continuation typing is available. Keep that window open and send a message.${reopen} Enable resume.allowPtyInjection ('Type the continuation into the open window') to let LIMITLESS type it automatically.`,
        });
        return;
      }
      // vague wording ("try again in 5m") without a parsable reset
      // time must never schedule an automatic recovery on its own.
      if (ev.requiresReset && !ev.resetAtMs) {
        const parsed = ev.raw ? parseResetTime(ev.raw, this.ctx.clock.nowMs(), { wallClockAssumesLocal: true }) : undefined;
        if (parsed?.atMs) {
          this.prepareWait(parsed.atMs, ev.summary, ev.kind, ev.raw, parsed.basis);
          return;
        }
        // A verified quota interruption is not abandoned just because the
        // provider omitted a date. The authorized conservative policy records
        // an ESTIMATE (never a fake provider reset) with bounded backoff.
        const gate = this.noResetEstimateGate();
        if (!gate.ok) {
          this.humanize({ ...ev, summary: gate.reason });
          return;
        }
        this.ctx.store.audit("no-reset-conservative-plan", `session=${this.res.id} kind=${ev.kind} policy=conservative-policy`);
        this.prepareWait(undefined, `${ev.summary} — no provider reset time`, ev.kind, ev.raw);
        return;
      }
      this.prepareWait(ev.resetAtMs, ev.summary, ev.kind, ev.raw, ev.resetBasis);
      return;
    }
    if (ev.kind === "UNKNOWN_ERROR") {
      this.ctx.store.updateSession(res.id, { lastKind: ev.kind, lastConfidence: ev.confidence, lastError: ev.summary });
    }
  }

  /**
   * A reopened TUI replays the old quota banner. Codex renders a bare wall-clock
   * time ("try again at 7:56 PM"); once that time has passed, parseResetTime
   * correctly rolls the SAME text to the next day. Comparing only absolute
   * milliseconds then misreads the replay as a new interruption and re-parks a
   * healthy resumed session. A matching reset within one day and the same
   * local wall-clock is the replay of the satisfied plan, not a new window.
   */
  /**
   * Durable quota evidence without overloading `lastKind`: a parked plan has a
   * reset time, and a no-reset interruption carries the quota summary in its
   * state reason. Used only to classify exits and gate the idle handoff.
   */
  private hasQuotaEvidence(): boolean {
    const r = this.res;
    return r.lastKind === "QUOTA_EXHAUSTED"
      || (r.resetAtMs !== undefined && (r.state === "WAITING_FOR_RESET" || r.state === "RATE_LIMITED" || r.state === "RESUMING"))
      || /quota|usage limit|rate limit/i.test(r.stateReason ?? "");
  }

  private isReplayedSatisfiedQuota(resetAtMs: number | undefined): boolean {
    const satisfied = this.satisfiedQuotaResetAtMs;
    if (resetAtMs === undefined || satisfied === undefined) return false;
    const now = this.ctx.clock.nowMs();
    if (resetAtMs <= now && Math.abs(resetAtMs - satisfied) <= 60_000) return true;
    const delta = resetAtMs - satisfied;
    if (delta <= 0 || delta > 25 * 60 * 60_000) return false;
    const localMinute = (ms: number): number => {
      const d = new Date(ms);
      return d.getHours() * 60 + d.getMinutes();
    };
    const diff = Math.abs(localMinute(resetAtMs) - localMinute(satisfied));
    return Math.min(diff, 24 * 60 - diff) <= 1;
  }

  /**
   * Explicit user-entered reset deadline. This is NEVER recorded as provider
   * evidence: basis is `user-provided`, and no live child is killed to make it
   * effective. The normal deadline + margins are applied exactly once.
   */
  applyUserResetTime(atMs: number): { ok: boolean; detail: string } {
    const res = this.res;
    if (!Number.isFinite(atMs) || atMs <= this.ctx.clock.nowMs()) {
      return { ok: false, detail: "reset time must be a future timestamp" };
    }
    if (res.detachPid && isPidAlive(res.detachPid)) {
      return { ok: false, detail: `agent pid ${res.detachPid} is still alive; close it before scheduling a continuation` };
    }
    if (isTerminal(res.state)) return { ok: false, detail: `session is already terminal (${res.state})` };
    if (res.state === "RUNNING" || res.state === "RESUMING" || res.state === "CHECKING_AVAILABILITY") {
      return { ok: false, detail: `session is actively ${res.state.toLowerCase()}; reset time cannot be changed mid-run` };
    }
    const wake = atMs + this.ctx.config.resumeSafetyMarginMs + this.ctx.config.postResetExtraDelayMs;
    const now = this.ctx.clock.nowMs();
    this.ensureWaitBudget(atMs, wake, now);
    const assessment = assessUnattendedBudget({
      nowMs: now,
      budgetExpiresAtMs: this.res.budgetExpiresAtMs,
      resetAtMs: atMs,
      wakeAtMs: wake,
      recoveryWindowMs: this.ctx.config.unattendedRecoveryWindowMs,
    });
    const budgetWarning = assessment.coverage === "expires-before-wake"
      ? " WARNING: the local supervision budget ends before the provider-safe wake; that wake will pause. This is separate from the provider reset and was not extended automatically."
      : assessment.coverage === "short-recovery-window"
        ? " WARNING: the local supervision budget ends before the full recovery window after the wake. It was not extended automatically."
        : "";
    if (!this.apply({
      state: "WAITING_FOR_RESET",
      reason: "user-provided reset time; not provider-confirmed",
      resetAtMs: atMs,
      resetBasis: "user-provided",
      nextWakeAtMs: wake,
      wakeReason: "user-provided reset time",
      resumeAfterChildExit: false,
    })) return { ok: false, detail: "session state does not allow scheduling this reset time" };
    this.ctx.scheduler.schedule(res.id, wake, "quota-reset", () => { void this.wakeCheck("user-provided reset time"); });
    this.ctx.store.audit("reset-time-user-provided", `session=${res.id} at=${new Date(atMs).toISOString()} wake=${new Date(wake).toISOString()}; never provider-confirmed`);
    this.rearmHeartbeat();
    return { ok: true, detail: `scheduled at ${formatLocal(wake)} — user-provided, not provider-confirmed.${budgetWarning}` };
  }

  /* ================= waits ================= */

  private prepareWait(resetAtMs: number | undefined, why: string, kind: EventKind, raw?: string, resetBasisHint?: SessionRecord["resetBasis"], opts: { extraDelayMs?: number } = {}): void {
    let res = this.res;
    const now = this.ctx.clock.nowMs();
    const cfg = this.ctx.config;
    if (this.stopping || isTerminal(res.state) || res.state === "PAUSED" || res.state === "WAITING_FOR_USER") return;
    // Total unattended duration is a real cap, not a display-only setting.
    // It is anchored at the first quota wait; this path never extends an
    // existing/historical cap. If it is already exhausted, park before any
    // provider plan is armed.
    if (res.budgetExpiresAtMs && now > res.budgetExpiresAtMs) {
      this.ctx.store.audit(
        "budget-exhausted-before-wait",
        `session=${res.id} localBudget=${new Date(res.budgetExpiresAtMs).toISOString()} providerReset=${res.resetAtMs ? new Date(res.resetAtMs).toISOString() : "unknown"}; no extension, no agent started`,
      );
      this.apply({ state: "PAUSED", reason: "unattended budget exhausted before the next recovery check" });
      return;
    }
    let basis: SessionRecord["resetBasis"];
    let at: number;
    let resetForPlan: number | undefined;

    if (resetAtMs && resetAtMs > now) {
      at = resetAtMs;
      resetForPlan = resetAtMs;
      // The provider-declared basis is authoritative when the event carries it
      // (provider wall-clock reset times must NOT be mislabeled as unix
      // epochs. The recorded basis is user-facing
      // diagnostics and recovery evidence.
      basis = resetBasisHint ?? "absolute-unix-seconds";
    } else if (raw && kind === "QUOTA_EXHAUSTED" && (this.ctx.adapter.capabilities.structuredEvents === false || resetAtMs === undefined)) {
      // Text fallback: provider wall-clock reset time ("resets at 4:30 PM").
      const parsed = parseResetTime(raw, now, { wallClockAssumesLocal: true });
      if (parsed.atMs && parsed.atMs > now) {
        at = parsed.atMs;
        resetForPlan = parsed.atMs;
        basis = parsed.basis;
        this.log.info("parsed provider reset time", { sessionId: res.id, at: formatLocal(at), assumption: parsed.assumption });
      } else {
        at = conservativeAt(cfg, res.retryCount, now);
        basis = "conservative-policy";
        this.log.warn("no reliable provider reset time; using conservative policy", { sessionId: res.id, why: parsed.assumption });
      }
    } else {
      at = conservativeAt(cfg, res.retryCount, now);
      basis = "conservative-policy";
    }

    if (basis === "conservative-policy") {
      // Never schedule an estimated retry without explicit policy, an exact
      // conversation target, and a real auto-resume authorization.
      const gate = this.noResetEstimateGate();
      if (!gate.ok) {
        this.humanize({ kind, confidence: 0.95, source: "inference", summary: gate.reason, rulesetVersion: 0 });
        return;
      }
    }

    if (!this.apply({ state: "RATE_LIMITED", reason: why })) {
      this.log.warn("quota wait rejected at rate-limited transition", { sessionId: res.id, state: res.state, why });
      return;
    }
    // The effective eligibility deadline for PROVIDER reset times:
    // providerReset + safety margin + extra post-reset delay (60s default).
    // Conservative-policy waits (`at` right-shifted from now) respect their own
    // self-imposed safety margin; the extra provider-reset delay doesn't apply —
    // they already can't fire early by defination.
    const withMargin = basis === "conservative-policy" ? at : at + cfg.resumeSafetyMarginMs + (opts.extraDelayMs ?? cfg.postResetExtraDelayMs);
    // Initialize the LOCAL cap from the provider plan (not from the provider
    // deadline itself), and surface a shortfall before the wake is scheduled.
    // Existing caps are never changed here; explicit authorization is required.
    this.ensureWaitBudget(resetForPlan, withMargin, now);
    res = this.res;
    const applied = this.apply({
      state: "WAITING_FOR_RESET", reason: why,
      resetAtMs: resetForPlan, resetBasis: basis,
      nextWakeAtMs: withMargin, wakeReason: why,
      usageWindow: res.usageWindow + 1,   // each legitimate quota wait consumes a window
    });
    if (!applied) {
      this.log.warn("quota wait rejected; no wake scheduled", { sessionId: res.id, state: this.res.state, why });
      return;
    }
    // Capture only after the wait is durably planned, so a rejected transition
    // cannot leave a continuity fingerprint for a wake that will never fire.
    // NEITHER of these is allowed to abort the recovery plan: the wait and its
    // wake time are already persisted above. Under SQLite contention a busy
    // fingerprint/event write used to throw out of the provider-output stream
    // callback and KILL the daemon — the
    // plan survived, but nothing was left alive to honor it.
    this.fpAtQuota = fingerprint(res.workspace);
    try {
      this.ctx.store.setSessionFingerprint(res.id, JSON.stringify(this.fpAtQuota));
    } catch (e) {
      // Continuity is then simply unverifiable for this wake (fail-safe: the
      // resume still requires the exact conversation id); never lose the plan.
      this.fpAtQuota = undefined;
      this.log.warn("continuity fingerprint could not be persisted; plan kept", {
        sessionId: res.id, error: (e as Error).message,
      });
    }
    try {
      this.ctx.store.appendEvent({ sessionId: res.id, kind: "INFO", confidence: 1, source: "inference", summary: `waiting until ${new Date(withMargin).toISOString()} (${why})` });
    } catch (e) {
      this.log.warn("wait event could not be persisted; plan kept", { sessionId: res.id, error: (e as Error).message });
    }
    this.ctx.notifier.notify(basis === "conservative-policy" ? "resume-scheduled" : "quota-exhausted",
      basis === "conservative-policy"
        ? `provider gave no reset time; estimated next check at ${formatLocal(withMargin)} (in ${formatDuration(withMargin - now)}), clearly marked as estimated`
        : `next attempt at ${formatLocal(withMargin)} (in ${formatDuration(withMargin - now)})`
    );
    this.ctx.scheduler.schedule(res.id, withMargin, "quota-reset", () => { void this.wakeCheck("quota-reset"); });
  }

  /**
   * Create the initial local cap only when this wait has no cap yet. The cap is
   * reset-aware within the configured ceiling: it covers the provider-safe
   * wake plus the local recovery window when possible. It never mutates an
   * existing cap and never extends a historical session.
   */
  private ensureWaitBudget(resetAtMs: number | undefined, wakeAtMs: number, now: number): void {
    const res = this.res;
    const cfg = this.ctx.config;
    let budget = res.budgetExpiresAtMs;
    if (budget === undefined) {
      const started = res.unattendedStartedAtMs ?? now;
      const cap = effectiveUnattendedCapMs(cfg);
      const initial = initialUnattendedBudgetDeadline(started, wakeAtMs, cap, cfg.unattendedRecoveryWindowMs);
      if (initial === undefined) return;
      this.ctx.store.updateSession(res.id, { unattendedStartedAtMs: started, budgetExpiresAtMs: initial });
      budget = initial;
      this.ctx.store.audit(
        "budget-initialized",
        `session=${res.id} localBudget=${new Date(initial).toISOString()} capMs=${cap} extended=${cfg.unattendedExtendedMaxMs > 0 ? "yes" : "no"} providerReset=${resetAtMs ? new Date(resetAtMs).toISOString() : "unknown"} providerSafeWake=${new Date(wakeAtMs).toISOString()} recoveryWindowMs=${cfg.unattendedRecoveryWindowMs}; local cap only, no provider deadline changed`,
      );
    }

    const assessment = assessUnattendedBudget({
      nowMs: now,
      budgetExpiresAtMs: budget,
      resetAtMs,
      wakeAtMs,
      recoveryWindowMs: cfg.unattendedRecoveryWindowMs,
    });
    if (assessment.coverage !== "expires-before-wake" && assessment.coverage !== "short-recovery-window") return;
    const local = assessment.localBudgetDeadlineMs!;
    const required = assessment.requiredBudgetDeadlineMs!;
    const reset = assessment.providerResetAtMs ? new Date(assessment.providerResetAtMs).toISOString() : "not provider-confirmed";
    const beforeWake = assessment.coverage === "expires-before-wake";
    const summary = beforeWake
      ? `LOCAL supervision budget ${new Date(local).toISOString()} expires before the provider-safe wake ${new Date(wakeAtMs).toISOString()}. Provider quota reset: ${reset}. A local budget is not a provider deadline. ${formatDuration(assessment.shortfallMs)} of coverage is missing; no automatic extension was made. Authorize an explicit extension (limitless budget <id> --cover-reset) if this recovery should stay eligible.`
      : `LOCAL supervision budget ${new Date(local).toISOString()} covers the provider-safe wake ${new Date(wakeAtMs).toISOString()} but leaves less than the configured ${formatDuration(cfg.unattendedRecoveryWindowMs)} recovery window (${formatDuration(assessment.shortfallMs)} short). Provider quota reset: ${reset}. This local cap is separate from the provider deadline and was NOT extended automatically.`;
    try {
      this.ctx.store.appendEvent({ sessionId: res.id, kind: "INFO", confidence: 1, source: "inference", summary });
    } catch (e) {
      this.log.warn("budget coverage warning could not be persisted; plan kept", { sessionId: res.id, error: (e as Error).message });
    }
    this.ctx.store.audit("budget-coverage-warning", `session=${res.id} coverage=${assessment.coverage} localBudget=${new Date(local).toISOString()} providerSafeWake=${new Date(wakeAtMs).toISOString()} required=${new Date(required).toISOString()} shortfallMs=${assessment.shortfallMs}; no automatic extension`);
    this.ctx.notifier.notify(
      "budget-warning",
      beforeWake
        ? `local budget ends ${formatLocal(local)} before the provider-safe wake ${formatLocal(wakeAtMs)} (${formatDuration(assessment.shortfallMs)} short of wake + recovery window); explicit extension required`
        : `local budget ends ${formatLocal(local)}, leaving less than the ${formatDuration(cfg.unattendedRecoveryWindowMs)} recovery window after the wake; explicit extension recommended`,
    );
  }

  /**
   * Authorization + safety gates for an ESTIMATED (no provider timestamp)
   * recovery check. The user's auto-resume setting is the authorization; an
   * exact conversation id is mandatory; human-action states never qualify.
   */
  private noResetEstimateGate(): { ok: boolean; reason: string } {
    const res = this.res;
    const cfg = this.ctx.config;
    if (cfg.manualOnly) {
      return { ok: false, reason: "Quota reported without a provider reset time. Manual-only mode is enabled; no estimated check was scheduled. Enter a verified reset time or resume manually." };
    }
    if (cfg.dryRun) {
      return { ok: false, reason: "Quota reported without a provider reset time. Dry-run mode is active; no estimated check was scheduled." };
    }
    if (!cfg.autoResume) {
      return { ok: false, reason: "Quota reported without a provider reset time. Automatic recovery is disabled; enable it (and conservative no-reset checks) to schedule a bounded estimated check, or enter a verified reset time." };
    }
    if (!cfg.retry.autoResumeWithoutReset) {
      return { ok: false, reason: "Quota reported without a provider reset time. Conservative checks are disabled in Settings; enable “Retry without a provider reset time” or enter a verified reset time." };
    }
    if (!res.sessionRef) {
      return { ok: false, reason: "Quota reported without a provider reset time, and no exact provider conversation id is captured. Automatic recovery could target an unrelated thread, so nothing was scheduled. Resume this conversation manually or restore its exact id." };
    }
    if (res.retryCount >= cfg.retry.maxRetriesPerInterruption || res.usageWindow >= cfg.retry.maxUsageWindows) {
      return { ok: false, reason: "Quota reported without a provider reset time, but the bounded retry/window budget is exhausted. Manual resumption is required." };
    }
    if (res.budgetExpiresAtMs && this.ctx.clock.nowMs() >= res.budgetExpiresAtMs) {
      return { ok: false, reason: "Quota reported without a provider reset time, and the unattended runtime budget is exhausted. Manual resumption is required." };
    }
    return { ok: true, reason: "authorized conservative check" };
  }

  private async wakeCheck(reason: string): Promise<void> {
    // Concurrency guard: timers of DIFFERENT reasons ("quota-reset" and the
    // "heartbeat" watchdog) can both become overdue. The scheduler keys timers
    // per reason, so nothing cancels one for the other — this in-flight guard
    // is the last line against overlapping wake execution. A second wake that
    // arrives while one runs is simply skipped; the still-active re-armed
    // heartbeat watchdog re-checks the session within 5s.
    if (this.wakeInFlight) return;
    this.wakeInFlight = true;
    try {
      await this.runWakeCheck(reason);
    } catch (e) {
      // The scheduler invokes this through `void this.wakeCheck(...)`, so a
      // rejection here is UNHANDLED and terminates the whole supervisor. That
      // is exactly what happened when another process held the SQLite write
      // lock across a wake: the plan survived but nothing was left alive to
      // honor it. The heartbeat watchdog re-checks an overdue plan every 5s,
      // so logging and surviving is sufficient — no implicit retry storm.
      this.log.error("wake check failed; supervisor stays alive and the heartbeat watchdog will retry", {
        sessionId: this.session.id, reason, error: (e as Error).message,
      });
    } finally {
      this.wakeInFlight = false;
    }
  }

  private async runWakeCheck(reason: string): Promise<void> {
    const { store, clock, scheduler, config, notifier, coordinator } = this.ctx;
    const res = this.res;
    if (this.stopping || isTerminal(res.state) || res.state !== "WAITING_FOR_RESET") return;
    void reason; // scheduling reason is opaque to the check itself
    if (!this.apply({ state: "CHECKING_AVAILABILITY", reason: "wake fired" })) return;

    // 1. budget guard
    if (res.budgetExpiresAtMs && clock.nowMs() > res.budgetExpiresAtMs) {
      this.apply({ state: "PAUSED", reason: "unattended budget exhausted" });
      // Cancel only the quota wake: the heartbeat must survive so the paused
      // session stays reachable for control (CLI pause/cancel/resume). PAUSED
      // is never auto-reactivated, so no wake can fire on its own.
      scheduler.cancelReason(res.id, "quota-reset");
      return;
    }
    // 2. retry budgets
    if (res.retryCount >= config.retry.maxRetriesPerInterruption || res.usageWindow >= config.retry.maxUsageWindows) {
      if (this.humanize({ kind: "UNKNOWN_ERROR", confidence: 1, source: "inference", summary: "retry budget exhausted; manual resumption required", rulesetVersion: 0 })) {
        notifier.notify("recovery-failed", `session ${res.id.slice(0, 8)} needs manual resume`);
      }
      return;
    }
    // 3. workspace continuity
    if (this.fpAtQuota) {
      const after = fingerprint(res.workspace);
      if (fingerprintDiffers(this.fpAtQuota, after)) {
        if (this.humanize({ kind: "UNKNOWN_ERROR", confidence: 1, source: "inference", summary: "workspace changed externally while waiting; continuity not guaranteed", rulesetVersion: 0 })) {
          notifier.notify("recovery-failed", "workspace changed while waiting — manual review required");
        }
        return;
      }
    }
    // 4. mode gates — EXCEPT the one-shot manual resume intent: an explicit
    // user resume is its own authorization for exactly one attempt, even when
    // automatic resumption is disabled (it never re-enables auto-resume).
    const manualAttempt = res.manualWake === true;
    if (manualAttempt) store.updateSession(res.id, { manualWake: false }); // consume: exactly one attempt
    if (config.dryRun) {
      store.audit("dry-run-resume", `session=${res.id}`);
      this.log.info("[dry-run] resume would happen now", { sessionId: res.id });
      this.apply({ state: "PAUSED", reason: "dry-run: resume plan verified, no delivery made" });
      return;
    }
    if (!manualAttempt && (config.manualOnly || !config.autoResume)) {
      this.humanize({ kind: "UNKNOWN_ERROR", confidence: 1, source: "inference",
        summary: config.manualOnly ? "manual-only mode (automatic resumption disabled; use `limitless resume <id>` for one authorized attempt)" : "auto-resume not enabled (run `limitless resume <id>` or enable autoResume)", rulesetVersion: 0 });
      return;
    }
    // 5. duplicate-delivery safety
    const decision = coordinator.decide(res);
    if (decision.action === "wait-for-user") {
      if (this.humanize({ kind: "UNKNOWN_ERROR", confidence: 1, source: "inference", summary: decision.reason, rulesetVersion: 0 })) {
        notifier.notify("recovery-failed", reasonShort(decision.reason));
      }
      return;
    }

    // 6. deliver
    if (!this.apply({ state: "RESUMING", reason: "availability verified; delivering continuation" })) return;
    await this.deliverResume();
  }

  /** Apply the latest saved delivery settings when a live loader is available. */
  private syncDeliverySettings(): void {
    const latest = this.ctx.reloadResumeDeliverySettings?.();
    if (!latest) return;
    this.ctx.config.resume = {
      ...this.ctx.config.resume,
      ...(latest.continuationMessage !== undefined ? { continuationMessage: latest.continuationMessage } : {}),
      ...(latest.allowPtyInjection !== undefined ? { allowPtyInjection: latest.allowPtyInjection } : {}),
    };
  }

  /**
   * Effective continuation text for THIS window: per-session override first,
   * then the global Settings message, then the provider default. Both values
   * are re-read at send time so edits apply without restarting.
   */
  private effectiveContinuation(fallback: string): string {
    this.syncDeliverySettings();
    let liveSession: string | undefined;
    try { liveSession = this.ctx.store.getSession(this.res.id)?.continuationMessage; } catch { /* store unavailable: use in-memory */ }
    const perWindow = (liveSession ?? this.res.continuationMessage ?? "").trim();
    return perWindow || this.ctx.config.resume.continuationMessage.trim() || fallback;
  }

  private async deliverResume(): Promise<void> {
    const { adapter, coordinator, config } = this.ctx;
    const res = this.res;
    const cont = this.effectiveContinuation(adapter.continuationPrompt());
    // A fresh delivery attempt supersedes any previous live-child refusal: the
    // follow-through flag below is only meaningful until the next attempt (or a
    // new child generation) begins.
    this.resumeAfterLiveChildExit = false;

    // TWO-AGENTS GUARD: never launch a second coding agent on the same
    // conversation while the ORIGINAL process is still alive (interactive TUI
    // that reported quota but stayed open). Spawning a non-interactive resume
    // here would create two live Codex/Claude/Gemini processes on one task.
    // The session parks with an explicit, actionable reason instead; the wake
    // plan stays durable, and once the original process exits (TUI closed),
    // onAgentExit re-arms it so the exact-session continuation is delivered
    // automatically (README contract). A `limitless resume <id>` also works.
    // Cross-session duplicate guard: the SAME provider conversation must never
    // be resumed by two supervised sessions. This uses the durable sessionRef,
    // so it survives process/daemon restarts.
    if (res.sessionRef) {
      const other = this.ctx.store.findSessions({ includeArchived: true }).find(s =>
        s.id !== res.id && s.sessionRef === res.sessionRef && !isTerminal(s.state)
      );
      if (other) {
        const reason = `provider conversation ${res.sessionRef} is already owned by active session ${other.id.slice(0, 8)} (${other.state}); refusing a duplicate continuation`;
        if (this.humanize({ kind: "UNKNOWN_ERROR", confidence: 1, source: "inference", summary: reason, rulesetVersion: 0 })) {
          this.ctx.notifier.notify("recovery-failed", reason);
        }
        this.ctx.store.audit("duplicate-conversation-refused", `session=${res.id} other=${other.id} ref=${res.sessionRef}`);
        return;
      }
    }
    const originalChildPid = this.activeChildPid ?? res.detachPid;
    // Same-window continuation: the user's interactive TUI is still open at
    // the quota reset. Type the continuation message (default "Continue") into
    // that same window instead of spawning a second agent or killing the TUI.
    // Requires explicit opt-in (resume.allowPtyInjection) and a provider that
    // declares PTY injection.
    if (originalChildPid && isPidAlive(originalChildPid) && this.canInjectContinueIntoTui(originalChildPid)) {
      if (this.deliverTuiContinue(originalChildPid)) return;
    }
    if (originalChildPid && isPidAlive(originalChildPid)) {
      // Explicit opt-in safe handoff. This is deliberately narrow: only an
      // interactive TUI owned by THIS supervisor, only after a verified quota
      // event, only after a quiet period with no agent output, and only when
      // the provider has an exact-session interactive reattach path. The old
      // process is tree-killed and verified dead BEFORE the replacement is
      // spawned, so there is never a duplicate agent on the conversation.
      if (this.canHandoffLiveTui(originalChildPid)) {
        const handled = await this.handoffQuotaBlockedTui(originalChildPid, cont);
        if (handled) return;
      }
      const whereToGo = res.sessionRef && adapter.id === "codex"
        ? ` The provider conversation id (${res.sessionRef}) is persisted; when the current process exits, the recorded wake plan resumes THAT exact conversation non-interactively, or continue it manually with: codex resume ${res.sessionRef}`
        : "";
      const tuiOnly = adapter.capabilities.nonInteractive === false;
      const reason = tuiOnly
        ? `original ${adapter.displayName} window (pid ${originalChildPid}) is STILL alive. ${adapter.displayName} has no headless resume, so this conversation can only continue inside that window: send a message there, or enable resume.allowPtyInjection and the continuation is typed automatically.`
        : `original agent process (pid ${originalChildPid}) is STILL alive — refusing to start a second agent on the same conversation; close the interactive agent or run: limitless resume ${res.id.slice(0, 8)}.${whereToGo}`;
      if (this.apply({ state: "WAITING_FOR_USER", reason, lastError: undefined, resumeAfterChildExit: !tuiOnly })) {
        // Follow-through: once the user closes the TUI, the recorded plan
        // resumes this exact conversation automatically. The flag is PERSISTED
        // so a supervisor/daemon restart does not lose the plan; onAgentExit
        // and the heartbeat liveness poll both honor it. A TUI-only provider
        // cannot deliver after exit, so it is never re-armed there.
        this.resumeAfterLiveChildExit = !tuiOnly;
      }
      this.ctx.store.audit("resume-refused-live-child", `session=${res.id} pid=${originalChildPid}; no duplicate agent launched`);
      this.ctx.notifier.notify("resume-refused", reason);
      return;
    }



    // Gemini requires an EXACT session index match — never "latest".
    if (adapter.id === "gemini") {
      const spec = geminiResumeSpec(adapter, res, config, this.adapterArgsForLaunch(), cont);
      if (!spec) {
        if (this.humanize({
          kind: "UNKNOWN_ERROR", confidence: 1, source: "inference",
          summary: "Gemini session identity could not be verified against --list-sessions; refusing to resume 'latest'. Resume the correct session manually.",
          rulesetVersion: 0,
        })) {
          this.ctx.notifier.notify("recovery-failed", "gemini session identity unverified — manual review required");
        }
        return;
      }
      await this.launchResume(spec);
      return;
    }
    if (adapter.capabilities.nonInteractive === false) {
      // TUI-only provider (Freebuff): no headless resume exists, and the window
      // that could accept a typed continuation is gone. Park instead of
      // spawning an unattended terminal.
      const ref = res.sessionRef ? ` Reopen the exact chat with: freebuff --continue ${res.sessionRef}.` : "";
      this.humanize({
        kind: "UNKNOWN_ERROR", confidence: 1, source: "inference", rulesetVersion: 0,
        summary: `${adapter.displayName} has no headless resume and its window is not open for a continuation.${ref}`,
      });
      return;
    }
    if (!res.sessionRef) {
      // An empty --resume target silently starts an unrelated conversation in
      // some CLIs. Never deliver a continuation to an unknown conversation.
      if (this.humanize({
        kind: "UNKNOWN_ERROR", confidence: 1, source: "inference",
        summary: "no provider conversation id persisted; refusing to resume an unknown conversation — resume manually",
        rulesetVersion: 0,
      })) {
        this.ctx.notifier.notify("recovery-failed", "session identity missing — manual resume required");
      }
      return;
    }
    // Interactive TUI reattach (opt-in via --reopen-tui): instead of a hidden
    // headless child, re-open the provider's TUI on THIS terminal so the user
    // sees the conversation continue in place (Gemini is excluded by
    // capability: it has no launch-argument resume).
    if (this.canReattachInteractively()) {
      const outcome = await this.launchInteractiveResume(cont);
      if (outcome !== "fallback") return;
      // fallback: the TUI could not be opened; deliver headlessly as before.
    }
    const resumeSpec = adapter.resumeExec({
      sessionRef: res.sessionRef,
      continuation: cont,
      workspace: res.workspace,
      binOverride: config.providers[res.provider]?.bin,
      attempt: res.retryCount + 1,
      mode: "non-interactive",
      adapterArgs: this.adapterArgsForLaunch(),
    });
    await this.launchResume(resumeSpec);
  }

  /** Same-window Continue requires explicit PTY-injection opt-in + live attach. */
  private canInjectContinueIntoTui(pid: number): boolean {
    this.syncDeliverySettings();
    const { adapter, config } = this.ctx;
    if (!config.resume.allowPtyInjection) return false;
    if (adapter.capabilities.ptyInjection !== true) return false;
    if (!this.activeAttach) return false;
    if (this.activeChildPid !== pid || !isPidAlive(pid)) return false;
    return true;
  }

  /**
   * Deliver the continuation into the already-open provider TUI by typing the
   * message (default "Continue") and Enter. The text appears in the agent's
   * own input box and conversation, so the user sees exactly what was sent.
   * No second process is started and no log or status line is written to the
   * user's provider screen.
   */
  private deliverTuiContinue(pid: number): boolean {
    const { adapter, store, coordinator } = this.ctx;
    const res = this.res;
    const attach = this.activeAttach;
    if (!attach) return false;
    // Newlines are flattened for TUI typing: raw line breaks would submit or
    // split the message before the paced Enter.
    const word = this.effectiveContinuation("Continue").replace(/\s*\r?\n\s*/g, " ");
    const op = coordinator.commit(res, [adapter.id, "tui", word], "pty-injection");
    store.updateSession(res.id, {
      retryCount: res.retryCount + 1,
      lastError: undefined,
      lastKind: undefined,
      resetAtMs: undefined,
      resetBasis: undefined,
      nextWakeAtMs: undefined,
      wakeReason: undefined,
      manualWake: false,
    });
    store.setSessionFingerprint(res.id, null);
    if (res.resetAtMs !== undefined) {
      // The open TUI still shows the old quota banner after it scrolls; treat
      // that replay as history, not as a fresh interruption.
      this.satisfiedQuotaResetAtMs = res.resetAtMs;
      store.updateSession(res.id, { satisfiedResetAtMs: res.resetAtMs });
    }
    try {
      // Write the whole message once, then Enter after the TUI has had time to
      // draw it in its input box. Pacing the Enter keeps the text visible even
      // for a long custom message.
      attach.write(word);
      const enterDelay = Math.min(1_500, 150 + word.length * 5);
      const enter = setTimeout(() => {
        try { attach.write("\r"); } catch { /* pty gone */ }
      }, enterDelay);
      enter.unref?.();
    } catch (e) {
      coordinator.markSupersededOrAbandoned(op, "abandoned");
      store.audit("resume-tui-write-failed", `session=${res.id} pid=${pid}: ${(e as Error).message}`);
      return false;
    }
    this.pendingTuiConfirm = op.id;
    coordinator.markDelivered(op);
    store.audit("resume-delivered-tui-continue", `session=${res.id} op=${op.id} pid=${pid} prompt=${JSON.stringify(word)}`);
    this.ctx.notifier.notify("resume-successful", `sent "${reasonShort(word)}" into the open ${adapter.displayName} window`);
    if (!this.apply({ state: "RUNNING", reason: `sent ${JSON.stringify(reasonShort(word))} into the open provider window` })) {
      this.log.warn("continuation was sent, but the RUNNING transition was rejected", { sessionId: res.id, state: this.res.state });
    }
    return true;
  }

  /** Interactive TUI reattach is available only when every gate is explicit. */
  private canReattachInteractively(): boolean {
    const { adapter, config } = this.ctx;
    return this.ctx.reattachInteractive !== undefined
      && config.resume.reopenTui
      && adapter.capabilities.interactiveResumePrompt === true
      && !!this.res.sessionRef;
  }

  /** Gates for the explicit idle quota-blocked TUI handoff (never keystrokes). */
  private canHandoffLiveTui(pid: number): boolean {
    const { adapter, config } = this.ctx;
    const res = this.res;
    if (this.handoffInProgress || this.stopping || !this.ctx.reattachInteractive) return false;
    if (!config.resume.handoffOpenTui || !config.resume.reopenTui) return false;
    if (adapter.capabilities.interactiveResumePrompt !== true || !res.sessionRef) return false;
    if (!this.hasQuotaEvidence()) return false;
    if (this.activeChildPid !== pid || !isPidAlive(pid)) return false;
    const quietFor = this.ctx.clock.nowMs() - this.lastAgentOutputAtMs;
    if (quietFor < config.resume.handoffIdleMs) {
      this.ctx.store.audit("open-tui-handoff-deferred", `session=${res.id} pid=${pid} quietMs=${quietFor} requiredMs=${config.resume.handoffIdleMs}; agent may still be active`);
      return false;
    }
    return true;
  }

  /**
   * Replace one verified-idle, quota-blocked TUI generation with the exact same
   * provider conversation. This is opt-in and process-verified; it is not PTY
   * keystroke injection and never runs while the agent is producing output.
   */
  private async handoffQuotaBlockedTui(pid: number, continuation: string): Promise<boolean> {
    const { store } = this.ctx;
    const res = this.res;
    this.handoffInProgress = true;
    store.audit("open-tui-handoff-start", `session=${res.id} pid=${pid} ref=${res.sessionRef}; verified quota evidence + ${this.ctx.config.resume.handoffIdleMs}ms quiet period`);
    const killed = await killTreePid(pid, 5_000);
    if (!killed.killed || isPidAlive(pid)) {
      this.handoffInProgress = false;
      this.humanize({
        kind: "UNKNOWN_ERROR", confidence: 1, source: "inference",
        summary: `quota-blocked TUI handoff could not be verified: pid ${pid} ${killed.detail}; no replacement was started. Close it manually or resume explicitly.`,
        rulesetVersion: 0,
      });
      store.audit("open-tui-handoff-failed", `session=${res.id} pid=${pid} ${killed.detail}; no second agent launched`);
      return true;
    }
    this.activeChildPid = undefined;
    this.activeProc = undefined;
    this.childKiller = undefined;
    store.updateSession(res.id, { detachPid: undefined });
    store.audit("open-tui-handoff-terminated", `session=${res.id} pid=${pid} verified dead; reopening exact conversation ${res.sessionRef}`);
    // The old attach's exit event is now expected and suppressed by
    // handoffInProgress. The replacement attach is wired by wireAttach(), which
    // also clears the suppress flag for the new generation.
    const outcome = await this.launchInteractiveResume(continuation);
    if (outcome === "fallback") {
      this.handoffInProgress = false;
      store.audit("open-tui-handoff-fallback", `session=${res.id}; old TUI verified dead, interactive reattach unavailable; falling back to headless exact-session delivery`);
      return false;
    }
    if (outcome === "stop") this.handoffInProgress = false;
    return true;
  }

  /**
   * Re-open the provider TUI on the user's terminal and let it consume the
   * continuation (Codex/Claude interactive `resume <id> <prompt>`; Gemini is
   * excluded by capability). Falls back to headless delivery when the attach
   * cannot be established; "stop" means a user/control intent won the race.
   */
  private async launchInteractiveResume(continuation: string): Promise<"delivered" | "fallback" | "stop"> {
    const { store, coordinator, adapter, config } = this.ctx;
    const res = this.res;
    const sessionRef = res.sessionRef;
    if (!sessionRef || !this.ctx.reattachInteractive) return "fallback";
    if (!this.deliveryAllowed()) return "stop";
    const spec = adapter.launch({
      workspace: res.workspace,
      prompt: continuation,
      adapterArgs: this.adapterArgsForLaunch(),
      mode: "interactive",
      binOverride: config.providers[res.provider]?.bin,
      sessionRef,
    });
    const op = coordinator.commit(res, spec.argv, "exec-resume");
    // Clear the stale wake plan: the continuation is being delivered NOW and a
    // leftover deadline must not masquerade as a future quota cycle. A fresh
    // plan is recorded if the reopened TUI reports quota again.
    store.updateSession(res.id, {
      retryCount: res.retryCount + 1,
      lastError: undefined,
      // A new TUI generation starts a new turn; old quota evidence must not
      // classify its eventual normal exit as a fresh quota interruption.
      lastKind: undefined,
      resetAtMs: undefined,
      resetBasis: undefined,
      nextWakeAtMs: undefined,
      wakeReason: undefined,
      manualWake: false,
    });
    store.setSessionFingerprint(res.id, null);
    this.log.info("reopening interactive TUI for continuation", { sessionId: res.id, op: op.id, argv: spec.argv.join(" ") });
    let attach: InteractiveAttach;
    try {
      attach = await this.ctx.reattachInteractive(spec);
    } catch (e) {
      // At-most-once: the commit must be abandoned explicitly, never left
      // sent-unconfirmed for a later reconcile to guess about.
      coordinator.markSupersededOrAbandoned(op, "abandoned");
      store.audit("resume-abandoned", `session=${res.id}; interactive TUI reattach failed: ${String(e)}`);
      this.log.warn("interactive TUI reattach failed; falling back to headless continuation", { sessionId: res.id, error: String(e) });
      return "fallback";
    }
    if (this.stopping || !this.apply({ state: "RUNNING", reason: "interactive TUI reattached; continuation delivered" })) {
      // The user paused/stopped while the TUI was spawning: the fresh child is
      // unsupervised, so terminate and verify it instead of leaving two agents.
      this.log.warn("reattached TUI rejected by session state; terminating it", { sessionId: res.id, state: this.res.state });
      if (attach.pid) {
        await killTreePid(attach.pid, 5_000);
        if (isPidAlive(attach.pid)) {
          store.updateSession(res.id, { lastError: `reattached TUI pid ${attach.pid} could not be verified dead` });
          store.audit("resume-abandoned", `session=${res.id} pid=${attach.pid}; reattached TUI kill unverified`);
        } else {
          store.audit("resume-abandoned", `session=${res.id} pid=${attach.pid}; reattached TUI terminated after state change`);
        }
      }
      attach.cleanup();
      coordinator.markSupersededOrAbandoned(op, "abandoned");
      return "fallback";
    }
    this.wireAttach(attach);
    if (res.resetAtMs !== undefined) {
      // The reopened TUI will replay the rollout (including the past quota
      // banner). Remember the reset that was just satisfied so the replay is
      // recognised as history, not a fresh interruption — persisted so the
      // guard also holds after a supervisor restart.
      this.satisfiedQuotaResetAtMs = res.resetAtMs;
      store.updateSession(res.id, { satisfiedResetAtMs: res.resetAtMs });
    }
    coordinator.markDelivered(op);
    store.audit("resume-delivered-interactive", `session=${res.id} op=${op.id} pid=${attach.pid ?? "?"}`);
    this.ctx.notifier.notify("resume-successful", `continuation delivered via interactive TUI (${spec.argv[0]})`);
    this.resolveReattachWaiter(attach);
    return "delivered";
  }

  /**
   * Effective eligibility + user-intent gate shared by every delivery path
   * The continuation itself may not fire before nextWakeAtMs — the
   * deadline math (provider reset + safety margin + postResetExtraDelayMs) is
   * enforced here, on the LAST path into a spawn, for every delivery mode.
   * All pre-delivery safety gates above (budget, retries, workspace
   * continuity, mode gates, live-child park, identity verification) still ran:
   * an early stale timer can park or fail-safe, it just cannot deliver. The
   * one-shot manualWake intent is its own authorization and bypasses the
   * deadline; a replacement timer keeps the exact plan intact.
   */
  private deliveryAllowed(): boolean {
    const res = this.res;
    // A stop/control request that landed while this delivery was being planned
    // wins: never commit a continuation for a supervisor being torn down.
    if (this.stopping) return false;
    if (!res.manualWake && res.nextWakeAtMs && this.ctx.clock.nowMs() < res.nextWakeAtMs) {
      this.log.debug("delivery gated: before effective eligibility deadline", { sessionId: res.id, nowMs: this.ctx.clock.nowMs(), deadline: res.nextWakeAtMs });
      this.apply({ state: "WAITING_FOR_RESET", reason: "waiting until the effective eligibility deadline" });
      this.ctx.scheduler.schedule(res.id, res.nextWakeAtMs, "quota-reset", () => { void this.wakeCheck("quota-reset"); });
      return false;
    }
    // Re-check immediately before committing: user/control-plane intent observed
    // during planning must not be overwritten by a late wake.
    if (isTerminal(res.state) || res.state === "PAUSED" || res.state === "WAITING_FOR_USER") {
      this.log.info("resume delivery skipped: session requires explicit user action", { sessionId: res.id, state: res.state });
      return false;
    }
    return true;
  }

  private async launchResume(resumeSpec: { argv: string[]; cwd: string; usePty: boolean; streamFormat: "jsonl" | "text" }): Promise<void> {
    const { store, coordinator } = this.ctx;
    const res = this.res;
    if (!this.deliveryAllowed()) return;
    const op = coordinator.commit(res, resumeSpec.argv, "exec-resume");
    if (!this.apply({ state: "RESUMING", reason: "continuation delivery committed" })) {
      // The commit is at-most-once: if the FSM rejects the delivery the op must
      // be abandoned explicitly, never left sent-unconfirmed for a later
      // reconcile to guess about.
      coordinator.markSupersededOrAbandoned(op, "abandoned");
      store.audit("resume-abandoned", `session=${res.id} state=${res.state}; continuation not delivered (transition rejected)`);
      return;
    }
    store.updateSession(res.id, { retryCount: res.retryCount + 1, lastError: undefined, lastKind: undefined, resetAtMs: undefined, resetBasis: undefined });
    // The fingerprint belongs to this quota window only; clear it on delivery
    // so a later wake re-captures fresh continuity evidence (Bug 7 hygiene).
    store.setSessionFingerprint(res.id, null);
    this.log.info("resuming session", { sessionId: res.id, op: op.id, argv: resumeSpec.argv.join(" ") });
    await this.spawn({ argv: resumeSpec.argv, cwd: resumeSpec.cwd, usePty: resumeSpec.usePty, streamFormat: resumeSpec.streamFormat }, "non-interactive");
    // A stop/control request may have landed while the child was spawning. The
    // supervisor is being torn down: kill the just-started child and abandon
    // the op instead of reporting a delivery nobody owns anymore.
    if (this.stopping) {
      const pid = this.activeChildPid;
      if (pid) {
        const kill = await killTreePid(pid, 5_000);
        if (isPidAlive(pid)) {
          store.updateSession(res.id, { lastError: `stop raced continuation delivery; child ${pid} could not be verified dead` });
          store.audit("resume-abandoned-race", `session=${res.id} pid=${pid} kill=${kill.detail}; child may still be alive`);
        } else {
          this.activeChildPid = undefined;
          this.activeProc = undefined;
          this.childKiller = undefined;
          store.audit("resume-abandoned-race", `session=${res.id} pid=${pid} verified dead after stop raced delivery`);
        }
      }
      coordinator.markSupersededOrAbandoned(op, "abandoned");
      return;
    }
    // Delivered only when the child is actually running.
    if (this.activeChildPid) {
      coordinator.markDelivered(op);
      this.ctx.notifier.notify("resume-successful", `continuation delivered via ${resumeSpec.argv[0]} (awaiting confirmation)`);
      store.updateSession(res.id, { unattendedStartedAtMs: res.unattendedStartedAtMs ?? undefined });
    } else {
      coordinator.markSupersededOrAbandoned(op, "abandoned");
      if (this.humanize({ kind: "UNKNOWN_ERROR", confidence: 1, source: "inference", summary: "resume process failed to start", rulesetVersion: 0 })) {
        this.ctx.notifier.notify("recovery-failed", "resume process failed to start; manual review required");
      }
    }
  }

  /* ================= exits and terminals ================= */

  private async onAgentExit(info: { code: number | null; signal: string | null }, mode: string): Promise<void> {
    const res = this.res;
    this.ctx.store.audit("agent-exit", `session=${res.id} code=${info.code} signal=${info.signal}`);
    this.activeChildPid = undefined;
    // The child's exit was OBSERVED: clear the stored pid so the two-agents
    // guard can never false-positive on the same pid REUSED by an unrelated
    // process later. A quota-blocked interactive session
    // whose TUI was closed must stay deliverable via the exact sessionRef.
    if (res.detachPid) this.ctx.store.updateSession(res.id, { detachPid: undefined });
    // Explicit stop/cancel owns the final state. A child exit observed during
    // that teardown is NOT evidence of user cancellation and must never write
    // a competing reason. The same applies while a handoff is deliberately
    // replacing one verified-idle quota-blocked generation with the next.
    if (this.stopping || this.handoffInProgress) {
      this.ctx.store.audit("agent-exit-supervised-stop", `session=${res.id} code=${info.code} signal=${info.signal}; exit state owned by ${this.handoffInProgress ? "handoff" : "explicit stop"}`);
      return;
    }
    if (res.state === "WAITING_FOR_USER") {
      // Live-child refusal follow-through: the agent the two-agents guard was
      // protecting against has now exited, so the wake that was refused earlier
      // may run. Re-arm the durable plan and let the normal wake path resume the
      // exact conversation. The persisted flag is what makes this survive a
      // restart; sessions parked for any other reason stay untouched.
      if (this.resumeAfterLiveChildExit || res.resumeAfterChildExit === true) {
        this.resumeAfterLiveChildExit = false;
        // A deliberate stop/pause tears the supervisor down and kills the TUI
        // itself; that exit must NOT resurrect the plan on a dead supervisor.
        if (this.stopping) return;
        const planned = res.nextWakeAtMs !== undefined
          || this.ctx.scheduler.pending(res.id, "quota-reset") !== undefined;
        if (planned && this.apply({
          state: "WAITING_FOR_RESET",
          reason: "original interactive agent exited after a refused wake; resuming the durable plan",
          resumeAfterChildExit: false,
        })) {
          this.ctx.store.audit("resume-armed-after-live-child-exit", `session=${res.id}; original agent closed, re-arming the durable wake plan`);
          this.ctx.scheduler.schedule(res.id, this.ctx.clock.nowMs() + 100, "quota-reset", () => { void this.wakeCheck("original agent closed after a refused wake"); });
          this.rearmHeartbeat();
        } else if (res.resumeAfterChildExit) {
          // No usable plan remains: clear the durable flag so a later restart
          // does not wait forever on a process that has already exited.
          this.ctx.store.updateSession(res.id, { resumeAfterChildExit: false });
          this.ctx.store.audit("resume-plan-cleared", `session=${res.id}; original child exited but no wake plan remained`);
        }
      }
      return;
    }
    if (isTerminal(res.state) || res.state === "WAITING_FOR_RESET" || res.state === "PAUSED") return;

    // Quota-related exit: a provider that reports the limit and then exits is
    // not a completion and not a user cancellation. Keep the durable wait plan
    // if one exists; otherwise park with an explicit manual-resume message.
    if (this.hasQuotaEvidence()) {
      const planned = this.res.nextWakeAtMs !== undefined
        || this.ctx.scheduler.pending(this.res.id, "quota-reset") !== undefined;
      if (planned) {
        this.log.info("agent terminated after quota report; session state preserved for scheduled resume");
        return;
      }
      if (this.humanize({
        kind: "QUOTA_EXHAUSTED", confidence: 1, source: "inference",
        summary: "agent exited after reporting a limit with no scheduled reset time — resume manually once the provider limit clears",
        rulesetVersion: 0,
      })) {
        this.ctx.notifier.notify("recovery-failed", "quota limit reported without a scheduled reset; manual resume required");
      }
      return;
    }
    if (mode === "interactive") {
      // an interactive TUI exit — normal quit, terminal-window
      // close, or Ctrl+C interrupting the provider's current operation — is
      // NOT task completion and NOT a LIMITLESS cancellation. Preserve the
      // exact conversation; the user may resume it explicitly. Explicit
      // cancel/stop never reaches this branch (handled above by `stopping`).
      const detail = info.signal
        ? `signal ${info.signal}`
        : `exit code ${info.code}`;
      if (this.apply({
        state: "WAITING_FOR_USER",
        reason: `interactive session ended (${detail}); not cancelled — session and exact conversation preserved. Resume with: limitless resume ${this.res.id.slice(0, 8)}`,
        lastError: undefined,
      })) {
        this.ctx.notifier.notify("session-paused", `${this.res.provider} interactive session ended; resume with limitless resume`);
      }
      return;
    }
    if (info.code === 0) {
      // Graceful exit: complete unless we were mid-RESUMING with no confirmation.
      // A resume whose delivery was already CONFIRMED by observed agent output is
      // a normal run finishing — it must not be parked as an ambiguous delivery.
      if (res.state === "RESUMING" && res.resumeOpState !== "confirmed") {
        // Ambiguous delivery: no output observed; do NOT resend.
        if (this.humanize({
          kind: "UNKNOWN_ERROR", confidence: 1, source: "inference",
          summary: "resumed process exited without observable output; continuation delivery is unconfirmed — never re-sending automatically",
          rulesetVersion: 0,
        })) {
          this.ctx.notifier.notify("recovery-failed", "resume delivery unconfirmed; your confirmation required");
        }
        return;
      }
      if (this.markTerminalState("COMPLETED", "agent exited cleanly (non-interactive)")) {
        this.ctx.notifier.notify("session-completed", `${this.res.provider} session ${this.res.id.slice(0, 8)}`);
      }
      return;
    }
    // Non-interactive non-zero exit / OS signal. This is an abnormal
    // interruption, never a cancellation. Preserve identity and park for a
    // deliberate resume instead of writing a false "cancelled by user" state.
    this.log.warn("agent exited abnormally; preserving session", { code: info.code, signal: info.signal });
    this.humanize({
      kind: "UNKNOWN_ERROR", confidence: 1, source: "inference",
      summary: `agent exited abnormally (${info.signal ? `signal ${info.signal}` : `code ${info.code}`}); not cancelled — exact conversation preserved for explicit resume`,
      rulesetVersion: 0,
    });
  }

  private humanize(ev: ClassifiedEvent): boolean {
    const res = this.res;
    const ok = this.apply({ state: "WAITING_FOR_USER", reason: ev.summary, lastError: ev.summary });
    if (!ok) {
      // A late error must never drag a terminal/paused session backwards; the
      // caller must not notify the user about a transition that did not happen.
      this.log.warn("waiting-for-user transition rejected", { sessionId: res.id, from: res.state, reason: ev.summary });
      return false;
    }
    this.log.warn("waiting for user", { sessionId: res.id, reason: ev.summary });
    return true;
  }

  private fail(reason: string): void {
    this.apply({ state: "FAILED", reason });
  }

  private markTerminalState(state: "COMPLETED" | "FAILED" | "CANCELLED", reason: string): boolean {
    if (!this.apply({ state, reason })) return false;
    this.ctx.scheduler.cancel(this.session.id);
    // The child may still be running (a completion marker can arrive before
    // the process actually exits). Keep ownership and the heartbeat alive
    // until the reaper has verified the child is gone; releasing here would
    // let a daemon adopt the session while the old agent still runs on the
    // same workspace.
    if (this.activeChildPid) {
      this.terminalAtMs ??= this.ctx.clock.nowMs();
      this.rearmHeartbeat();
    } else {
      this.terminalAtMs = undefined;
      this.ctx.store.releaseSession(this.session.id);
    }
    return true;
  }

  /* ================= FSM plumbing ================= */

  private apply(intent: {
    state?: import("../core/types.ts").SessionState;
    reason?: string;
    lastError?: string;
    resetAtMs?: number;
    resetBasis?: SessionRecord["resetBasis"];
    nextWakeAtMs?: number;
    wakeReason?: string;
    usageWindow?: number;
    manualWake?: boolean;
    resumeAfterChildExit?: boolean;
  }): boolean {
    const store = this.ctx.store;
    const res = this.res;
    const has = (key: keyof typeof intent): boolean => Object.prototype.hasOwnProperty.call(intent, key);
    // Absent fields are preserved; explicitly present `undefined` clears the
    // column. Without this distinction a later quota plan could inherit a
    // stale reset time (or a paused session could keep a dead wake timer).
    const patch: Partial<SessionRecord> = {};
    if (has("reason")) patch.stateReason = intent.reason;
    if (has("lastError")) patch.lastError = intent.lastError;
    if (has("resetAtMs")) patch.resetAtMs = intent.resetAtMs;
    if (has("resetBasis")) patch.resetBasis = intent.resetBasis;
    if (has("nextWakeAtMs")) patch.nextWakeAtMs = intent.nextWakeAtMs;
    if (has("wakeReason")) patch.wakeReason = intent.wakeReason;
    if (has("usageWindow")) patch.usageWindow = intent.usageWindow;
    if (has("manualWake")) patch.manualWake = intent.manualWake;
    if (has("resumeAfterChildExit")) patch.resumeAfterChildExit = intent.resumeAfterChildExit;

    if (intent.state) {
      const from = res.state as import("../core/types.ts").SessionState;
      // Re-marking the same state is a field patch, not a transition:
      // restart recovery i.e. WAITING_FOR_RESET → WAITING_FOR_RESET must work.
      if (intent.state === from) {
        store.updateSession(res.id, patch);
        return true;
      }
      // Explicit, conservative transition table. Terminal states never change.
      // Recovery-only edges: a restarted supervisor reconciling an interrupted
      // RUNNING/RATE_LIMITED session may re-deliver a continuation (→ RESUMING)
      // or a fresh persisted task (→ RUNNING) from the state it crashed in.
      const allowed: Record<string, string[]> = {
        INITIALIZING: ["RUNNING", "WAITING_FOR_RESET", "FAILED", "CANCELLED", "WAITING_FOR_USER"],
        RUNNING: ["RATE_LIMITED", "WAITING_FOR_RESET", "COMPLETED", "WAITING_FOR_USER", "PAUSED", "FAILED", "CANCELLED", "INITIALIZING", "RESUMING"],
        RATE_LIMITED: ["WAITING_FOR_RESET", "WAITING_FOR_USER", "PAUSED", "FAILED", "CANCELLED", "COMPLETED", "RESUMING", "RUNNING"],
        WAITING_FOR_RESET: ["CHECKING_AVAILABILITY", "PAUSED", "CANCELLED", "FAILED", "WAITING_FOR_USER", "COMPLETED"],
        CHECKING_AVAILABILITY: ["RESUMING", "WAITING_FOR_USER", "PAUSED", "FAILED", "CANCELLED", "WAITING_FOR_RESET", "RUNNING"],
        RESUMING: ["RUNNING", "WAITING_FOR_USER", "RATE_LIMITED", "PAUSED", "FAILED", "CANCELLED", "COMPLETED", "WAITING_FOR_RESET"],
        PAUSED: ["WAITING_FOR_RESET", "CANCELLED", "FAILED", "WAITING_FOR_USER", "COMPLETED"],
        WAITING_FOR_USER: ["RUNNING", "WAITING_FOR_RESET", "CANCELLED", "FAILED", "COMPLETED"],
        COMPLETED: [], FAILED: [], CANCELLED: [],
      };
      if (!(allowed[from] ?? []).includes(intent.state)) {
        this.log.warn("rejected state transition", { sessionId: res.id, from, to: intent.state, reason: intent.reason });
        return false;
      }
      patch.state = intent.state;
      store.updateSession(res.id, patch);
      store.audit("state", `session=${res.id} ${from} -> ${intent.state}: ${intent.reason ?? ""}`);
      this.log.info("state", { sessionId: res.id, from, to: intent.state, reason: intent.reason });
      // A parked CLI wait ends when the session no longer wants an interactive
      // child. WAITING_FOR_RESET/RATE_LIMITED/C… are deliberately NOT resolved:
      // the pending quota cycle must keep the terminal generation alive.
      if (intent.state === "PAUSED" || intent.state === "WAITING_FOR_USER" || isTerminal(intent.state)) {
        this.resolveReattachWaiter(undefined);
      }
      return true;
    }
    // Field-only patch
    store.updateSession(res.id, patch);
    return true;
  }
}

/* ---------- helpers ---------- */

function conservativeAt(cfg: AppConfig, retryCount: number, now: number): number {
  const base = cfg.retry.noResetTimeDelayMs;
  const backoff = Math.min(base * Math.pow(cfg.retry.backoffMultiplier, Math.min(retryCount, 4)), cfg.retry.maxBackoffMs);
  return now + backoff;
}

function fingerprintDiffers(a: WorkspaceFingerprint, b: WorkspaceFingerprint): boolean {
  return a.gitDirtyHash !== b.gitDirtyHash || a.gitHead !== b.gitHead || a.entryCount !== b.entryCount;
}

function reasonShort(s: string): string { return s.length > 100 ? s.slice(0, 99) + "…" : s; }

/** Build a gemini resume spec. Returns undefined when the exact session cannot be verified. */
function geminiResumeSpec(
  adapter: ProviderAdapter,
  res: SessionRecord,
  config: AppConfig,
  adapterArgs?: string[],
  continuationOverride?: string
): { argv: string[]; cwd: string; usePty: boolean; streamFormat: "jsonl" | "text" } | undefined {
  const cont = continuationOverride?.trim() || config.resume.continuationMessage.trim() || adapter.continuationPrompt();
  const g = adapter as ProviderAdapter & { resolveResumeIndex?(ws: string, uuid: string): string | undefined };
  if (!g.resolveResumeIndex || !res.sessionRef) return undefined;
  const idx = g.resolveResumeIndex(res.workspace, res.sessionRef);
  if (!idx) return undefined; // exact identity unresolved — caller parks for the user
  const spec = (adapter as ProviderAdapter & { resumeExec(o: { sessionRef: string; continuation: string; workspace: string; attempt?: number; mode?: string; index?: string; binOverride?: string }): { argv: string[]; cwd: string; usePty: boolean; streamFormat: "jsonl" | "text" } }).resumeExec({
    sessionRef: res.sessionRef ?? "",
    continuation: cont,
    workspace: res.workspace,
    attempt: res.retryCount + 1,
    mode: "non-interactive",
    index: idx,
    binOverride: config.providers[res.provider]?.bin,
    adapterArgs,
  });
  return { argv: spec.argv, cwd: spec.cwd, usePty: spec.usePty, streamFormat: spec.streamFormat };
}
