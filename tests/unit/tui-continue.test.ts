/**
 * Same-window interactive continuation: at quota reset the still-open provider
 * TUI receives ONLY "Continue" + Enter; no second agent is started, no long
 * prompt is pasted, and the supervisor never writes log lines to that screen.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { Store, isPidAlive } from "../../src/persist/store.ts";
import { SessionSupervisor, type InteractiveAttach, type SupervisorContext } from "../../src/supervisor/sessionSupervisor.ts";
import { RealClock } from "../../src/core/clock.ts";
import { Scheduler } from "../../src/scheduler/scheduler.ts";
import { StructuredLogger } from "../../src/logging/logger.ts";
import { Notifier } from "../../src/notify/notify.ts";
import { getAdapter } from "../../src/providers/registry.ts";
import { ResumeCoordinator } from "../../src/resume/coordinator.ts";
import { killTreePid } from "../../src/supervisor/treeKill.ts";
import { testConfig } from "../e2e/helpers.ts";
import type { SessionRecord } from "../../src/core/types.ts";

let root: string;
let store: Store;
const spawnedPids: number[] = [];
const log = new StructuredLogger({ level: "error", quiet: true, timestamps: false });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "limitless-tui-continue-"));
  store = new Store(join(root, "state.db"));
});

afterEach(async () => {
  store.close();
  for (const pid of spawnedPids) { await killTreePid(pid, 3_000); }
  spawnedPids.length = 0;
  try { rmSync(root, { recursive: true, force: true }); } catch { /* busy handles */ }
});

type AnyProvider = SessionRecord["provider"];

function buildCtx(allowPtyInjection: boolean, provider: AnyProvider = "codex"): SupervisorContext {
  const clock = new RealClock();
  const cfg = testConfig(root, provider, process.execPath);
  cfg.autoResume = true;
  cfg.resume = { ...cfg.resume, allowPtyInjection };
  return {
    store,
    clock,
    scheduler: new Scheduler(clock, log),
    log,
    notifier: new Notifier(cfg),
    config: cfg,
    adapter: getAdapter(provider),
    coordinator: new ResumeCoordinator(store, log, clock),
    interactive: true,
  };
}

function spawnLiveProcess(): number {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000);"], { stdio: "ignore" });
  spawnedPids.push(child.pid!);
  return child.pid!;
}

function makeWaitingSession(workspace: string, provider: AnyProvider = "codex"): SessionRecord {
  const s = store.createSession({
    provider,
    displayName: getAdapter(provider).displayName,
    workspace,
    state: "WAITING_FOR_RESET",
  });
  store.updateSession(s.id, {
    sessionRef: "thr_tui_continue_01",
    resetAtMs: Date.now() - 60_000,
    resetBasis: "provider-local-clock",
    nextWakeAtMs: Date.now() - 1_000,
    wakeReason: "quota",
  });
  return store.getSession(s.id)!;
}

function captureAttach(pid: number): InteractiveAttach & { writes: string[]; raw: (s: string) => void } {
  const writes: string[] = [];
  let rawCb: ((chunk: Buffer | string) => void) | undefined;
  return {
    pid,
    write: (d: string) => { writes.push(d); },
    onRaw: (cb: (chunk: Buffer | string) => void) => { rawCb = cb; },
    onExit: () => {},
    cleanup: () => {},
    raw: (s: string) => rawCb?.(s),
    writes,
  };
}

