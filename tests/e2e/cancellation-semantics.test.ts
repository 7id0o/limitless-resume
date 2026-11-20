/**
 * Cancellation truthfulness:
 *  - a normal interactive exit (including terminal close / Ctrl+C) preserves a
 *    resumable session; it is never written as CANCELLED;
 *  - only an explicit cancel/stop request may produce CANCELLED, and its audit
 *    trail records the actor, source and verified process outcome;
 *  - a quota-blocked exit preserves the scheduled recovery plan.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { isPidAlive } from "../../src/persist/store.ts";
import { Store } from "../../src/persist/store.ts";
import { SessionSupervisor, type InteractiveAttach, type SupervisorContext } from "../../src/supervisor/sessionSupervisor.ts";
import { SessionManager } from "../../src/supervisor/manager.ts";
import { RealClock } from "../../src/core/clock.ts";
import { Scheduler } from "../../src/scheduler/scheduler.ts";
import { StructuredLogger } from "../../src/logging/logger.ts";
import { Notifier } from "../../src/notify/notify.ts";
import { getAdapter } from "../../src/providers/registry.ts";
import { ResumeCoordinator } from "../../src/resume/coordinator.ts";
import { testConfig, waitFor } from "./helpers.ts";

let root: string;
let store: Store;
const log = new StructuredLogger({ level: "error", quiet: true, timestamps: false });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "limitless-cancel-"));
  store = new Store(join(root, "state.db"));
});
afterEach(() => {
  store.close();
  try { rmSync(root, { recursive: true, force: true }); } catch { /* sqlite handles */ }
});

interface FakeAttach extends InteractiveAttach {
  emitRaw(chunk: string): void;
  emitExit(code: number | null, signal?: string | null): void;
}

function fakeAttach(pid?: number): FakeAttach {
  const raw: Array<(chunk: string | Buffer) => void> = [];
  const exits: Array<(info: { code: number | null; signal: string | null }) => void> = [];
  return {
    pid,
    write: () => {},
    onRaw: cb => { raw.push(cb); },
    onExit: cb => { exits.push(cb); },
    cleanup: () => {},
    emitRaw: chunk => { for (const cb of raw) cb(chunk); },
    emitExit: (code, signal = null) => { for (const cb of exits) cb({ code, signal }); },
  };
}

function ctx(): SupervisorContext {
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
    interactive: true,
  };
}

async function started(): Promise<{ sup: SessionSupervisor; id: string; attach: FakeAttach }> {
  const c = ctx();
  const session = store.createSession({ provider: "codex", displayName: "codex", workspace: root, state: "INITIALIZING" });
  const sup = new SessionSupervisor(c, store.getSession(session.id)!);
  const attach = fakeAttach();
  await sup.startWithAttach(attach);
  return { sup, id: session.id, attach };
}

describe("interactive exit semantics", () => {
  it("normal TUI exit parks as resumable instead of inventing CANCELLED", async () => {
    const { sup, id, attach } = await started();
    attach.emitExit(0);
    await waitFor(() => store.getSession(id)!.state === "WAITING_FOR_USER", 3_000);
    const rec = store.getSession(id)!;
    expect(rec.state).toBe("WAITING_FOR_USER");
    expect(rec.stateReason).toMatch(/not cancelled/i);
    expect(rec.stateReason).toMatch(/resume/i);
    await sup.stop();
  });

  it("Ctrl+C / terminal signal preserves the exact conversation, not cancellation", async () => {
    const { sup, id, attach } = await started();
    attach.emitExit(130, "SIGINT");
    await waitFor(() => store.getSession(id)!.state === "WAITING_FOR_USER", 3_000);
    const rec = store.getSession(id)!;
    expect(rec.state).toBe("WAITING_FOR_USER");
    expect(rec.stateReason).toContain("SIGINT");
    expect(rec.stateReason).toMatch(/not cancelled/i);
    expect(rec.state).not.toBe("CANCELLED");
    await sup.stop();
  });

  it("a quota-blocked exit keeps the scheduled recovery plan and never becomes CANCELLED", async () => {
    const { sup, id, attach } = await started();
    attach.emitRaw("You've hit your usage limit. Try again at 10:28 PM.\n");
    await waitFor(() => store.getSession(id)!.state === "WAITING_FOR_RESET", 3_000);
    const planned = store.getSession(id)!;
    expect(planned.nextWakeAtMs).toBeDefined();
    expect(planned.resetAtMs).toBeDefined();
    expect(planned.resetBasis).toBe("provider-local-clock");
    attach.emitExit(0);
    await new Promise(r => setTimeout(r, 250));
    const rec = store.getSession(id)!;
    expect(rec.state).toBe("WAITING_FOR_RESET");
    expect(rec.nextWakeAtMs).toBe(planned.nextWakeAtMs);
    expect(store.countResumeOps(id)).toBe(0);
    await sup.stop();
  });

  it("explicit idle handoff replaces one quota-blocked TUI with the same conversation and no duplicate process", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore", windowsHide: true });
    const oldPid = child.pid!;
    const c = ctx();
    c.config.resume = { ...c.config.resume, reopenTui: true, handoffOpenTui: true, handoffIdleMs: 0 };
    let reattachCalls = 0;
    c.reattachInteractive = async () => {
      reattachCalls++;
      return fakeAttach();
    };
    const session = store.createSession({ provider: "codex", displayName: "codex", workspace: root, state: "INITIALIZING" });
    store.updateSession(session.id, { sessionRef: "01a1-handoff-test" });
    const sup = new SessionSupervisor(c, store.getSession(session.id)!);
    const attach = fakeAttach(oldPid);
    await sup.startWithAttach(attach);
    attach.emitRaw("You've hit your usage limit. Try again at 10:28 PM.\n");
    await waitFor(() => store.getSession(session.id)!.state === "WAITING_FOR_RESET", 3_000);
    // Make the verified quiet window deterministic for this regression.
    (sup as unknown as { lastAgentOutputAtMs: number }).lastAgentOutputAtMs = Date.now() - 10_000;
    store.updateSession(session.id, { nextWakeAtMs: Date.now() - 1 });
    await (sup as unknown as { wakeCheck: (reason: string) => Promise<void> }).wakeCheck("test handoff");
    await waitFor(() => !isPidAlive(oldPid), 3_000);
    expect(reattachCalls).toBe(1);
    expect(store.getSession(session.id)!.state).toBe("RUNNING");
    expect(store.tailAudit(30).some(a => a.action === "open-tui-handoff-terminated")).toBe(true);
    await sup.stop();
    try { child.kill("SIGKILL"); } catch { /* already dead */ }
  });

  it("only an explicit manager cancel writes CANCELLED and records source/outcome", async () => {
    const cfg = testConfig(root, "codex", join(root, "mock.bin"));
    const mgr = new SessionManager(cfg, store, new RealClock(), log);
    const session = store.createSession({ provider: "codex", displayName: "codex", workspace: root, state: "WAITING_FOR_USER" });
    await mgr.cancel(session.id, { source: "test explicit cancel" });
    const rec = store.getSession(session.id)!;
    expect(rec.state).toBe("CANCELLED");
    expect(rec.stateReason).toBe("cancelled by explicit user request (test explicit cancel)");
    const audit = store.tailAudit(20).map(a => `${a.action}:${a.detail}`);
    expect(audit.some(a => a.startsWith("cancel-requested:") && a.includes("source=test explicit cancel"))).toBe(true);
    expect(audit.some(a => a.startsWith("cancel:") && a.includes("outcome=CANCELLED"))).toBe(true);
    mgr.dispose();
  });
});
