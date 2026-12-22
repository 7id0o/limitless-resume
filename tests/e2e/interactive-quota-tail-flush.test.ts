/**
 * E2E: interactive TUI quota notice with a NEWLINE-LESS tail line →
 * cooldown plan → automatic TUI reattach.
 *
 * Regression proof for the exit-tail flush fix (`flushInteractiveTail`):
 * the mock agent paints a terminal quota notice whose line carrying the
 * reset time has no trailing newline, so the reset time survives only in
 * the supervisor's `lineBuf`. On child exit the supervisor must:
 *
 *   1. flush the tail and classify QUOTA_EXHAUSTED with a reset time,
 *   2. park WAITING_FOR_RESET with a scheduled wake (reset + margins),
 *   3. after the virtual reset, launch a NEW interactive TUI via the real
 *      Codex adapter argv (`resume <ref> <continuation>`),
 *   4. observe the resumed process (below CONFIRM_MIN_OUTPUT_BYTES) exiting
 *      cleanly and park WAITING_FOR_USER without re-sending.
 *
 * Time is virtualized with FakeClock; only the PTY children run in real time.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../src/persist/store.ts";
import { SessionManager } from "../../src/supervisor/manager.ts";
import { SessionSupervisor } from "../../src/supervisor/sessionSupervisor.ts";
import type { InteractiveAttach } from "../../src/supervisor/sessionSupervisor.ts";
import { FakeClock } from "../../src/core/clock.ts";
import { StructuredLogger } from "../../src/logging/logger.ts";
import { getAdapter } from "../../src/providers/registry.ts";
import { isPtyAvailable } from "../../src/supervisor/process.ts";
import type { LaunchSpec } from "../../src/providers/types.ts";
import { MOCK_AGENT, writeMockLauncher, testConfig, waitFor, rmRfRetry, killFixtureProcs } from "./helpers.ts";
import { acquireConsoleLease, releaseConsoleLease } from "./console-lease.ts";

const require_ = createRequire(import.meta.url);

interface PtyExit {
  exitCode: number | null;
  signal: number | null;
}

interface PtyProcessLike {
  readonly pid: number;
  onData(cb: (data: string) => void): unknown;
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): unknown;
  write(data: string): void;
  kill(signal?: string): void;
}

interface PtyAttach extends InteractiveAttach {
  readonly exited: Promise<PtyExit>;
}

const ptyMod = require_("node-pty") as {
  spawn(file: string, args: string[], opts: Record<string, unknown>): PtyProcessLike;
};

/** Adapt a node-pty process to the supervisor's InteractiveAttach contract. */
function attachFromPty(proc: PtyProcessLike): PtyAttach {
  const rawCbs: Array<(chunk: Buffer | string) => void> = [];
  const exitCbs: Array<(info: { code: number | null; signal: string | null }) => void> = [];
  let early: string[] = [];
  let earlyChars = 0;
  let rawReady = false;
  let exitInfo: { code: number | null; signal: string | null } | undefined;
  let resolveExited!: (v: PtyExit) => void;
  const exited = new Promise<PtyExit>(r => { resolveExited = r; });

  proc.onData(data => {
    if (!rawReady) {
      // Replay once the supervisor registers onRaw (mirrors process.ts early buffering).
      if (earlyChars < 1_000_000) {
        early.push(data);
        earlyChars += data.length;
      }
      return;
    }
    for (const cb of rawCbs) cb(data);
  });

  proc.onExit(e => {
    const info = { code: e.exitCode ?? null, signal: e.signal ? String(e.signal) : null };
    exitInfo = info;
    // Dispatch supervisor listeners BEFORE resolving our own promise so state
    // transitions triggered by the exit are visible to awaiting test code.
    for (const cb of exitCbs) cb(info);
    resolveExited({ exitCode: info.code, signal: e.signal ?? null });
  });

  return {
    pid: proc.pid,
    write(data) { proc.write(data); },
    onRaw(cb) {
      rawCbs.push(cb);
      if (!rawReady) {
        rawReady = true;
        for (const chunk of early) cb(chunk);
        early = [];
        earlyChars = 0;
      }
    },
    onExit(cb) {
      exitCbs.push(cb);
      if (exitInfo) queueMicrotask(() => cb(exitInfo!));
    },
    cleanup() {
      // Killing an already-exited ConPTY spawns node-pty's console-list helper,
      // which prints a harmless-but-noisy "AttachConsole failed" trace.
      if (exitInfo) return;
      try { proc.kill(); } catch { /* already exited */ }
    },
    exited,
  };
}

