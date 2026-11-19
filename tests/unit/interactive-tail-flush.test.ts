/**
 * Interactive TUI exit tail:
 *  - full-screen TUIs (Codex 0.16x) redraw with cursor addressing, so the final
 *    quota notice can sit in `lineBuf` without a newline and must be classified
 *    when the user closes the TUI so supervision can schedule the wake;
 *  - a reattached child must never inherit the previous child's tail.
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
import { testConfig, waitFor } from "../e2e/helpers.ts";

let root: string;
let store: Store;
const log = new StructuredLogger({ level: "error", quiet: true, timestamps: false });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "limitless-tail-"));
  store = new Store(join(root, "state.db"));
});

afterEach(() => {
  store.close();
  try { rmSync(root, { recursive: true, force: true }); } catch { /* busy handles */ }
});

function buildCtx(): SupervisorContext {
  const clock = new RealClock();
  const cfg = testConfig(root, "codex", join(root, "mock.bin"));
  return {
    store,
    clock,
    scheduler: new Scheduler(clock, log),
    log,
    notifier: new Notifier(cfg),
    config: cfg,
    adapter: getAdapter("codex"),
    coordinator: new ResumeCoordinator(store, log, clock),
    interactive: false,
  };
}

interface FakeAttach extends InteractiveAttach {
  emitRaw(chunk: string | Buffer): void;
  emitExit(code?: number | null): void;
}

function fakeAttach(pid?: number): FakeAttach {
  const raw: Array<(chunk: Buffer | string) => void> = [];
  const exits: Array<(info: { code: number | null; signal: string | null }) => void> = [];
  return {
    pid,
    write: () => {},
    onRaw: cb => { raw.push(cb); },
    onExit: cb => { exits.push(cb); },
    cleanup: () => {},
    emitRaw: chunk => { for (const cb of raw) cb(chunk); },
    emitExit: (code = 0) => { for (const cb of exits) cb({ code, signal: null }); },
  };
}

