/**
 * Interactive TUI reattach (--reopen-tui) regressions:
 *  R1 — a due quota wake re-opens the provider TUI with `resume <id> <prompt>`,
 *       marks the op delivered, clears the stale wake plan, and hands the new
 *       attach to the parked CLI wait.
 *  R2 — every gate (flag, capability, callback, identity) must be explicit.
 *  R3 — reattach failure abandons the committed op and falls back to headless.
 *  R4 — a user pause/stop racing the TUI spawn terminates the fresh child and
 *       never reports a successful delivery (no unsupervised second agent).
 *  R5 — waiter/pending handoff is race-safe and stops outliving teardown.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { Store, isPidAlive } from "../../src/persist/store.ts";
import { SessionSupervisor, type InteractiveAttach, type SupervisorContext } from "../../src/supervisor/sessionSupervisor.ts";
import { FakeClock, RealClock } from "../../src/core/clock.ts";
import { Scheduler } from "../../src/scheduler/scheduler.ts";
import { StructuredLogger } from "../../src/logging/logger.ts";
import { Notifier } from "../../src/notify/notify.ts";
import { getAdapter } from "../../src/providers/registry.ts";
import { ResumeCoordinator } from "../../src/resume/coordinator.ts";
import { killTreePid } from "../../src/supervisor/treeKill.ts";
import { testConfig } from "../e2e/helpers.ts";
import type { LaunchSpec } from "../../src/providers/types.ts";
import type { ProviderId } from "../../src/detect/rules.ts";
import type { SessionRecord } from "../../src/core/types.ts";

let root: string;
let store: Store;
const spawnedPids: number[] = [];
const log = new StructuredLogger({ level: "error", quiet: true, timestamps: false });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "limitless-reattach-"));
  store = new Store(join(root, "state.db"));
});

afterEach(async () => {
  store.close();
  for (const pid of spawnedPids) { await killTreePid(pid, 3_000); }
  spawnedPids.length = 0;
  try { rmSync(root, { recursive: true, force: true }); } catch { /* busy handles */ }
});

function buildCtx(provider: ProviderId): SupervisorContext {
  const clock = new RealClock();
  const cfg = testConfig(root, provider, process.execPath);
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

function makeDueSession(workspace: string): SessionRecord {
  const s = store.createSession({
    provider: "codex",
    displayName: "codex",
    workspace,
    state: "WAITING_FOR_RESET",
  });
  store.updateSession(s.id, {
    sessionRef: "thr_reattach_01",
    resetAtMs: Date.now() - 1_000,
    nextWakeAtMs: Date.now() - 1_000,
    wakeReason: "quota",
  });
  return store.getSession(s.id)!;
}

function fakeAttach(opts: { pid?: number; onCleanup?: () => void } = {}): InteractiveAttach & { cleanupCalls: number } {
  let cleanupCalls = 0;
  return {
    pid: opts.pid,
    write: () => {},
    onRaw: () => {},
    onExit: () => {},
    cleanup: () => { cleanupCalls++; opts.onCleanup?.(); },
    get cleanupCalls() { return cleanupCalls; },
  } as InteractiveAttach & { cleanupCalls: number };
}

function spawnLiveProcess(): number {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000);"], { stdio: "ignore" });
  spawnedPids.push(child.pid!);
  return child.pid!;
}

async function waitPidGone(pid: number, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await new Promise(r => setTimeout(r, 50));
  }
}