const baseEnv: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) {
  if (typeof v === "string") baseEnv[k] = v;
}

/**
 * Spawn the mock agent through a real PTY. We execute `node <mock-agent>`
 * directly (never the .cmd launcher) so node-pty works on Windows, while the
 * REAL Codex adapter still produced `spec.argv` (`resume <ref> <continuation>`).
 */
function spawnMock(spec: LaunchSpec, env: Record<string, string>): PtyAttach {
  const proc = ptyMod.spawn(
    process.execPath,
    [MOCK_AGENT, ...spec.argv.slice(1)],
    { name: "xterm-256color", cols: 120, rows: 30, cwd: spec.cwd, env },
  );
  return attachFromPty(proc);
}

function mockEnv(ws: string, scenario = "tui-quota", holdMs = 150): Record<string, string> {
  return {
    ...baseEnv,
    LIMITLESS_MOCK_SCENARIO: scenario,
    LIMITLESS_MOCK_PROVIDER: "codex",
    LIMITLESS_MOCK_WORKSPACE: ws,
    LIMITLESS_MOCK_RESET_SECONDS: "180",
    LIMITLESS_MOCK_QUOTA_HOLD_MS: String(holdMs),
    LIMITLESS_MOCK_SLEEP_MS: "400",
    LIMITLESS_MOCK_RESUME_SLEEP_MS: "400",
  };
}

const log = new StructuredLogger({ level: "error", quiet: true, timestamps: false });