describe("interactive exit tail", () => {
  it("classifies a quota notice left in lineBuf without a newline when the TUI exits", async () => {
    const ctx = buildCtx();
    const session = store.createSession({ provider: "codex", displayName: "codex", workspace: root, state: "INITIALIZING" });
    const sup = new SessionSupervisor({ ...ctx, interactive: true }, store.getSession(session.id)!);
    const attach = fakeAttach();
    await sup.startWithAttach(attach);

    attach.emitRaw(
      "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), "
      + "visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 10:28 PM.",
    );
    expect(store.getSession(session.id)!.state).toBe("RUNNING");
    expect(store.getSession(session.id)!.resetAtMs).toBeUndefined();

    attach.emitExit(0);
    await waitFor(() => store.getSession(session.id)!.state === "WAITING_FOR_RESET", 5_000);

    const rec = store.getSession(session.id)!;
    expect(rec.resetAtMs).toBeDefined();
    expect(rec.resetBasis).toBe("provider-local-clock");
    expect(rec.nextWakeAtMs).toBeDefined();
    expect(store.countResumeOps(session.id)).toBe(0);
  });

  it("completes a pending interruption from a live newline-less tail (no exit needed)", async () => {
    const ctx = buildCtx();
    const session = store.createSession({ provider: "codex", displayName: "codex", workspace: root, state: "INITIALIZING" });
    const sup = new SessionSupervisor({ ...ctx, interactive: true }, store.getSession(session.id)!);
    const attach = fakeAttach();
    await sup.startWithAttach(attach);

    // Fragment 1: interruption phrase, no trailing newline anywhere.
    attach.emitRaw(
      "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), "
      + "visit https://chatgpt.com/codex/settings/usage to purchase more credits",
    );
    // Give the live-tail poll a chance to open the pending interruption.
    await new Promise(r => setTimeout(r, 700));
    expect(store.getSession(session.id)!.state).toBe("RUNNING");

    // Fragment 2: the reset time arrives with no newline and the TUI sits on a
    // static dialog — only the live-tail poll can complete the association.
    attach.emitRaw(" or try again at 10:28 PM.");
    await waitFor(() => store.getSession(session.id)!.state === "WAITING_FOR_RESET", 5_000);

    const rec = store.getSession(session.id)!;
    expect(rec.resetAtMs).toBeDefined();
    expect(rec.resetBasis).toBe("provider-local-clock");
    attach.emitExit(0);
  });

  it("a concrete quota with NO reset line schedules a conservative ESTIMATED check", async () => {
    const ctx = buildCtx();
    const session = store.createSession({
      provider: "codex", displayName: "codex", workspace: root, state: "INITIALIZING",
      sessionRef: "01a1f3ea-45ab-7c51-b095-36b91b383eab",
    });
    const sup = new SessionSupervisor({ ...ctx, interactive: true }, store.getSession(session.id)!);
    const attach = fakeAttach();
    await sup.startWithAttach(attach);

    attach.emitRaw("You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro),\r\n");
    attach.emitRaw("visit https://chatgpt.com/codex/settings/usage to purchase more credits.\r\n");
    await waitFor(() => store.getSession(session.id)!.state === "WAITING_FOR_RESET", 6_000);

    const rec = store.getSession(session.id)!;
    expect(rec.resetAtMs).toBeUndefined();
    expect(rec.resetBasis).toBe("conservative-policy");
    expect(rec.nextWakeAtMs).toBeDefined();
    expect(rec.sessionRef).toBe("01a1f3ea-45ab-7c51-b095-36b91b383eab");
    expect(store.countResumeOps(session.id)).toBe(0);
    ctx.scheduler.dispose();
    attach.emitExit(0);
  });

  it("an alive original TUI refuses a second agent and persists the wait-for-exit plan", async () => {
    const ctx = buildCtx();
    const session = store.createSession({
      provider: "codex", displayName: "codex", workspace: root, state: "INITIALIZING",
      sessionRef: "01a1df8a-a454-7b22-b2bd-353a4301e46e",
    });
    const sup = new SessionSupervisor({ ...ctx, interactive: true }, store.getSession(session.id)!);
    // A REAL live pid: the guard must refuse to spawn a second agent.
    const attach = fakeAttach(process.pid);
    await sup.startWithAttach(attach);

    attach.emitRaw("You've hit your usage limit. Upgrade to Pro,\r\n");
    attach.emitRaw("purchase more credits.\r\n");
    await waitFor(() => store.getSession(session.id)!.state === "WAITING_FOR_RESET", 6_000);
    const planned = store.getSession(session.id)!;
    expect(planned.resetBasis).toBe("conservative-policy");

    await waitFor(() => store.getSession(session.id)!.state === "WAITING_FOR_USER", 8_000);
    const parked = store.getSession(session.id)!;
    expect(parked.stateReason).toMatch(/STILL alive/i);
    expect(parked.resumeAfterChildExit).toBe(true);
    expect(store.countResumeOps(session.id)).toBe(0);   // no duplicate agent
    ctx.scheduler.dispose();
  });

  it("restart restores a persisted wait-for-original-process plan and re-arms exactly once", async () => {
    const ctx = buildCtx();
    const now = Date.now();
    const session = store.createSession({
      provider: "codex", displayName: "codex", workspace: root, state: "WAITING_FOR_USER",
      sessionRef: "01a1df8a-a454-7b22-b2bd-353a4301e46e",
    });
    store.updateSession(session.id, {
      stateReason: "original agent process is STILL alive; waiting for exit",
      resumeAfterChildExit: true,
      resetAtMs: now + 60_000,
      resetBasis: "provider-local-clock",
      nextWakeAtMs: now + 120_000,
    });
    // The original TUI is gone by the time the new daemon starts.
    const sup = new SessionSupervisor({ ...ctx, interactive: true }, store.getSession(session.id)!);
    await sup.start();
    const rec = store.getSession(session.id)!;
    expect(rec.state).toBe("WAITING_FOR_RESET");
    expect(rec.resumeAfterChildExit).toBe(false);
    expect(ctx.scheduler.pending(session.id, "quota-reset")).toBeDefined();
    ctx.scheduler.dispose();
  });

  it("keeps streaming text buffered until the tail settles (reset later in the same line)", async () => {
    const ctx = buildCtx();
    const session = store.createSession({ provider: "codex", displayName: "codex", workspace: root, state: "INITIALIZING" });
    const sup = new SessionSupervisor({ ...ctx, interactive: true }, store.getSession(session.id)!);
    const attach = fakeAttach();
    await sup.startWithAttach(attach);

    // A strong phrase arrives, but the line keeps streaming: flushing early
    // would consume the association horizon before the reset time appears.
    attach.emitRaw("You've hit your usage limit. Upgrade to Pro, ");
    for (let i = 0; i < 20; i++) {
      await new Promise(r => setTimeout(r, 75));
      attach.emitRaw(`still quoting the provider's quota notice ${i} `);
    }
    expect(store.getSession(session.id)!.state).toBe("RUNNING");
    expect(store.getSession(session.id)!.resetAtMs).toBeUndefined();

    // Same logical line finally settles with the reset time; only then is the
    // tail stable enough for the poll to classify it.
    attach.emitRaw("or try again at 10:28 PM.");
    await waitFor(() => store.getSession(session.id)!.state === "WAITING_FOR_RESET", 5_000);
    expect(store.getSession(session.id)!.resetBasis).toBe("provider-local-clock");
    attach.emitExit(0);
  });

  it("never joins a previous child's tail with a reattached child's output", async () => {
    const ctx = buildCtx();
    const session = store.createSession({ provider: "codex", displayName: "codex", workspace: root, state: "INITIALIZING" });
    const sup = new SessionSupervisor({ ...ctx, interactive: true }, store.getSession(session.id)!);
    const first = fakeAttach();
    await sup.startWithAttach(first);
    first.emitRaw("You've hit your usage"); // prefix without a newline

    const second = fakeAttach();
    (sup as unknown as { wireAttach(a: InteractiveAttach): void }).wireAttach(second);
    second.emitRaw(" limit. Upgrade to Pro, or try again at 10:28 PM.");

    expect(store.getSession(session.id)!.state).toBe("RUNNING");
    expect(store.getSession(session.id)!.resetAtMs).toBeUndefined();
  });
});
