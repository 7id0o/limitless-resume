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
