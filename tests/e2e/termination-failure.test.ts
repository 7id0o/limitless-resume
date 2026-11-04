/**
 * Release-blocker regression (audit defect 7): a child that SURVIVES forced
 * termination must NEVER yield a "verified cancelled" outcome — not in the DB,
 * not in the control channel. The tree-kill is mocked to a verified failure so
 * the coherence rules are exercised on the real execution path.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../../src/supervisor/treeKill.ts", () => ({
  killTreePid: async () => ({ killed: false, detail: "simulated: child survived SIGKILL escalation" }),
}));

import { Store } from "../../src/persist/store.ts";
import { SessionManager } from "../../src/supervisor/manager.ts";
import { SessionSupervisor } from "../../src/supervisor/sessionSupervisor.ts";
import { FakeClock } from "../../src/core/clock.ts";
import { StructuredLogger } from "../../src/logging/logger.ts";
import { getAdapter } from "../../src/providers/registry.ts";
import { writeMockLauncher, testConfig, waitFor } from "./helpers.ts";
import type { SessionRecord, SessionState } from "../../src/core/types.ts";
import type { ProviderId } from "../../src/detect/rules.ts";

let root: string;
let store: Store;
let clock: FakeClock;
let mgr: SessionManager;
let sup: SessionSupervisor;
let session: SessionRecord;
const log = new StructuredLogger({ level: "error", quiet: true, timestamps: false });

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "limitless-termfail-"));
  clock = new FakeClock();
  clock.setEpoch(Date.now());
  store = new Store(join(root, "state.db"));
  const bin = writeMockLauncher(root, "codex", "sleep-long");
  const cfg = testConfig(root, "codex", bin);
  mgr = new SessionManager(cfg, store, clock, log);
  session = store.createSession({ provider: "codex", displayName: getAdapter("codex").displayName, workspace: root, taskPrompt: "survivor" });
  sup = new SessionSupervisor(mgr.ctxFor("codex", false), session);
  sup.taskPrompt = "survivor";
  await sup.start();
  await waitFor(() => store.getSession(session.id)!.state === "RUNNING", 20_000);
});

afterEach(async () => {
  // The mocked kill never really terminates; stop() attempts cleanup but the
  // mock holds — the harness must not hang: leave the record as-is.
  try { (sup as unknown as { ctx: { scheduler: { cancel: (id: string) => void } } }).ctx.scheduler.cancel(session.id); } catch { /* noop */ }
  store.close();
});

function childPid(): number {
  return (sup as unknown as { activeChildPid?: number }).activeChildPid!;
}

describe("failed termination never produces false success (defect 7)", () => {
  it("cancel through the control channel reports failed and does NOT persist CANCELLED", async () => {
    expect(childPid()).toBeGreaterThan(0);
    const req = store.requestControl(session.id, "cancel");
    await (sup as unknown as { applyControlRequests: () => Promise<void> }).applyControlRequests();
    const done = store.controlRequest(req.id);
    expect(done?.status).toBe("failed");
    expect(done?.detail ?? "").toMatch(/survived|not verified/i);

    const rec = store.getSession(session.id)!;
    expect(rec.state).toBe("RUNNING"); // state NOT flipped while the child lives
    expect(rec.lastError ?? "").toMatch(/NOT completed/);
    expect(store.ownerInfo(session.id)).toBeDefined();   // ownership preserved for retry/intervention
    expect(rec.detachPid).toBeDefined();                 // process metadata retained
    // No future automatic continuation is scheduled on a failed stop:
    expect(rec.nextWakeAtMs).toBeUndefined();
  });

  it("the safe retry pathway stays alive: a second request is taken again (and honestly fails again)", async () => {
    const req1 = store.requestControl(session.id, "cancel");
    await (sup as unknown as { applyControlRequests: () => Promise<void> }).applyControlRequests();
    expect(store.controlRequest(req1.id)?.status).toBe("failed");

    const req2 = store.requestControl(session.id, "pause");
    await (sup as unknown as { applyControlRequests: () => Promise<void> }).applyControlRequests();
    expect(store.controlRequest(req2.id)?.status).toBe("failed");
    expect(store.getSession(session.id)!.state).toBe("RUNNING"); // still truthful
  });

  it("manager.cancel refuses to report success on unverified termination", async () => {
    await expect(mgr.cancel(session.id)).rejects.toMatchObject({ message: expect.stringMatching(/not verified|survived/) });
    expect(store.getSession(session.id)!.state).toBe("RUNNING");
  });

  it("a retried stop() keeps targeting the original pid and ownership (no false success)", async () => {
    const first = await sup.stop();
    expect(first.verified).toBe(false);
    const pid = childPid();
    expect(pid).toBeGreaterThan(0);
    expect(store.ownerInfo(session.id)).toBeDefined();
    expect(store.getSession(session.id)!.detachPid).toBeDefined();

    // Pre-fix the first unverified stop cleared the metadata, so this retry
    // reported "no child process" and released ownership.
    const second = await sup.stop();
    expect(second.detail).toContain(`child pid ${pid}`);
  });
});