describe.skipIf(!isPtyAvailable())("interactive TUI quota tail-flush → cooldown → reattach (E2E)", () => {
  let root: string;
  let ws: string;
  let store: Store;
  let clock: FakeClock;
  let mgr: SessionManager | undefined;
  const attaches: PtyAttach[] = [];

  // The lease is file-level: the console lane belongs to this suite until
  // every PTY it created is gone. Acquisition may legitimately wait behind a
  // long real-TUI suite, so it is an explicit bounded wait, not a hook timeout.
  beforeAll(async () => { await acquireConsoleLease("interactive-quota-tail-flush"); }, 20 * 60_000);
  afterAll(() => { releaseConsoleLease(); });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "limitless-tail-flush-"));
    ws = join(root, "ws");
    mkdirSync(ws, { recursive: true });
    clock = new FakeClock();
    clock.setEpoch(Date.now());
    store = new Store(join(root, "state.db"));
    mgr = undefined;
    attaches.length = 0;
  });

  afterEach(async () => {
    for (const a of attaches) {
      try { a.cleanup(); } catch { /* already exited */ }
    }
    attaches.length = 0;
    try { mgr?.dispose(); } catch { /* best effort */ }
    store.close();
    try { killFixtureProcs(root); } catch { /* not fatal */ }
    await rmRfRetry(root);
  });

  const recoveryCases = [
    { label: "newline-less tail line recovered at exit", scenario: "tui-quota", holdMs: 150, live: false },
    { label: "newline-terminated notice classified while the TUI stays open", scenario: "tui-quota-live", holdMs: 2_500, live: true },
  ] as const;

  for (const { label, scenario, holdMs, live } of recoveryCases) {
    it(`${label} → cooldown → automatic reattach`, { timeout: 60_000 }, async () => {
      const adapter = getAdapter("codex");
      const bin = writeMockLauncher(ws, "codex", scenario);
      const config = testConfig(root, "codex", bin);
      // reopenTui must be set BEFORE the manager snapshots/uses config.
      config.resume = { ...config.resume, reopenTui: true };
      mgr = new SessionManager(config, store, clock, log);

      const ref = "01a1bc0e-93b8-7882-a0cf-b0b8733205fe";
      const session = store.createSession({
        provider: "codex",
        providerVersion: "mock 1.0.0",
        displayName: adapter.displayName,
        sessionRef: ref,
        workspace: ws,
        masterArgv: [bin, "resume", ref].join(" "),
      });

      const ctx = mgr.ctxFor("codex", true);
      const reattachSpecs: LaunchSpec[] = [];
      let second: PtyAttach | undefined;
      ctx.reattachInteractive = async spec => {
        reattachSpecs.push(spec);
        second = spawnMock(spec, mockEnv(ws, scenario, holdMs));
        attaches.push(second);
        return second;
      };
      const sup = new SessionSupervisor(ctx, session);

      // First interactive attach: real adapter argv (`resume <ref>`, no prompt).
      const firstSpec = adapter.launch({
        workspace: ws,
        mode: "interactive",
        binOverride: bin,
        adapterArgs: [],
        sessionRef: ref,
      });
      const first = spawnMock(firstSpec, mockEnv(ws, scenario, holdMs));
      attaches.push(first);
      const exitMarker = { exited: false };
      void first.exited.then(() => { exitMarker.exited = true; });
      await sup.startWithAttach(first);

      if (live) {
        // The real TUI stays open after painting the notice: the quota must be
        // classified and the wake scheduled WITH the child still running.
        await waitFor(() => store.getSession(session.id)!.state === "WAITING_FOR_RESET", 10_000);
        expect(exitMarker.exited).toBe(false);
        const livePlan = store.getSession(session.id)!;
        await first.exited;
        // Closing the TUI later must NOT clobber the pending wake plan.
        const afterExit = store.getSession(session.id)!;
        expect(afterExit.state).toBe("WAITING_FOR_RESET");
        expect(afterExit.resetAtMs).toBe(livePlan.resetAtMs);
        expect(afterExit.nextWakeAtMs).toBe(livePlan.nextWakeAtMs);
      } else {
        await first.exited;
      }

      // Exit-tail flush (newline-less) or the live parse must recover the reset time.
      await waitFor(() => store.getSession(session.id)!.state === "WAITING_FOR_RESET", 10_000);
      const parked = store.getSession(session.id)!;
      const nowParked = clock.nowMs();

      expect(typeof parked.resetAtMs).toBe("number");
      expect(parked.resetAtMs!).toBeGreaterThanOrEqual(nowParked + 110_000);
      expect(parked.resetAtMs!).toBeLessThanOrEqual(nowParked + 240_000);
      expect(parked.resetBasis).toBe("provider-local-clock");
      // resetAtMs + resumeSafetyMarginMs (testConfig: 100) + postResetExtraDelayMs (60_000)
      expect(parked.nextWakeAtMs).toBe(parked.resetAtMs! + 60_100);
      expect(parked.usageWindow).toBe(1);
      expect(parked.lastKind ?? null).toBeNull();
      expect(store.countResumeOps(session.id)).toBe(0);

      const firstArgs = JSON.parse(readFileSync(join(ws, ".limitless-received-args.json"), "utf8")) as {
        argv: string[]; turns: number;
      };
      expect(firstArgs.argv).toEqual(["resume", ref]);
      expect(firstArgs.turns).toBe(1);

      // Live parsing and exit flush must agree: exactly one quota window.
      const quotaEvents = store.eventsFor(session.id, 12).filter(e => e.kind === "QUOTA_EXHAUSTED");
      expect(quotaEvents).toHaveLength(1);

      // Park the reattach waiter BEFORE advancing so the wake cannot race it.
      const parkedWait = sup.waitForInteractiveAttach();
      expect(parkedWait).toBeInstanceOf(Promise);
      await clock.advance(parked.nextWakeAtMs! - clock.nowMs() + 1);
      await Promise.race([
        parkedWait,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("timed out waiting for the scheduled reattach")), 20_000)),
      ]);

      await waitFor(() => reattachSpecs.length === 1 && second !== undefined, 10_000);
      expect(reattachSpecs).toHaveLength(1);
      const resumeSpec = reattachSpecs[0]!;
      expect(resumeSpec.argv[0]).toBe(bin);
      expect(resumeSpec.usePty).toBe(true);
      const resumeAt = resumeSpec.argv.indexOf("resume");
      expect(resumeAt).toBeGreaterThanOrEqual(0);
      expect(resumeSpec.argv[resumeAt + 1]).toBe(ref);
      expect(resumeSpec.argv[resumeAt + 2]).toBe(adapter.continuationPrompt());

      // The resumed PTY prints 24 bytes (< CONFIRM_MIN_OUTPUT_BYTES) and exits 0.
      await second!.exited;
      await waitFor(() => store.getSession(session.id)!.state === "WAITING_FOR_USER", 10_000);
      const final = store.getSession(session.id)!;
      expect(final.usageWindow).toBe(1);
      expect(final.retryCount).toBe(1);
      expect(store.countResumeOps(session.id)).toBe(1);
      const op = store.lastUnconfirmedResumeOp(session.id);
      expect(op?.state).toBe("sent-unconfirmed");

      const secondArgs = JSON.parse(readFileSync(join(ws, ".limitless-received-args.json"), "utf8")) as {
        argv: string[]; resuming: boolean; turns: number;
      };
      expect(secondArgs.argv).toEqual(["resume", ref, adapter.continuationPrompt()]);
      expect(secondArgs.resuming).toBe(true);
      expect(secondArgs.turns).toBe(2);

      await sup.stop();
    });
  }

  it("refuses to launch a second agent when the TUI is still open at wake", { timeout: 30_000 }, async () => {
    const adapter = getAdapter("codex");
    const bin = writeMockLauncher(ws, "codex", "tui-quota-live");
    const config = testConfig(root, "codex", bin);
    config.resume = { ...config.resume, reopenTui: true };
    mgr = new SessionManager(config, store, clock, log);

    const ref = "01a1bc0e-93b8-7882-a0cf-b0b8733205fe";
    const session = store.createSession({
      provider: "codex",
      providerVersion: "mock 1.0.0",
      displayName: adapter.displayName,
      sessionRef: ref,
      workspace: ws,
      masterArgv: [bin, "resume", ref].join(" "),
    });

    const ctx = mgr.ctxFor("codex", true);
    const reattachSpecs: LaunchSpec[] = [];
    let second: PtyAttach | undefined;
    ctx.reattachInteractive = async spec => {
      reattachSpecs.push(spec);
      second = spawnMock(spec, mockEnv(ws, "tui-quota-live", 30_000));
      attaches.push(second);
      return second;
    };
    const sup = new SessionSupervisor(ctx, session);

    const firstSpec = adapter.launch({
      workspace: ws,
      mode: "interactive",
      binOverride: bin,
      adapterArgs: [],
      sessionRef: ref,
    });
    // Keep the "TUI" alive past the virtual wake, like a user who left it open.
    const first = spawnMock(firstSpec, mockEnv(ws, "tui-quota-live", 5_000));
    attaches.push(first);
    await sup.startWithAttach(first);

    await waitFor(() => store.getSession(session.id)!.state === "WAITING_FOR_RESET", 10_000);
    const plan = store.getSession(session.id)!;
    expect(plan.nextWakeAtMs).toBeDefined();

    await clock.advance(plan.nextWakeAtMs! - clock.nowMs() + 1);
    await waitFor(
      () => store.tailAudit(100).some(r => r.action === "resume-refused-live-child"),
      10_000,
    );

    expect(reattachSpecs).toHaveLength(0);
    expect(store.countResumeOps(session.id)).toBe(0);
    const parkedNow = store.getSession(session.id)!;
    expect(parkedNow.state).toBe("WAITING_FOR_USER");
    expect(parkedNow.stateReason ?? "").toContain("STILL alive");

    // The user finally closes the TUI: the durable plan must take over and
    // resume the SAME conversation automatically (README contract), never
    // leaving the session parked with no wake and no agent.
    await first.exited;
    await waitFor(
      () => store.tailAudit(100).some(r => r.action === "resume-armed-after-live-child-exit"),
      10_000,
    );
    const afterClose = store.getSession(session.id)!;
    expect(afterClose.state).toBe("WAITING_FOR_RESET");
    expect(afterClose.resetAtMs).toBe(plan.resetAtMs);
    expect(afterClose.nextWakeAtMs).toBe(plan.nextWakeAtMs);

    const parkedWait = sup.waitForInteractiveAttach();
    expect(parkedWait).toBeInstanceOf(Promise);
    await clock.advance(250);
    await Promise.race([
      parkedWait,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("timed out waiting for the post-exit automatic reattach")), 20_000)),
    ]);

    await waitFor(() => reattachSpecs.length === 1 && second !== undefined, 10_000);
    expect(reattachSpecs).toHaveLength(1);
    const resumeSpec = reattachSpecs[0]!;
    expect(resumeSpec.argv[0]).toBe(bin);
    expect(resumeSpec.usePty).toBe(true);
    const resumeAt = resumeSpec.argv.indexOf("resume");
    expect(resumeAt).toBeGreaterThanOrEqual(0);
    expect(resumeSpec.argv[resumeAt + 1]).toBe(ref);
    expect(resumeSpec.argv[resumeAt + 2]).toBe(adapter.continuationPrompt());

    // The resumed TUI prints below CONFIRM_MIN_OUTPUT_BYTES and exits cleanly:
    // the delivery stays unconfirmed, exactly once.
    await second!.exited;
    await waitFor(() => store.getSession(session.id)!.state === "WAITING_FOR_USER", 10_000);
    const final = store.getSession(session.id)!;
    expect(final.usageWindow).toBe(1);
    expect(final.retryCount).toBe(1);
    expect(store.countResumeOps(session.id)).toBe(1);
    expect(store.lastUnconfirmedResumeOp(session.id)?.state).toBe("sent-unconfirmed");

    const secondArgs = JSON.parse(readFileSync(join(ws, ".limitless-received-args.json"), "utf8")) as {
      argv: string[]; resuming: boolean; turns: number;
    };
    expect(secondArgs.argv).toEqual(["resume", ref, adapter.continuationPrompt()]);
    expect(secondArgs.resuming).toBe(true);
    expect(secondArgs.turns).toBe(2);

    await sup.stop();
  });

  it("stays parked when supervision is stopped while the refused TUI is still open", { timeout: 30_000 }, async () => {
    const adapter = getAdapter("codex");
    const bin = writeMockLauncher(ws, "codex", "tui-quota-live");
    const config = testConfig(root, "codex", bin);
    config.resume = { ...config.resume, reopenTui: true };
    mgr = new SessionManager(config, store, clock, log);

    const ref = "01a1bc0e-93b8-7882-a0cf-b0b8733205fe";
    const session = store.createSession({
      provider: "codex",
      providerVersion: "mock 1.0.0",
      displayName: adapter.displayName,
      sessionRef: ref,
      workspace: ws,
      masterArgv: [bin, "resume", ref].join(" "),
    });

    const ctx = mgr.ctxFor("codex", true);
    const reattachSpecs: LaunchSpec[] = [];
    ctx.reattachInteractive = async spec => {
      reattachSpecs.push(spec);
      const attach = spawnMock(spec, mockEnv(ws, "tui-quota-live", 30_000));
      attaches.push(attach);
      return attach;
    };
    const sup = new SessionSupervisor(ctx, session);

    const firstSpec = adapter.launch({
      workspace: ws,
      mode: "interactive",
      binOverride: bin,
      adapterArgs: [],
      sessionRef: ref,
    });
    const first = spawnMock(firstSpec, mockEnv(ws, "tui-quota-live", 5_000));
    attaches.push(first);
    await sup.startWithAttach(first);

    await waitFor(() => store.getSession(session.id)!.state === "WAITING_FOR_RESET", 10_000);
    const plan = store.getSession(session.id)!;
    await clock.advance(plan.nextWakeAtMs! - clock.nowMs() + 1);
    await waitFor(
      () => store.tailAudit(100).some(r => r.action === "resume-refused-live-child"),
      10_000,
    );
    expect(store.getSession(session.id)!.state).toBe("WAITING_FOR_USER");

    // Deliberate stop while the TUI is still open: the kill it performs is NOT
    // "the user closed the TUI", so the refused wake must stay disarmed.
    const stopped = await sup.stop();
    expect(stopped.verified).toBe(true);
    await first.exited;

    const after = store.getSession(session.id)!;
    expect(after.state).toBe("WAITING_FOR_USER");
    expect(after.stateReason ?? "").toContain("STILL alive");
    expect(store.tailAudit(100).some(r => r.action === "resume-armed-after-live-child-exit")).toBe(false);
    expect(reattachSpecs).toHaveLength(0);
    expect(store.countResumeOps(session.id)).toBe(0);
    expect(ctx.scheduler.pending(session.id, "quota-reset")).toBeUndefined();
  });
});
