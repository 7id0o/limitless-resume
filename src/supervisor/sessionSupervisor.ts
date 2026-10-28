import { randomUUID } from "node:crypto";
import type { Clock, Logger, SessionRecord } from "../core/types.ts";
import type { Store } from "../persist/store.ts";
import type { ProviderAdapter, ResumeOptions } from "../providers/types.ts";
import { Scheduler } from "../scheduler/scheduler.ts";
import { ResumeCoordinator } from "../resume/coordinator.ts";
import { Notifier } from "../notify/notify.ts";
import { fingerprint, type WorkspaceFingerprint } from "./fingerprint.ts";
import { AgentProcessFactory } from "./process.ts";
import type { AppConfig } from "../config/config.ts";
import { isTerminal } from "../core/stateMachine.ts";
import { classify, classifyInteractive, isAutoResumeGrade, kindRequiresUserAttention, type StructuredCandidate } from "../detect/classifier.ts";
import { splitStructuredSegments } from "../providers/structured.ts";
import type { ClassifiedEvent, EventKind } from "../core/types.ts";
import { parseResetTime, formatLocal, formatDuration } from "../time/resetTime.ts";
import type { ProviderId } from "../detect/rules.ts";
import { drainStreamBuffer, Utf8ChunkDecoder } from "./streamBuffer.ts";
import { killTreePid } from "./treeKill.ts";
import { InteractiveEventAccumulator } from "../detect/interactiveAccumulator.ts";
import { isPidAlive, type SessionRecordWithMeta } from "../persist/store.ts";
import { mergeAdapterArgs } from "../providers/argv.ts";
import { precreateSessionRef } from "./identity.ts";

/**
 * Session supervisor engine (spec §7): owns one agent session. Runs the FSM,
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
}

const LOW_CONFIDENCE_REPEAT_LIMIT = 3;
/** bytes of agent output that count as "the resumed agent acted on our continuation" */
const CONFIRM_MIN_OUTPUT_BYTES = 40;
/** Consecutive persistence failures tolerated BEFORE the degraded state is entered (§2). */
const PERSISTENCE_FAILURE_LIMIT = 5;
/** Backoff band for persistence-failure heartbeats (bounded, jittered). */
const PERSISTENCE_RETRY_MIN_MS = 1_000;
const PERSISTENCE_RETRY_MAX_MS = 2_000;

export class SessionSupervisor {
  private outputBytes = 0;
  private activeChildPid?: number;
  /** Monotonic child token: only the newest child's exit mutates state. */
  private childToken = 0;
  private fpAtQuota?: WorkspaceFingerprint;
  private lowConfidenceRepeat = 0;
  private childKiller?: () => void;
  /** Handle for verified control-plane termination (cancel/pause). */
  private activeProc?: { exited: Promise<{ code: number | null; signal: string | null }> };
  /**
   * Interactive terminal event accumulator (§3): reassembles multiline provider
   * interruption messages (the real Codex quota message spans two lines) across
   * chunks, ANSI codes and CRLF, deduplicates terminal redraws, and yields ONE
   * logical event with the associated reset time. Recreated per child launch.
   */
  private interactiveAccumulator?: InteractiveEventAccumulator;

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

  constructor(private ctx: SupervisorContext, public session: SessionRecord) {}

  private get res(): SessionRecord {
    this.session = this.ctx.store.getSession(this.session.id) ?? this.session;
    return this.session;
  }

  /* ================= lifecycle ================= */

