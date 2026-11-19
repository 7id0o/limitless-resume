/**
 * Quota replay / stale-plan regressions (live run 7):
 *  G1 — a PAST-due reset can never downgrade a still-future wake plan; the
 *       existing plan is kept and nothing is scheduled (no immediate loop).
 *  G2 — a TUI reopened by --reopen-tui replays the historical quota banner;
 *       an event naming the already-satisfied reset is ignored (stay RUNNING).
 *  G3 — the guard is narrow: a genuinely NEW quota event with a future reset
 *       after the reattach still parks the session normally.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../src/persist/store.ts";
import { SessionSupervisor, type InteractiveAttach, type SupervisorContext } from "../../src/supervisor/sessionSupervisor.ts";
import { RealClock } from "../../src/core/clock.ts";
import { Scheduler } from "../../src/scheduler/scheduler.ts";
import { StructuredLogger } from "../../src/logging/logger.ts";
import { Notifier } from "../../src/notify/notify.ts";
import { getAdapter } from "../../src/providers/registry.ts";
import { ResumeCoordinator } from "../../src/resume/coordinator.ts";
import { testConfig } from "../e2e/helpers.ts";
import type { ProviderId } from "../../src/detect/rules.ts";
import type { SessionRecord } from "../../src/core/types.ts";

let root: string;
let store: Store;
const log = new StructuredLogger({ level: "error", quiet: true, timestamps: false });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "limitless-quota-replay-"));
  store = new Store(join(root, "state.db"));
});

afterEach(() => {
  store.close();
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

function quotaLine(resetAtMs: number): string {
  return JSON.stringify({
    type: "turn.failed",
    error: {
      message: `You've hit your usage limit. Usage will reset at ${new Date(resetAtMs).toUTCString()}.`,
      usage_limit_reached: true,
      resets_at: Math.floor(resetAtMs / 1000),
    },
  });
}

function fakeAttach(): InteractiveAttach {
  return { pid: undefined, write: () => {}, onRaw: () => {}, onExit: () => {}, cleanup: () => {} } as InteractiveAttach;
}

function parkedSession(opts: { resetAtMs: number; nextWakeAtMs: number }): SessionRecord {
  const ws = mkdtempSync(join(root, "ws-"));
  const s = store.createSession({
    provider: "codex", displayName: "codex", workspace: ws, state: "WAITING_FOR_RESET",
  });
  store.updateSession(s.id, {
    sessionRef: "thr_replay_01",
    resetAtMs: opts.resetAtMs,
    nextWakeAtMs: opts.nextWakeAtMs,
    wakeReason: "quota",
  });
  return store.getSession(s.id)!;
}

type PrivateSup = {
  handleLine(line: string): void;
  wakeCheck(reason: string): Promise<void>;
};

describe("G1 — a past-due reset never downgrades a future plan", () => {
  it("keeps the existing plan and schedules nothing", () => {
    const ctx = buildCtx("codex");
    const scheduled: number[] = [];
    const orig = ctx.scheduler.schedule.bind(ctx.scheduler);
    (ctx.scheduler as unknown as { schedule: typeof orig }).schedule = (id, atMs, reason, cb) => {
      scheduled.push(atMs);
      return orig(id, atMs, reason, cb);
    };
    const futureReset = Date.now() + 5 * 60_000;
    const futureWake = futureReset + 100;
    const session = parkedSession({ resetAtMs: futureReset, nextWakeAtMs: futureWake });
    const sup = new SessionSupervisor(ctx, session);

    (sup as unknown as PrivateSup).handleLine(quotaLine(Date.now() - 10 * 60_000));

    const rec = store.getSession(session.id)!;
    expect(rec.state).toBe("WAITING_FOR_RESET");
    expect(rec.resetAtMs).toBe(futureReset);
    expect(rec.nextWakeAtMs).toBe(futureWake);
    expect(scheduled).toHaveLength(0);
    expect(store.eventsFor(session.id).some(e => e.summary.includes("stale quota reset time"))).toBe(true);
  });
});

describe("G2 — replayed quota banner after an interactive resume is ignored", () => {
  it("stays RUNNING when the replayed reset equals the satisfied one", async () => {
    const ctx = buildCtx("codex");
    ctx.config.resume = { ...ctx.config.resume, reopenTui: true };
    ctx.reattachInteractive = async () => fakeAttach();
    const resetAtMs = Math.floor((Date.now() - 5_000) / 60_000) * 60_000;
    const session = parkedSession({ resetAtMs, nextWakeAtMs: Date.now() - 1_000 });
    const sup = new SessionSupervisor(ctx, store.getSession(session.id)!);

    await (sup as unknown as PrivateSup).wakeCheck("quota-reset");
    expect(store.getSession(session.id)!.state).toBe("RUNNING");

    (sup as unknown as PrivateSup).handleLine(quotaLine(resetAtMs));

    const rec = store.getSession(session.id)!;
    expect(rec.state).toBe("RUNNING");
    expect(rec.nextWakeAtMs).toBeUndefined();
    expect(rec.wakeReason).toBeUndefined();
    expect(store.eventsFor(session.id).some(e => e.summary.includes("already-satisfied reset"))).toBe(true);
  });
});

describe("G3 — a genuinely new quota event still parks after a reattach", () => {
  it("a future reset reported after the resume starts a fresh wait", async () => {
    const ctx = buildCtx("codex");
    ctx.config.resume = { ...ctx.config.resume, reopenTui: true };
    ctx.reattachInteractive = async () => fakeAttach();
    const resetAtMs = Math.floor((Date.now() - 5_000) / 60_000) * 60_000;
    const session = parkedSession({ resetAtMs, nextWakeAtMs: Date.now() - 1_000 });
    const sup = new SessionSupervisor(ctx, store.getSession(session.id)!);

    await (sup as unknown as PrivateSup).wakeCheck("quota-reset");
    expect(store.getSession(session.id)!.state).toBe("RUNNING");

    const futureReset = Date.now() + 5 * 60_000;
    (sup as unknown as PrivateSup).handleLine(quotaLine(futureReset));

    const rec = store.getSession(session.id)!;
    expect(rec.state).toBe("WAITING_FOR_RESET");
    expect(rec.resetAtMs).toBe(Math.floor(futureReset / 1000) * 1000);
    expect(rec.nextWakeAtMs!).toBeGreaterThan(Date.now());
  });
});

describe("G4 — the satisfied-reset guard survives a supervisor restart", () => {
  it("a freshly constructed supervisor still ignores the replayed banner", async () => {
    const ctx = buildCtx("codex");
    ctx.config.resume = { ...ctx.config.resume, reopenTui: true };
    ctx.reattachInteractive = async () => fakeAttach();
    const resetAtMs = Math.floor((Date.now() - 5_000) / 60_000) * 60_000;
    const session = parkedSession({ resetAtMs, nextWakeAtMs: Date.now() - 1_000 });
    const sup = new SessionSupervisor(ctx, store.getSession(session.id)!);

    await (sup as unknown as PrivateSup).wakeCheck("quota-reset");
    const persisted = store.getSession(session.id)!;
    expect(persisted.state).toBe("RUNNING");
    expect(persisted.satisfiedResetAtMs).toBe(resetAtMs);

    // Restart: the in-memory guard is gone, only the persisted record remains.
    const restarted = new SessionSupervisor(ctx, persisted);
    (restarted as unknown as PrivateSup).handleLine(quotaLine(resetAtMs));

    const rec = store.getSession(session.id)!;
    expect(rec.state).toBe("RUNNING");
    expect(rec.nextWakeAtMs).toBeUndefined();
    expect(rec.wakeReason).toBeUndefined();
    expect(store.eventsFor(session.id).some(e => e.summary.includes("already-satisfied reset"))).toBe(true);
  });

  it("ignores the same wall-clock banner rolled to the next day by the clock parser", async () => {
    const ctx = buildCtx("codex");
    ctx.config.resume = { ...ctx.config.resume, reopenTui: true };
    ctx.reattachInteractive = async () => fakeAttach();
    const resetAtMs = Math.floor((Date.now() - 5_000) / 60_000) * 60_000;
    const session = parkedSession({ resetAtMs, nextWakeAtMs: Date.now() - 1_000 });
    const sup = new SessionSupervisor(ctx, store.getSession(session.id)!);

    await (sup as unknown as PrivateSup).wakeCheck("quota-reset");
    expect(store.getSession(session.id)!.state).toBe("RUNNING");

    // Reopened TUI replays "try again at 7:56 PM" after that local time has
    // passed; the provider wall-clock text now resolves to tomorrow at 7:56 PM.
    (sup as unknown as PrivateSup).handleLine(quotaLine(resetAtMs + 24 * 60 * 60_000));

    const rec = store.getSession(session.id)!;
    expect(rec.state).toBe("RUNNING");
    expect(rec.nextWakeAtMs).toBeUndefined();
    expect(rec.wakeReason).toBeUndefined();
    expect(store.eventsFor(session.id).some(e => e.summary.includes("already-satisfied reset"))).toBe(true);
  });
});