describe("R1 — due quota wake re-opens the TUI with the exact conversation", () => {
  it("delivers via adapter.launch({sessionRef, prompt}) and marks the op delivered", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const ctx = buildCtx("codex");
    ctx.config.resume = { ...ctx.config.resume, reopenTui: true };
    const captured: LaunchSpec[] = [];
    const attach = fakeAttach();
    ctx.reattachInteractive = async spec => { captured.push(spec); return attach; };
    const notifications: string[] = [];
    (ctx.notifier as unknown as { notify(t: string, m: string): void }).notify = t => { notifications.push(t); };

    const session = makeDueSession(ws);
    const sup = new SessionSupervisor(ctx, session);
    await (sup as unknown as { wakeCheck(r: string): Promise<void> }).wakeCheck("quota-reset");

    const rec = store.getSession(session.id)!;
    expect(captured).toHaveLength(1);
    const argv = captured[0].argv;
    const refIdx = argv.indexOf("resume");
    expect(refIdx).toBeGreaterThanOrEqual(0);
    expect(argv[refIdx + 1]).toBe("thr_reattach_01");
    expect(argv[argv.length - 1]).toBe(getAdapter("codex").continuationPrompt());
    expect(rec.state).toBe("RUNNING");
    expect(rec.nextWakeAtMs).toBeUndefined();
    expect(rec.wakeReason).toBeUndefined();
    expect(rec.retryCount).toBe(1);
    expect(rec.detachPid).toBeUndefined(); // fake attach has no pid
    expect(store.countResumeOps(session.id)).toBe(1);
    expect(store.resumeOp(rec.resumeOpId!)!.state).toBe("sent-unconfirmed");
    expect(notifications).toContain("resume-successful");
    expect(attach.cleanupCalls).toBe(0);
  });
});

describe("R2 — reattach is gated by flag + capability + callback + identity", () => {
  function gates(overrides: (ctx: SupervisorContext) => void): boolean {
    const ws = mkdtempSync(join(root, "gate-"));
    const ctx = buildCtx("codex");
    ctx.config.resume = { ...ctx.config.resume, reopenTui: true };
    ctx.reattachInteractive = async () => fakeAttach();
    overrides(ctx);
    const sup = new SessionSupervisor(ctx, makeDueSession(ws));
    return (sup as unknown as { canReattachInteractively(): boolean }).canReattachInteractively();
  }

  it("all gates explicit → enabled", () => {
    expect(gates(() => {})).toBe(true);
  });

  it("reopenTui disabled → headless path only", () => {
    expect(gates(ctx => { ctx.config.resume = { ...ctx.config.resume, reopenTui: false }; })).toBe(false);
  });

  it("no CLI reattach callback → disabled", () => {
    expect(gates(ctx => { ctx.reattachInteractive = undefined; })).toBe(false);
  });

  it("missing conversation id → disabled (never resume an unknown conversation)", () => {
    expect(gates(ctx => {
      const orig = ctx.store.getSession.bind(ctx.store);
      ctx.store.getSession = (id: string) => {
        const rec = orig(id);
        return rec ? { ...rec, sessionRef: undefined } : rec;
      };
    })).toBe(false);
  });

  it("Gemini capability excludes interactive reattach even with a callback", () => {
    const ws = mkdtempSync(join(root, "gem-"));
    const ctx = buildCtx("gemini");
    ctx.config.resume = { ...ctx.config.resume, reopenTui: true };
    ctx.reattachInteractive = async () => fakeAttach();
    const s = store.createSession({ provider: "gemini", displayName: "gemini", workspace: ws, state: "WAITING_FOR_RESET" });
    store.updateSession(s.id, { sessionRef: "uuid-1", nextWakeAtMs: Date.now() - 1_000 });
    const sup = new SessionSupervisor(ctx, store.getSession(s.id)!);
    expect((sup as unknown as { canReattachInteractively(): boolean }).canReattachInteractively()).toBe(false);
  });
});

describe("R3 — reattach failure falls back without leaving a committed op", () => {
  it("throws → op abandoned + headless continuation attempted", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const ctx = buildCtx("codex");
    ctx.config.resume = { ...ctx.config.resume, reopenTui: true };
    ctx.reattachInteractive = async () => { throw new Error("pty unavailable"); };

    const session = makeDueSession(ws);
    const sup = new SessionSupervisor(ctx, session);
    const headless: unknown[] = [];
    (sup as unknown as { launchResume(spec: unknown): Promise<void> }).launchResume =
      async spec => { headless.push(spec); };

    await (sup as unknown as { wakeCheck(r: string): Promise<void> }).wakeCheck("quota-reset");

    const rec = store.getSession(session.id)!;
    expect(headless).toHaveLength(1);
    expect(store.countResumeOps(session.id)).toBe(1);
    expect(store.resumeOp(rec.resumeOpId!)!.state).toBe("abandoned");
    expect(rec.state).toBe("RESUMING"); // headless delivery path was entered
  });
});