describe("same-window Continue after reset", () => {
  it("types only Continue + Enter into the live TUI and starts no second agent", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const ctx = buildCtx(true);
    const session = makeWaitingSession(ws);
    const childPid = spawnLiveProcess();
    const attach = captureAttach(childPid);
    const sup = new SessionSupervisor(ctx, session);
    (sup as unknown as { wireAttach(a: InteractiveAttach): void }).wireAttach(attach);

    await (sup as unknown as { wakeCheck(r: string): Promise<void> }).wakeCheck("quota-reset");
    await new Promise(r => setTimeout(r, 200));

    expect(attach.writes).toEqual(["Continue", "\r"]);
    await new Promise(r => setTimeout(r, 250));
    const after = store.getSession(session.id)!;
    expect(attach.writes).toEqual(["Continue", "\r"]);
    expect(after.state).toBe("RUNNING");
    expect(after.retryCount).toBe(1);
    expect(after.nextWakeAtMs).toBeUndefined();
    expect(after.resetAtMs).toBeUndefined();
    const op = store.resumeOp(after.resumeOpId!);
    expect(op?.deliveryMode).toBe("pty-injection");
    expect(op?.state).toBe("sent-unconfirmed");
    // The original child was never replaced or killed.
    expect(isPidAlive(childPid)).toBe(true);
    expect(store.countResumeOps(session.id)).toBe(1);

    // Later output in the same TUI confirms the delivery.
    attach.raw("x".repeat(60));
    expect(store.getSession(session.id)!.resumeOpState).toBe("confirmed");
    expect(store.getSession(session.id)!.resumeCount).toBe(1);
  });

  it("types the configured custom continuation message instead of Continue", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const ctx = buildCtx(true);
    ctx.config.resume = { ...ctx.config.resume, continuationMessage: "Keep going from the last verified step." };
    const session = makeWaitingSession(ws);
    const childPid = spawnLiveProcess();
    const attach = captureAttach(childPid);
    const sup = new SessionSupervisor(ctx, session);
    (sup as unknown as { wireAttach(a: InteractiveAttach): void }).wireAttach(attach);

    await (sup as unknown as { wakeCheck(r: string): Promise<void> }).wakeCheck("quota-reset");
    await new Promise(r => setTimeout(r, 350));

    expect(attach.writes).toEqual(["Keep going from the last verified step.", "\r"]);
    const after = store.getSession(session.id)!;
    expect(after.state).toBe("RUNNING");
    expect(store.countResumeOps(session.id)).toBe(1);
  });

  it("flattens newlines in a multi-line custom message before typing", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const ctx = buildCtx(true);
    ctx.config.resume = { ...ctx.config.resume, continuationMessage: "Line one.\n\nLine two.\r\nLine three." };
    const session = makeWaitingSession(ws);
    const childPid = spawnLiveProcess();
    const attach = captureAttach(childPid);
    const sup = new SessionSupervisor(ctx, session);
    (sup as unknown as { wireAttach(a: InteractiveAttach): void }).wireAttach(attach);

    await (sup as unknown as { wakeCheck(r: string): Promise<void> }).wakeCheck("quota-reset");
    await new Promise(r => setTimeout(r, 500));

    expect(attach.writes).toEqual(["Line one. Line two. Line three.", "\r"]);
  });

  it("re-reads the saved continuation message at send time", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const ctx = buildCtx(true);
    ctx.config.resume = { ...ctx.config.resume, continuationMessage: "Old message." };
    ctx.reloadResumeDeliverySettings = () => ({ continuationMessage: "Fresh from settings.", allowPtyInjection: true });
    const session = makeWaitingSession(ws);
    const childPid = spawnLiveProcess();
    const attach = captureAttach(childPid);
    const sup = new SessionSupervisor(ctx, session);
    (sup as unknown as { wireAttach(a: InteractiveAttach): void }).wireAttach(attach);

    await (sup as unknown as { wakeCheck(r: string): Promise<void> }).wakeCheck("quota-reset");
    await new Promise(r => setTimeout(r, 250));

    expect(attach.writes).toEqual(["Fresh from settings.", "\r"]);
  });

  it("uses the per-window message before the global message", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const ctx = buildCtx(true);
    ctx.config.resume = { ...ctx.config.resume, continuationMessage: "Global message." };
    const session = makeWaitingSession(ws);
    store.updateSession(session.id, { continuationMessage: "Message for this window." });
    const childPid = spawnLiveProcess();
    const attach = captureAttach(childPid);
    const sup = new SessionSupervisor(ctx, session);
    (sup as unknown as { wireAttach(a: InteractiveAttach): void }).wireAttach(attach);

    await (sup as unknown as { wakeCheck(r: string): Promise<void> }).wakeCheck("quota-reset");
    await new Promise(r => setTimeout(r, 800));

    expect(attach.writes).toEqual(["Message for this window.", "\r"]);
  });

  it("ignores a replayed no-reset quota banner after the continuation was sent", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const ctx = buildCtx(true);
    const session = makeWaitingSession(ws);
    const childPid = spawnLiveProcess();
    const attach = captureAttach(childPid);
    const sup = new SessionSupervisor(ctx, session);
    (sup as unknown as { wireAttach(a: InteractiveAttach): void }).wireAttach(attach);

    await (sup as unknown as { wakeCheck(r: string): Promise<void> }).wakeCheck("quota-reset");
    await new Promise(r => setTimeout(r, 200));
    expect(store.getSession(session.id)!.state).toBe("RUNNING");

    // The open codex TUI redraws the OLD banner, and the repaint lost the
    // reset-time line. This is history, not a new interruption.
    (sup as unknown as { applyEvent(ev: unknown): void }).applyEvent({
      kind: "QUOTA_EXHAUSTED", confidence: 0.95, source: "text",
      summary: "quota exhausted (interactive multiline; no reset time observed)",
      requiresReset: true, rulesetVersion: 1,
    });

    const after = store.getSession(session.id)!;
    expect(after.state).toBe("RUNNING");
    expect(after.nextWakeAtMs).toBeUndefined();
    expect(after.retryCount).toBe(1); // the false positive consumed no retry budget
    expect(attach.writes).toEqual(["Continue", "\r"]);
  });

  it("still continues on a no-reset limit for a provider that starts a new session (freebuff)", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const ctx = buildCtx(true, "freebuff");
    const session = makeWaitingSession(ws, "freebuff");
    // A reset was already satisfied earlier in this session.
    store.updateSession(session.id, {
      state: "RUNNING", satisfiedResetAtMs: Date.now() - 600_000,
      nextWakeAtMs: undefined, resetAtMs: undefined,
    });
    const childPid = spawnLiveProcess();
    const attach = captureAttach(childPid);
    const sup = new SessionSupervisor(ctx, store.getSession(session.id)!);
    (sup as unknown as { wireAttach(a: InteractiveAttach): void }).wireAttach(attach);

    // Freebuff prints no reset time: its "free session ended" text is the
    // normal trigger for a new message, not a repaint of an old banner.
    (sup as unknown as { applyEvent(ev: unknown): void }).applyEvent({
      kind: "QUOTA_EXHAUSTED", confidence: 0.95, source: "text",
      summary: "your free session ended; send a new message to start a new session",
      rulesetVersion: 1,
    });

    const after = store.getSession(session.id)!;
    expect(after.nextWakeAtMs).toBeDefined(); // a continuation stays scheduled
    expect(after.state).toBe("WAITING_FOR_RESET");
  });

  it.each(["codex", "claude", "gemini", "opencode", "cursor", "copilot"] as const)(
    "ignores a replayed no-reset quota banner for %s too", (provider) => {
      const ws = mkdtempSync(join(root, "ws-"));
      const ctx = buildCtx(true, provider);
      const session = makeWaitingSession(ws, provider);
      store.updateSession(session.id, {
        state: "RUNNING", satisfiedResetAtMs: Date.now() - 600_000,
        nextWakeAtMs: undefined, resetAtMs: undefined,
      });
      const sup = new SessionSupervisor(ctx, store.getSession(session.id)!);

      (sup as unknown as { applyEvent(ev: unknown): void }).applyEvent({
        kind: "QUOTA_EXHAUSTED", confidence: 0.95, source: "text",
        summary: "quota exhausted (interactive multiline; no reset time observed)",
        requiresReset: true, rulesetVersion: 1,
      });

      const after = store.getSession(session.id)!;
      expect(after.state).toBe("RUNNING");
      expect(after.nextWakeAtMs).toBeUndefined();
    },
  );

  it("keeps the old refusal when PTY injection is not enabled", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const ctx = buildCtx(false);
    const session = makeWaitingSession(ws);
    const childPid = spawnLiveProcess();
    const attach = captureAttach(childPid);
    const sup = new SessionSupervisor(ctx, session);
    (sup as unknown as { wireAttach(a: InteractiveAttach): void }).wireAttach(attach);

    await (sup as unknown as { wakeCheck(r: string): Promise<void> }).wakeCheck("quota-reset");
    await new Promise(r => setTimeout(r, 200));

    expect(attach.writes).toEqual([]);
    expect(store.getSession(session.id)!.state).toBe("WAITING_FOR_USER");
  });
});