  async  start(): Promise<void> {
    const { store, scheduler, clock } = this.ctx;
    if (!store.claimSession(this.session.id, { heartbeatMs: 15_000 })) {
      // Ownership conflict (release-blocker): the OTHER supervisor's session
      // must not be mutated into FAILED just because we failed to claim it.
      const owner = store.ownerInfo(this.session.id);
      this.log.warn("refusing to start: session already owned by a live supervisor", { sessionId: this.session.id, ownerPid: owner?.pid });
      store.audit("ownership-conflict", `session=${this.session.id} already owned by pid ${owner?.pid} on ${owner?.host ?? "(remote)"}; existing session state left untouched`);
      throw new Error(`already owned by another running supervisor (pid ${owner?.pid}); stopping does not affect that supervisor`);
    }
    scheduler.schedule(this.session.id, clock.nowMs() + 5_000, "heartbeat", () => { void this.heartbeatTick(); });
    store.audit("supervisor-start", `session=${this.session.id}`);

    const res = this.res;
    if (res.manualWake) {
      // One-shot manual resume intent survived a restart/handoff: replace the
      // reload wake with an immediate attempt (the flag itself is consumed by
      // wakeCheck, so exactly one authorized continuation follows).
      scheduler.schedule(this.session.id, clock.nowMs() + 100, "quota-reset", () => { void this.wakeCheck("manual resume requested"); });
    }
    if ((res.state === "WAITING_FOR_RESET" || res.state === "PAUSED" || (res.state === "INITIALIZING" && res.sessionRef))) {
      // Recovery path after supervisor restart (spec §9/§16-Test6).
      // Restore the persisted quota-pause fingerprint (Bug 7): without it a
      // restarted supervisor would skip external-change detection entirely.
      const fpRaw = (this.res as SessionRecordWithMeta).fpAtQuota ?? (this.session as SessionRecordWithMeta).fpAtQuota;
      if (!this.fpAtQuota && fpRaw) {
        try { this.fpAtQuota = JSON.parse(fpRaw) as WorkspaceFingerprint; } catch { /* corrupt fp: ignore, proceed with fresh capture */ }
      }
      this.apply({
        state: "WAITING_FOR_RESET",
        reason: "restored persisted session; wake time reloaded",
        nextWakeAtMs: res.nextWakeAtMs ?? (res.resetAtMs ? res.resetAtMs + this.ctx.config.resumeSafetyMarginMs + this.ctx.config.postResetExtraDelayMs : clock.nowMs() + this.ctx.config.retry.noResetTimeDelayMs),
        wakeReason: "recovered after restart",
      });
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
   * Terminal sessions are never re-armed: monitoring retired with the session.
   */
  private rearmHeartbeat(delayMs = 5_000): void {
    if (isTerminal(this.res.state)) return;
    this.ctx.scheduler.schedule(this.session.id, this.ctx.clock.nowMs() + delayMs, "heartbeat", () => { void this.heartbeatTick(); });
  }

  /**
   * Supervise an ALREADY-SPAWNED interactive child (the CLI attach path).
   * Avoids double-launching the agent TUI: one process is both the user's
   * terminal session and the supervised child.
   */
  async startWithAttach(attach: { pid?: number; onRaw(cb: (chunk: Buffer | string) => void): void; onExit(cb: (info: { code: number | null; signal: string | null }) => void): void }): Promise<void> {
    const { store, scheduler, clock } = this.ctx;
    if (!store.claimSession(this.session.id, { heartbeatMs: 15_000 })) {
      this.fail("already owned by another running supervisor");
      return;
    }
    store.audit("supervisor-start", `session=${this.session.id} (attached interactive)`);
    scheduler.schedule(this.session.id, clock.nowMs() + 5_000, "heartbeat", () => { void this.heartbeatTick(); });

    const token = ++this.childToken;
    this.activeChildPid = attach.pid;
    this.interactiveAccumulator = undefined; // one accumulator per child generation
    this.activeProc = { exited: new Promise(resolve => attach.onExit(exit => resolve(exit))) };
    if (attach.pid) store.updateSession(this.session.id, { detachPid: attach.pid, state: "RUNNING" });
    else store.updateSession(this.session.id, { state: "RUNNING" });
    this.outputBytes = 0;

    attach.onRaw(chunk => {
      if (token !== this.childToken) return;
      const s = String(chunk);
      this.outputBytes += s.length;
      // Interactive TUIs redraw heavily; classify per line but only react to strong signals.
      this.feedInteractiveText(s);
    });
    attach.onExit(info => {
      if (token !== this.childToken) return;
      this.flushInteractive(); // emit any buffered interruption tail (§3)
      store.audit("agent-exit", `session=${this.session.id} code=${info.code} signal=${info.signal}`);
      void this.onAgentExit(info, "interactive");
    });
  }

  /** Heartbeat tick serialization (§2): never two overlapping ticks for this session. */
  private tickInFlight = false;
  /** Wake serialization: a quota-reset timer and the heartbeat watchdog may both
   * fire near-simultaneously — exactly ONE wakeCheck execution may run at a
   * time, or two racing resume deliveries could be committed (§4). */
  private wakeInFlight = false;
  private persistenceFailures = 0;
  private degradedNotified = false;

  async heartbeatTick(): Promise<void> {
    const { scheduler, clock, store } = this.ctx;
    if (this.tickInFlight) return; // prevent overlapping executions while a tick awaits
    this.tickInFlight = true;
    try {
      if (isTerminal(this.res.state)) { store.releaseSession(this.session.id); return; }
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
        // Persistence error: NEVER fatal (§2). Classify, log once, retry on a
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
          // Safe degraded state (§2): no continuation launches, no ownership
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
      // Cross-process control plane: execute any pending CLI cancel/pause first.
      await this.applyControlRequests();
      const res = this.res;
      if (res.state === "WAITING_FOR_RESET" && res.nextWakeAtMs && clock.nowMs() >= res.nextWakeAtMs) {
        await this.wakeCheck("quota-reset-watchdog");
        // Release-blocker: wakeCheck does NOT reliably re-arm the heartbeat on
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
      // check, state write) must not terminate the supervisor process (§2).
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

  async stop(_cancel?: boolean): Promise<{ verified: boolean; detail: string }> {
    const { scheduler, store } = this.ctx;
    this.flushInteractive(); // no buffered interruption may be lost at teardown
    scheduler.cancel(this.session.id);
    // Real teardown: tree-kill the supervised child and VERIFY it is gone;
    // releasing ownership without that would leak a running agent client
    // (Phase 2: never report success on a DB write alone).
    const pid = this.activeChildPid;
    let verified = true;
    let detail = "no child process";
    if (pid) {
      const r = await killTreePid(pid, 5_000);
      detail = `child pid ${pid}: ${r.detail}`;
      verified = r.killed && !isPidAlive(pid);
      store.audit("child-tree-kill", `session=${this.session.id} pid=${pid} killed=${r.killed} (${r.detail})`);
      this.childKiller?.(); // belt & suspenders for attach-path wrappers
    }
    this.activeChildPid = undefined;
    this.childKiller = undefined;
    this.activeProc = undefined;
    if (!verified) {
      // The child was NOT verifiably terminated: keep ownership and process
      // metadata so a retried control request / intervention still routes here.
      store.updateSession(this.session.id, { lastError: `supervisor stop did not verify child termination — ${detail}` });
      store.audit("supervisor-stop-unverified", `session=${this.session.id} (${detail}); ownership and pid metadata PRESERVED`);
      return { verified: false, detail };
    }
    store.releaseSession(this.session.id);
    store.audit("supervisor-stop", `session=${this.session.id} (${detail})`);
    return { verified: true, detail };
  }

  /**
   * Restart reconciliation for a session left in a transitional state by a
   * crashed/restarted supervisor (release-blocker: orphan recovery).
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
    const { store } = this.ctx;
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
    // Unclear continuation delivery (case D FIRST): the at-most-once
    // coordinator decides — wait-for-user when the previous op is
    // sent-unconfirmed without confirming evidence, never a blind resend.
    const decision = this.ctx.coordinator.decide(res);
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
    if (res.taskPrompt) {      // Fresh task delivery (case B): no provider thread to keep continuity,
      // but the original task IS persisted — the coordinator has already
      // reconciled uncertain prior deliveries above, so re-delivery of the
      // task itself is not an unconfirmed continuation resend.
      await this.launch("fresh", undefined);
      return;
    }    // Neither persisted (case C): nothing safe to (re)deliver — park for
    // manual resumption instead of guessing.
    this.apply({ state: "WAITING_FOR_USER", reason: "supervisor crashed; no persisted task prompt and no provider conversation id — resume manually", lastError: undefined });
  }

  /**
   * Cross-process control plane (Phase 2): the CLI writes a control_requests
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
    const r = await this.forceStop(target, `${req.action} by user (control channel)`);
    store.completeControl(req.id, r.verified ? "done" : "failed", r.detail);
  }

  /**
   * One authorized manual continuation attempt, executed by the process that
   * already owns this session. Consumes the one-shot manualWake intent and
   * reports the OUTCOME (delivery/park), not a mere DB write.
   */
  async resumeNow(reason: string): Promise<{ ok: boolean; detail: string }> {
    const { store, clock } = this.ctx;
    const res = this.res;
    if (isTerminal(res.state)) return { ok: false, detail: `session already terminal (${res.state})` };
    if (res.state === "RUNNING" || res.state === "RESUMING" || res.state === "CHECKING_AVAILABILITY") {
      return { ok: true, detail: "supervised agent already active; continuing to supervise it here" };
    }
    store.updateSession(res.id, {
      state: "WAITING_FOR_RESET",
      stateReason: reason,
      wakeReason: "manual resume requested",
      manualWake: true,
      nextWakeAtMs: clock.nowMs(),
    });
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
        if (isPidAlive(pid)) { verified = false; detail += "; pid still alive"; }
      } else {
        verified = false;
      }
    }
    this.childKiller?.();
    this.childKiller = undefined;

    if (!verified) {
      // Failed-termination coherence (release-blocker): the DB must never say
      // the agent is stopped while the process is still alive. Keep the prior
      // state and ownership, record the failure, cancel every future wake, and
      // keep the heartbeat alive so a retried control request still reaches us.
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
    store.updateSession(this.session.id, { state: target, stateReason: reason, nextWakeAtMs: undefined, wakeReason: undefined, detachPid: undefined, manualWake: false });
    store.releaseSession(this.session.id);
    store.audit(`control-${target.toLowerCase()}`, `session=${this.session.id} verified (${detail})`);
    return { verified, detail };
  }

  /* ================= launching / monitoring ================= */

  private async launch(kind: "fresh" | "resume", resumeOpts?: Omit<ResumeOptions, "sessionRef" | "continuation" | "workspace">): Promise<void> {
    const { adapter, store, config } = this.ctx;
    void resumeOpts;
    const mode = (kind === "resume" ? "non-interactive" : this.ctx.interactive ? "interactive" : "non-interactive") as "interactive" | "non-interactive";
    const adapterArgs = this.adapterArgsForLaunch();
    const binOverride = config.providers[this.res.provider]?.bin;
    let sessionRef = this.res.sessionRef || (adapter.id === "gemini" ? randomUUID() : undefined);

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
    }

    const opts = {
      workspace: this.res.workspace,
      // Fresh headless launches MUST carry the original task (spec §1.1).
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
    const spec = adapter.launch(opts);
    store.updateSession(this.session.id, {
      state: "RUNNING",
      masterArgv: spec.argv.join(" "),
      lastError: undefined,
    });
    this.log.info("launching agent", { sessionId: this.session.id, argv: spec.argv.join(" "), cwd: spec.cwd, mode: opts.mode });
    await this.spawn(spec, opts.mode);
  }

  private async spawn(spec: { argv: string[]; cwd: string; usePty: boolean; streamFormat: "jsonl" | "text" }, mode: "interactive" | "non-interactive"): Promise<void> {
    const { store, clock } = this.ctx;
    const factory = new AgentProcessFactory(this.log);
    const { proc, onData } = await factory.spawn(spec);
    this.activeChildPid = proc.pid;
    this.activeProc = proc;
    const token = ++this.childToken;
    this.utf8acer = new Utf8ChunkDecoder();
    this.interactiveAccumulator = undefined; // one accumulator per child generation
    this.childKiller = () => { try { proc.kill("SIGKILL"); } catch { /* gone */ } };
    if (proc.pid) store.updateSession(this.session.id, { detachPid: proc.pid });
    this.outputBytes = 0;

    onData(chunk => { if (token === this.childToken && this.utf8acer) this.feedLines(chunk); });
    void clock;
    proc.exited.then(info => {
      if (token !== this.childToken) {
        // A previous child's late close must not disturb the current resume.
        this.log.debug("stale child exit ignored", { token, code: info.code });
        return;
      }
      this.feedLines(this.utf8acer?.final() ?? ""); // multi-byte tail, if any
      this.flushLines();
      this.flushInteractive(); // emit any buffered interruption tail (§3)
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
      this.handleLine(line);
    }
  }

  /** Flush any buffered partial line (called when the child exits). */
  private flushLines(): void {
    const rest = this.lineBuf;
    this.lineBuf = "";
    if (rest.trim().length === 0) return;
    this.outputBytes += rest.length;
    this.handleLine(rest);
  }

  private lineBuf = "";

  /**
   * Interactive (TUI) streams arrive as ANSI-heavy redraws without a stable
   * line discipline. Keep line-aware classification, route through the
   * multiline accumulator (§3), and never accumulate a giant buffer.
   */
  private feedInteractiveText(chunk: string): void {
    let pending = (this.lineBuf + chunk).slice(-8000); // bounded redraw window
    const split = pending.split(/\r?\n/);
    pending = split.pop()!;
    this.lineBuf = pending;
    for (const line of split) {
      this.handleLinePty(line);
    }
  }

  private handleLinePty(line: string): void {
    if (line.trim().length === 0) return;
    // Interactive TUIs still emit structured identity events in their stream
    // (real Codex 0.16x prints `{"type":"thread.started","thread_id":…}` even
    // in TUI mode). Extracting the provider conversation id here gives the
    // exact-session identification the recovery planner needs (release-blocker
    // §3: no invented ids, no "latest session" guessing), while a bare reassembled quota line alone could never. The
    // identity is PERSISTED via noteSessionRef before any wait state.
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

  /** Emit any buffered interruption context (child exit path, §3). */
  private flushInteractive(): void {
    if (!this.interactiveAccumulator) return;
    const ev = this.interactiveAccumulator.flush();
    this.interactiveAccumulator = undefined;
    if (ev) this.applyEvent(ev);
  }

  private lastInfoAt = 0;

  private handleLine(line: string): void {
    const { adapter, store, clock } = this.ctx;
    if (adapter.capabilities.structuredEvents && line.includes(`{"`)) {
      const clean = line.trimStart().startsWith("{");
      const segs = clean ? [line] : splitStructuredSegments(line);
      for (const seg of segs) {
        const ext = adapter.parseStreamLine(seg);
        for (const ref of ext.sessionRefs) {
          if (ref && ref !== this.res.sessionRef) {
            store.updateSession(this.session.id, { sessionRef: ref });
          }
        }
        // Confirmation: any agent activity after delivery confirms the op.
        if (this.res.resumeOpState === "sent-unconfirmed" && ext.candidates.some(c => c.kind !== "INFO")) {
          const rid = this.res.resumeOpId;
          if (rid) {
            const op = this.ctx.store.resumeOp(rid);
            if (op && op.state === "sent-unconfirmed") {
              // Single authoritative increment: coordinator.markConfirmed() bumps
              // exactly once. Duplicate structured events are deduplicated by the
              // op-state guard; calling bumpResumeCount here would multiply-count
              // one successful resumption (recorded 3x historically).
              this.ctx.coordinator.markConfirmed(op);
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
      // Glued blob (newline-stripped stream): fall through so textual rules
      // still see the prose inside it (interruption wording, reset clock …).
    }
    // Confirmation via plain-text streams too — resumed child said anything meaningful.
    if (this.res.resumeOpState === "sent-unconfirmed" && this.outputBytes > CONFIRM_MIN_OUTPUT_BYTES && !isTerminal(this.res.state)) {
      const rid = this.res.resumeOpId;
      if (rid) {
        const op = this.ctx.store.resumeOp(rid);
        if (op && op.state === "sent-unconfirmed") this.ctx.coordinator.markConfirmed(op);
      }
    }
    const ev = classify(this.res.provider as ProviderId, line);
    if (!ev) return;
    if (ev.kind === "INFO") {
      if (clock.nowMs() - this.lastInfoAt < 400) return;
      this.lastInfoAt = clock.nowMs();
      store.appendEvent({ sessionId: this.session.id, kind: "INFO", confidence: ev.confidence, source: ev.source, summary: ev.summary, raw: undefined });
      return;
    }
    store.appendEvent({ sessionId: this.session.id, kind: ev.kind, confidence: ev.confidence, source: ev.source, summary: ev.summary, raw: ev.raw });
    this.applyEvent(ev);
  }

  /* ================= event handling ================= */

  private applyEvent(ev: ClassifiedEvent): void {
    const res = this.res;
    this.log.debug("event", { sessionId: res.id, kind: ev.kind, confidence: ev.confidence, summary: ev.summary });
    if (ev.kind !== "INFO") {
      this.ctx.store.appendEvent({
        sessionId: res.id, kind: ev.kind, confidence: ev.confidence, source: ev.source,
        summary: ev.summary, raw: ev.raw, atMs: this.ctx.clock.nowMs(),
      });
    }

    if (ev.kind === "COMPLETED") {
      if (ev.source === "structured" || ev.confidence >= 0.8) {
        this.markTerminalState("COMPLETED", ev.summary);
        this.ctx.notifier.notify("session-completed", `${res.provider} session ${res.id.slice(0, 8)}`);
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
      // Duplicate-terminal-event protection (§3/§4): while a quota wait is
      // already planned, a repeated repaint of the same interruption must not
      // create a second recovery schedule or consume another usage window.
      // A LATER event with a DIFFERENT authoritative reset time safely UPDATES
      // the existing plan instead.
      if (res.state === "WAITING_FOR_RESET" && res.nextWakeAtMs) {
        if (ev.resetAtMs && Math.abs(ev.resetAtMs - (res.resetAtMs ?? 0)) > 60_000) {
          // Authoritative upgrade of the same interruption's reset plan.
          this.log.info("updating existing quota plan with a later, more precise reset time", {
            sessionId: res.id, from: res.resetAtMs, to: ev.resetAtMs });
          // SAME interruption (release requirement): the extra post-reset delay
          // applies EXACTLY ONCE per interruption — never doubled by updates.
          const withMargin = ev.resetAtMs + this.ctx.config.resumeSafetyMarginMs + this.ctx.config.postResetExtraDelayMs;
          this.apply({ resetAtMs: ev.resetAtMs, resetBasis: ev.resetBasis, nextWakeAtMs: withMargin, wakeReason: "reset time updated from provider output" });
          this.ctx.store.appendEvent({ sessionId: res.id, kind: "INFO", confidence: 1, source: "inference", summary: `quota reset plan updated to ${new Date(withMargin).toISOString()}` });
          this.ctx.scheduler.schedule(res.id, withMargin, "quota-reset", () => { void this.wakeCheck("quota-reset"); });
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
      // Spec §1.7: vague wording ("try again in 5m") without a parsable reset
      // time must never schedule an automatic recovery on its own.
      if (ev.requiresReset && !ev.resetAtMs) {
        const parsed = ev.raw ? parseResetTime(ev.raw, this.ctx.clock.nowMs(), { wallClockAssumesLocal: true }) : undefined;
        if (!parsed?.atMs) {
          this.humanize({ ...ev, summary: `limit-related message without a resolvable reset time; manual handling (${ev.summary})` });
          return;
        }
      }
      this.prepareWait(ev.resetAtMs, ev.summary, ev.kind, ev.raw, ev.resetBasis);
      return;
    }
    if (ev.kind === "UNKNOWN_ERROR") {
      this.ctx.store.updateSession(res.id, { lastKind: ev.kind, lastConfidence: ev.confidence, lastError: ev.summary });
    }
  }

  /* ================= waits ================= */

  private prepareWait(resetAtMs: number | undefined, why: string, kind: EventKind, raw?: string, resetBasisHint?: SessionRecord["resetBasis"]): void {
    const res = this.res;
    const now = this.ctx.clock.nowMs();
    const cfg = this.ctx.config;
    let basis: SessionRecord["resetBasis"];
    let at: number;

    if (resetAtMs && resetAtMs > now) {
      at = resetAtMs;
      // The provider-declared basis is authoritative when the event carries it
      // (provider wall-clock reset times must NOT be mislabeled as unix
      // epochs — release-blocker §3: the recorded basis is user-facing
      // diagnostics and recovery evidence).
      basis = resetBasisHint ?? "absolute-unix-seconds";
    } else if (raw && kind === "QUOTA_EXHAUSTED" && (this.ctx.adapter.capabilities.structuredEvents === false || resetAtMs === undefined)) {
      // Text fallback: provider wall-clock reset time ("resets at 4:30 PM").
      const parsed = parseResetTime(raw, now, { wallClockAssumesLocal: true });
      if (parsed.atMs && parsed.atMs > now) {
        at = parsed.atMs;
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

    this.apply({ state: "RATE_LIMITED", reason: why });
    this.fpAtQuota = fingerprint(res.workspace); // capture while agent is idle
    this.ctx.store.setSessionFingerprint(res.id, JSON.stringify(this.fpAtQuota));
    // The effective eligibility deadline for PROVIDER reset times:
    // providerReset + safety margin + extra post-reset delay (60s default).
    // Conservative-policy waits (`at` right-shifted from now) respect their own
    // self-imposed safety margin; the extra provider-reset delay doesn't apply — 
    // they already can't fire early by defination.
    const withMargin = basis === "conservative-policy" ? at : at + cfg.resumeSafetyMarginMs + cfg.postResetExtraDelayMs;
    this.apply({
      state: "WAITING_FOR_RESET", reason: why,
      resetAtMs: resetAtMs ?? undefined, resetBasis: basis,
      nextWakeAtMs: withMargin, wakeReason: why,
      usageWindow: res.usageWindow + 1,   // each legitimate quota wait consumes a window
    });
    this.ctx.store.appendEvent({ sessionId: res.id, kind: "INFO", confidence: 1, source: "inference", summary: `waiting until ${new Date(withMargin).toISOString()} (${why})` });
    this.ctx.notifier.notify(basis === "conservative-policy" ? "resume-scheduled" : "quota-exhausted",
      `next attempt at ${formatLocal(withMargin)} (in ${formatDuration(withMargin - now)})`);
    this.ctx.scheduler.schedule(res.id, withMargin, "quota-reset", () => { void this.wakeCheck("quota-reset"); });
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
    } finally {
      this.wakeInFlight = false;
    }
  }

  private async runWakeCheck(reason: string): Promise<void> {
    const { store, clock, scheduler, config, notifier, coordinator } = this.ctx;
    const res = this.res;
    if (isTerminal(res.state) || res.state !== "WAITING_FOR_RESET") return;
    void reason; // scheduling reason is opaque to the check itself
    this.apply({ state: "CHECKING_AVAILABILITY", reason: "wake fired" });

    // 1. budget guard (spec §13)
    if (res.budgetExpiresAtMs && clock.nowMs() > res.budgetExpiresAtMs) {
      this.apply({ state: "PAUSED", reason: "unattended budget exhausted" });
      scheduler.cancel(res.id);
      return;
    }
    // 2. retry budgets
    if (res.retryCount >= config.retry.maxRetriesPerInterruption || res.usageWindow >= config.retry.maxUsageWindows) {
      this.humanize({ kind: "UNKNOWN_ERROR", confidence: 1, source: "inference", summary: "retry budget exhausted; manual resumption required", rulesetVersion: 0 });
      notifier.notify("recovery-failed", `session ${res.id.slice(0, 8)} needs manual resume`);
      return;
    }
    // 3. workspace continuity
    if (this.fpAtQuota) {
      const after = fingerprint(res.workspace);
      if (fingerprintDiffers(this.fpAtQuota, after)) {
        this.humanize({ kind: "UNKNOWN_ERROR", confidence: 1, source: "inference", summary: "workspace changed externally while waiting; continuity not guaranteed", rulesetVersion: 0 });
        notifier.notify("recovery-failed", "workspace changed while waiting — manual review required");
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
      this.humanize({ kind: "UNKNOWN_ERROR", confidence: 1, source: "inference", summary: decision.reason, rulesetVersion: 0 });
      notifier.notify("recovery-failed", reasonShort(decision.reason));
      return;
    }

    // 6. deliver
    this.apply({ state: "RESUMING", reason: "availability verified; delivering continuation" });
    await this.deliverResume();
  }

  private async deliverResume(): Promise<void> {
    const { adapter, coordinator, config } = this.ctx;
    const res = this.res;
    const cont = adapter.continuationPrompt();

    // TWO-AGENTS GUARD (§4): never launch a second coding agent on the same
    // conversation while the ORIGINAL process is still alive (interactive TUI
    // that reported quota but stayed open). Spawning a non-interactive resume
    // here would create two live Codex/Claude/Gemini processes on one task.
    // The session parks with an explicit, actionable reason instead; the wake
    // plan stays durable, and once the original process exits (TUI closed), a
    // later wake or `limitless resume <id>` delivers the exact-session
    // continuation normally.
    const originalChildPid = this.activeChildPid ?? res.detachPid;
    if (originalChildPid && isPidAlive(originalChildPid)) {
      const whereToGo = res.sessionRef && adapter.id === "codex"
        ? ` The provider conversation id (${res.sessionRef}) is persisted; when the current process exits, the recorded wake plan resumes THAT exact conversation non-interactively, or continue it manually with: codex resume ${res.sessionRef}`
        : "";
      const reason = `original agent process (pid ${originalChildPid}) is STILL alive — refusing to start a second agent on the same conversation; close the interactive agent or run: limitless resume ${res.id.slice(0, 8)}.${whereToGo}`;
      this.apply({ state: "WAITING_FOR_USER", reason, lastError: undefined });
      this.ctx.store.audit("resume-refused-live-child", `session=${res.id} pid=${originalChildPid}; no duplicate agent launched`);
      this.ctx.notifier.notify("resume-refused", reason);
      return;
    }



    // Gemini requires an EXACT session index match — never "latest" (§1.6).
    if (adapter.id === "gemini") {
      const spec = geminiResumeSpec(adapter, res, config, this.adapterArgsForLaunch());
      if (!spec) {
        this.humanize({
          kind: "UNKNOWN_ERROR", confidence: 1, source: "inference",
          summary: "Gemini session identity could not be verified against --list-sessions; refusing to resume 'latest'. Resume the correct session manually.",
          rulesetVersion: 0,
        });
        this.ctx.notifier.notify("recovery-failed", "gemini session identity unverified — manual review required");
        return;
      }
      await this.launchResume(spec);
      return;
    }
    const resumeSpec = adapter.resumeExec({
      sessionRef: res.sessionRef ?? "",
      continuation: cont,
      workspace: res.workspace,
      binOverride: config.providers[res.provider]?.bin,
      attempt: res.retryCount + 1,
      mode: "non-interactive",
      adapterArgs: this.adapterArgsForLaunch(),
    });
    await this.launchResume(resumeSpec);
  }

  private async launchResume(resumeSpec: { argv: string[]; cwd: string; usePty: boolean; streamFormat: "jsonl" | "text" }): Promise<void> {
    const { store, coordinator } = this.ctx;
    const res = this.res;
    // Effective eligibility deadline (release requirement §2.2): the automatic
    // CONTINUATION ITSELF may not fire before nextWakeAtMs — the deadline math
    // (provider reset + safety margin + postResetExtraDelayMs) is enforced
    // here, on the LAST path into a spawn, for every delivery mode. All
    // pre-delivery safety gates above (budget, retries, workspace continuity,
    // mode gates, live-child park, identity verification) still ran: an early
    // stale timer can park or fail-safe, it just cannot deliver. The one-shot
    // manualWake intent is its own authorization and bypasses the deadline; a
    // replacement timer keeps the exact plan intact.
    if (!res.manualWake && res.nextWakeAtMs && this.ctx.clock.nowMs() < res.nextWakeAtMs) {
      this.log.debug("delivery gated: before effective eligibility deadline", { sessionId: res.id, nowMs: this.ctx.clock.nowMs(), deadline: res.nextWakeAtMs });
      this.apply({ state: "WAITING_FOR_RESET", reason: "waiting until the effective eligibility deadline" });
      this.ctx.scheduler.schedule(res.id, res.nextWakeAtMs, "quota-reset", () => { void this.wakeCheck("quota-reset"); });
      return;
    }
    const op = coordinator.commit(res, resumeSpec.argv, "exec-resume");
    store.updateSession(res.id, { state: "RESUMING", retryCount: res.retryCount + 1, lastError: undefined });
    // The fingerprint belongs to this quota window only; clear it on delivery
    // so a later wake re-captures fresh continuity evidence (Bug 7 hygiene).
    store.setSessionFingerprint(res.id, null);      this.log.info("resuming session", { sessionId: res.id, op: op.id, argv: resumeSpec.argv.join(" ") });
    await this.spawn({ argv: resumeSpec.argv, cwd: resumeSpec.cwd, usePty: resumeSpec.usePty, streamFormat: resumeSpec.streamFormat }, "non-interactive");
    // Delivered only when the child is actually running.
    if (this.activeChildPid) {
      coordinator.markDelivered(op);
      this.ctx.notifier.notify("resume-successful", `continuation delivered via ${resumeSpec.argv[0]} (awaiting confirmation)`);
      store.updateSession(res.id, { unattendedStartedAtMs: res.unattendedStartedAtMs ?? undefined });
    } else {
      coordinator.markSupersededOrAbandoned(op, "abandoned");
      this.humanize({ kind: "UNKNOWN_ERROR", confidence: 1, source: "inference", summary: "resume process failed to start", rulesetVersion: 0 });
    }
  }

  /* ================= exits and terminals ================= */

  private async onAgentExit(info: { code: number | null; signal: string | null }, mode: string): Promise<void> {
    const res = this.res;
    this.ctx.store.audit("agent-exit", `session=${res.id} code=${info.code} signal=${info.signal}`);
    this.activeChildPid = undefined;
    // The child's exit was OBSERVED: clear the stored pid so the two-agents
    // guard can never false-positive on the same pid REUSED by an unrelated
    // process later (release-blocker §3: quota-blocked interactive sessions
    // whose TUI was closed must stay deliverable via the exact sessionRef).
    if (res.detachPid) this.ctx.store.updateSession(res.id, { detachPid: undefined });
    if (isTerminal(res.state) || res.state === "WAITING_FOR_RESET" || res.state === "PAUSED" || res.state === "WAITING_FOR_USER") return;

    if (info.code === 0) {
      // Graceful exit: complete unless we were mid-RESUMING with no confirmation.
      if (res.state === "RESUMING") {
        // Ambiguous delivery (spec §16-Test11): no output observed; do NOT resend.
        this.humanize({
          kind: "UNKNOWN_ERROR", confidence: 1, source: "inference",
          summary: "resumed process exited without observable output; continuation delivery is unconfirmed — never re-sending automatically",
          rulesetVersion: 0,
        });
        this.ctx.notifier.notify("recovery-failed", "resume delivery unconfirmed; your confirmation required");
        return;
      }
      if (this.res.lastKind === "QUOTA_EXHAUSTED") {
        // Agent died right after reporting the limit: retain session, rely on scheduled resume (Test 5).
        this.log.info("agent terminated after quota report; session state preserved for scheduled resume");
        return;
      }
      if (mode === "interactive") {
        // Spec §1.8: a user exiting an interactive TUI is NOT evidence of task
        // completion. Park the session so it can be resumed later without us
        // ever having inferred COMPLETED from a human closing the terminal.
        this.apply({
          state: "WAITING_FOR_USER",
          reason: "interactive session ended by user; session is preserved — resume with: limitless resume " + this.res.id.slice(0, 8),
          lastError: undefined,
        });
        this.ctx.notifier.notify("session-paused", `${this.res.provider} interactive session ended; resume with limitless resume`);
        return;
      }
      this.markTerminalState("COMPLETED", "agent exited cleanly (non-interactive)");
      this.ctx.notifier.notify("session-completed", `${this.res.provider} session ${this.res.id.slice(0, 8)}`);
    } else if (info.code === 130 || info.code === 143 || info.signal) {
      // Ctrl+C / SIGTERM: intentional termination (spec §4), not a crash.
      this.log.info("agent terminated intentionally", { code: info.code, signal: info.signal });
      this.markTerminalState("CANCELLED", `terminated by signal ${info.signal ?? info.code}`);
    } else {
      this.humanize({ kind: "UNKNOWN_ERROR", confidence: 1, source: "inference", summary: `agent crashed (exit ${info.code}, ${info.signal ?? "no signal"})`, rulesetVersion: 0 });
    }
  }

  private humanize(ev: ClassifiedEvent): void {
    const res = this.res;
    this.apply({ state: "WAITING_FOR_USER", reason: ev.summary, lastError: ev.summary });
    this.log.warn("waiting for user", { sessionId: res.id, reason: ev.summary });
  }

  private fail(reason: string): void {
    this.apply({ state: "FAILED", reason });
  }

  private markTerminalState(state: "COMPLETED" | "FAILED" | "CANCELLED", reason: string): void {
    this.apply({ state, reason });
    this.ctx.scheduler.cancel(this.session.id);
    this.ctx.store.releaseSession(this.session.id);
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
  }): void {
    const store = this.ctx.store;
    const res = this.res;
    if (intent.state) {
      const from = res.state as import("../core/types.ts").SessionState;
      // Re-marking the same state is a field patch, not a transition:
      // restart recovery i.e. WAITING_FOR_RESET → WAITING_FOR_RESET must work.
      if (intent.state === from) {
        store.updateSession(res.id, {
          stateReason: intent.reason,
          lastError: intent.lastError ?? res.lastError,
          resetAtMs: intent.resetAtMs ?? res.resetAtMs,
          resetBasis: intent.resetBasis ?? res.resetBasis,
          nextWakeAtMs: intent.nextWakeAtMs ?? res.nextWakeAtMs,
          wakeReason: intent.wakeReason !== undefined ? intent.wakeReason : res.wakeReason,
          usageWindow: intent.usageWindow ?? res.usageWindow,
        });
        return;
      }
      // Explicit, conservative transition table. Terminal states never change.
      const allowed: Record<string, string[]> = {
        INITIALIZING: ["RUNNING", "WAITING_FOR_RESET", "FAILED", "CANCELLED", "WAITING_FOR_USER"],
        RUNNING: ["RATE_LIMITED", "COMPLETED", "WAITING_FOR_USER", "PAUSED", "FAILED", "CANCELLED", "INITIALIZING"],
        RATE_LIMITED: ["WAITING_FOR_RESET", "WAITING_FOR_USER", "PAUSED", "FAILED", "CANCELLED", "COMPLETED"],
        WAITING_FOR_RESET: ["CHECKING_AVAILABILITY", "PAUSED", "CANCELLED", "FAILED", "WAITING_FOR_USER", "COMPLETED"],
        CHECKING_AVAILABILITY: ["RESUMING", "WAITING_FOR_USER", "PAUSED", "FAILED", "CANCELLED", "WAITING_FOR_RESET"],
        RESUMING: ["RUNNING", "WAITING_FOR_USER", "RATE_LIMITED", "PAUSED", "FAILED", "CANCELLED", "COMPLETED", "WAITING_FOR_RESET"],
        PAUSED: ["WAITING_FOR_RESET", "CANCELLED", "FAILED", "WAITING_FOR_USER", "COMPLETED"],
        WAITING_FOR_USER: ["RUNNING", "WAITING_FOR_RESET", "CANCELLED", "FAILED", "COMPLETED"],
        COMPLETED: [], FAILED: [], CANCELLED: [],
      };
      if (!(allowed[from] ?? []).includes(intent.state)) {
        this.log.warn("rejected state transition", { sessionId: res.id, from, to: intent.state, reason: intent.reason });
        return;
      }
      store.updateSession(res.id, {
        state: intent.state,
        stateReason: intent.reason,
        lastError: intent.lastError ?? res.lastError,
        resetAtMs: intent.resetAtMs ?? res.resetAtMs,
        resetBasis: intent.resetBasis ?? res.resetBasis,
        nextWakeAtMs: intent.nextWakeAtMs ?? res.nextWakeAtMs,
        wakeReason: intent.wakeReason !== undefined ? intent.wakeReason : res.wakeReason,
        usageWindow: intent.usageWindow ?? res.usageWindow,
      });
      store.audit("state", `session=${res.id} ${from} -> ${intent.state}: ${intent.reason ?? ""}`);
      this.log.info("state", { sessionId: res.id, from, to: intent.state, reason: intent.reason });
      return;
    }
    // Field-only patch
    store.updateSession(res.id, {
      resetAtMs: intent.resetAtMs ?? res.resetAtMs,
      resetBasis: intent.resetBasis ?? res.resetBasis,
      nextWakeAtMs: intent.nextWakeAtMs ?? res.nextWakeAtMs,
      wakeReason: intent.wakeReason !== undefined ? intent.wakeReason : res.wakeReason,
    });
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
  adapterArgs?: string[]
): { argv: string[]; cwd: string; usePty: boolean; streamFormat: "jsonl" | "text" } | undefined {
  const cont = adapter.continuationPrompt();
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