describe("R4 — user intent racing the TUI spawn kills the fresh child", () => {
  async function raceToState(mutate: (sup: SessionSupervisor, session: SessionRecord) => void): Promise<void> {
    const ws = mkdtempSync(join(root, "ws-"));
    const ctx = buildCtx("codex");
    ctx.config.resume = { ...ctx.config.resume, reopenTui: true };
    const childPid = spawnLiveProcess();
    const attach = fakeAttach({ pid: childPid });
    const session = makeDueSession(ws);
    const sup = new SessionSupervisor(ctx, session);
    ctx.reattachInteractive = async () => { mutate(sup, session); return attach; };

    const headless: unknown[] = [];
    (sup as unknown as { launchResume(spec: unknown): Promise<void> }).launchResume =
      async spec => { headless.push(spec); };

    await (sup as unknown as { wakeCheck(r: string): Promise<void> }).wakeCheck("quota-reset");
    await waitPidGone(childPid);

    expect(isPidAlive(childPid)).toBe(false);
    expect(attach.cleanupCalls).toBe(1);
    expect(store.resumeOp(store.getSession(session.id)!.resumeOpId!)!.state).toBe("abandoned");
    expect(headless).toHaveLength(1); // fallback path, which re-checks user intent
  }

  it("pause during spawn → RUNNING rejected, child terminated, op abandoned", async () => {
    await raceToState((_sup, session) => { store.updateSession(session.id, { state: "PAUSED" }); });
  });

  it("stop during spawn → child terminated, op abandoned", async () => {
    await raceToState(sup => { (sup as unknown as { stopping: boolean }).stopping = true; });
  });
});

describe("R5 — waiter/pending handoff is race-safe", () => {
  it("parks, then resolves with the reattached TUI", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const ctx = buildCtx("codex");
    ctx.config.resume = { ...ctx.config.resume, reopenTui: true };
    ctx.reattachInteractive = async () => fakeAttach();
    const sup = new SessionSupervisor(ctx, makeDueSession(ws));

    const waiting = sup.waitForInteractiveAttach();
    const attach = fakeAttach();
    (sup as unknown as { resolveReattachWaiter(a?: InteractiveAttach): void }).resolveReattachWaiter(attach);
    await expect(waiting).resolves.toBe(attach);
  });

  it("delivery BEFORE the wait is parked is handed over, not lost", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const ctx = buildCtx("codex");
    ctx.config.resume = { ...ctx.config.resume, reopenTui: true };
    ctx.reattachInteractive = async () => fakeAttach();
    const sup = new SessionSupervisor(ctx, makeDueSession(ws));

    const attach = fakeAttach();
    (sup as unknown as { resolveReattachWaiter(a?: InteractiveAttach): void }).resolveReattachWaiter(attach);
    await expect(sup.waitForInteractiveAttach()).resolves.toBe(attach);
  });

  it("pause resolves a parked wait with undefined", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const ctx = buildCtx("codex");
    ctx.config.resume = { ...ctx.config.resume, reopenTui: true };
    ctx.reattachInteractive = async () => fakeAttach();
    const sup = new SessionSupervisor(ctx, makeDueSession(ws));

    const waiting = sup.waitForInteractiveAttach();
    (sup as unknown as { apply(i: unknown): boolean }).apply({ state: "PAUSED", reason: "user pause" });
    await expect(waiting).resolves.toBeUndefined();
  });

  it("stop resolves a parked wait and clears pending handoff", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const ctx = buildCtx("codex");
    ctx.config.resume = { ...ctx.config.resume, reopenTui: true };
    ctx.reattachInteractive = async () => fakeAttach();
    const sup = new SessionSupervisor(ctx, makeDueSession(ws));

    const waiting = sup.waitForInteractiveAttach();
    await sup.stop();
    await expect(waiting).resolves.toBeUndefined();
    await expect(sup.waitForInteractiveAttach()).resolves.toBeUndefined();
  });
});
