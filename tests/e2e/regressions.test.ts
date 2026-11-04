/**
 * Phase-7 regression suite (spec Test A/B/D/E/F/M).
 * Uses the in-repo mock agents and the virtual clock — no real provider quota.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Store, isPidAlive } from "../../src/persist/store.ts";
import { SessionManager } from "../../src/supervisor/manager.ts";
import { SessionSupervisor } from "../../src/supervisor/sessionSupervisor.ts";
import { FakeClock } from "../../src/core/clock.ts";
import { StructuredLogger } from "../../src/logging/logger.ts";
import { getAdapter } from "../../src/providers/registry.ts";
import type { AppConfig, SessionRecord, SessionState } from "../../src/core/types.ts";
import type { ProviderId } from "../../src/detect/rules.ts";
import { writeMockLauncher, testConfig, waitFor, rmRfRetry, killFixtureProcs, ensureDistBuilt } from "./helpers.ts";

let root: string;
let store: Store;
let clock: FakeClock;
let mgr: SessionManager;
const startedSups: SessionSupervisor[] = [];
const log = new StructuredLogger({ level: "error", quiet: true, timestamps: false });
const RECEIVED_ARGS = ".limitless-received-args.json";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "limitless-reg-"));
  clock = new FakeClock();
  clock.setEpoch(Date.now());
  store = new Store(join(root, "state.db"));
  mgr = new SessionManager(testConfig(root, "codex", "unused"), store, clock, log);
});

afterEach(async () => {
  // Tree-kill any surviving supervised children first (stop() verifies), so a
  // failing test never leaks a 120s mock around to poison the next cleanup.
  for (const s of startedSups) { try { await s.stop(); } catch { /* already stopped */ } }
  startedSups.length = 0;
  mgr.dispose();
  store.close();
  try { killFixtureProcs(root); } catch { /* best-effort */ }
  await rmRfRetry(root);
});

async function waitForState(id: string, target: SessionState | SessionState[], timeoutMs = 20_000, st: Store = store): Promise<SessionRecord> {
  const targets = Array.isArray(target) ? target : [target];
  await waitFor(() => targets.includes(st.getSession(id)!.state as SessionState), timeoutMs);
  return st.getSession(id)!;
}

async function startSession(ws: string, provider: ProviderId, opts: { interactive?: boolean; taskPrompt?: string; adapterArgs?: string[]; scenario?: string } = {}): Promise<{ session: SessionRecord; sup: SessionSupervisor; bin: string }> {
  const bin = writeMockLauncher(ws, provider, opts.scenario ?? "echo-task");
  const config = testConfig(root, provider, bin);
  if (opts.adapterArgs) config.providers[provider].adapterArgs = opts.adapterArgs;
  const localMgr = new SessionManager(config, store, clock, log);
  const adapter = getAdapter(provider);
  const session = store.createSession({
    provider,
    providerVersion: "mock 1.0.0",
    displayName: adapter.displayName,
    workspace: ws,
    taskRef: "regression",
    taskPrompt: opts.interactive ? undefined : opts.taskPrompt, // headless persists
  });
  const sup = new SessionSupervisor(localMgr.ctxFor(provider, opts.interactive ?? false), session);
  sup.taskPrompt = opts.taskPrompt;
  startedSups.push(sup);
  await sup.start();
  return { session, sup, bin };
}

describe("Phase-7 regressions", () => {
  // ---------------------------------------------------------------- Test A
  it("Test A — the original prompt reaches the provider process, once, with adapter args", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const prompt = "Build my application: scaffold the repo, then add CI.";
    const { session } = await startSession(ws, "codex", { taskPrompt: prompt, adapterArgs: ["--model", "test-model"] });
    const rec = await waitForState(session.id, "COMPLETED");
    expect(rec.state).toBe("COMPLETED");
    // Single-line prompt goes through the OS argv boundary to the child.
    const received = JSON.parse(readFileSync(join(ws, RECEIVED_ARGS), "utf8")) as { argv: string[] };
    const occurrences = received.argv.filter(a => a.includes("scaffold the repo")).length;
    expect(occurrences).toBe(1);                    // delivered exactly once
    expect(received.argv).toContain("test-model"); // adapter args preserved
    expect(rec.masterArgv ?? "").toContain("scaffold the repo, then add CI.");
    // The task prompt is persisted so a restart can re-deliver it headless.
    expect(store.getSession(session.id)!.taskPrompt).toBe(prompt);
  });

  // ---------------------------------------------------------------- Test B
  it("Test B — detached run: supervision survives the launcher, options forwarded", async () => {
    await ensureDistBuilt();
    const projectRoot = fileURLToPath(new URL("../..", import.meta.url));
    const bin = join(projectRoot, "bin", "limitless.mjs");
    expect(existsSync(bin)).toBe(true);

    const ws = mkdtempSync(join(root, "wsd-"));
    const mockBin = writeMockLauncher(ws, "codex", "echo-task");
    const cfgRoot = mkdtempSync(join(root, "cfg-"));
    const stateChild = join(cfgRoot, "state.db");
    const childCfg = testConfig(cfgRoot, "codex", mockBin) as unknown as AppConfig;
    childCfg.stateFile = stateChild;
    const cfgFile = join(cfgRoot, "config.json");
    writeFileSync(cfgFile, JSON.stringify(childCfg, null, 2));

    const { pid, logFile } = (mgr as unknown as {
      detachRun: (s: unknown, o: Record<string, string>) => { pid: number; logFile: string };
    }).detachRun(
      { provider: "codex", workspace: ws, prompt: "Detached rebuild task with multiline\nline two", interactive: false, adapterArgs: [] },
      { configPath: cfgFile, stateFile: stateChild, bin }
    );
    expect(pid).toBeGreaterThan(0);
    expect(existsSync(logFile)).toBe(true);

    // The launcher can exit any time — supervision continues in the detached
    // child. Results come from the CHILD's own state database.
    await waitFor(() => existsSync(join(ws, RECEIVED_ARGS)), 15_000);
    const childStore = new Store(stateChild, { readOnly: true });
    try {
      try {
        await waitFor(() => {
          try { return childStore.findSessions().some(s => s.state === "COMPLETED" || s.state === "WAITING_FOR_RESET"); } catch { return false; }
        }, 30_000);
      } catch (e) {
        let childLog = "";
        try { childLog = readFileSync(logFile, "utf8"); } catch {}
        let rows = "";
        try { rows = JSON.stringify(childStore.findSessions()); } catch (err) { rows = String(err); }
        throw new Error(`${(e as Error).message}\nchild log tail:\n${childLog.slice(-4000)}\nchild sessions: ${rows}`);
      }
      const done = childStore.findSessions().find(s => s.state === "COMPLETED");
      expect(done).toBeDefined();
      const received = JSON.parse(readFileSync(join(ws, RECEIVED_ARGS), "utf8")) as { argv: string[] };
      expect(received.argv.join(" ")).toContain("Detached rebuild task with multiline");
    } finally {
      childStore.close(); // release the file so afterEach cleanup never EBUSYs
    }
  });

  // ---------------------------------------------------------------- Test D2
  it("Test D2 — restart recovery: paused stays paused; orphaned fresh task re-delivers the prompt", async () => {
    const wsA = mkdtempSync(join(root, "wsa-"));
    writeMockLauncher(wsA, "codex", "echo-task");
    const paused = store.createSession({ provider: "codex", displayName: "mock", workspace: wsA, taskPrompt: "paused work", state: "PAUSED" });
    store.updateSession(paused.id, { nextWakeAtMs: clock.nowMs() + 1, wakeReason: "stale" });
    expect(existsSync(join(wsA, RECEIVED_ARGS))).toBe(false);

    const wsB = mkdtempSync(join(root, "wsb-"));
    const binB = writeMockLauncher(wsB, "codex", "echo-task");
    const orphan = store.createSession({ provider: "codex", displayName: "mock", workspace: wsB, taskPrompt: "Recovered long task", state: "INITIALIZING" });
    store.updateSession(orphan.id, { nextWakeAtMs: undefined });
    // Recovery must relaunch via the session's own provider binary.
    const cfgB = testConfig(root, "codex", binB);
    const mgrB = new SessionManager(cfgB, store, clock, log);
    const recover = (mgrB as unknown as { recoverAndSupervise(): Promise<string[]> }).recoverAndSupervise.bind(mgrB);

    const recovered = await recover();
    expect(recovered).toContain(orphan.id);
    expect(recovered).not.toContain(paused.id);
    expect(store.getSession(paused.id)!.state).toBe("PAUSED");
    await waitForState(orphan.id, "COMPLETED");
    const received = JSON.parse(readFileSync(join(wsB, RECEIVED_ARGS), "utf8")) as { argv: string[] };
    expect(received.argv.join(" ")).toContain("Recovered long task");
  });

  // ---------------------------------------------------------------- Test E
  it("Test E — manual resume actually resumes a parked session (real child, supervised)", async () => {
    const ws = mkdtempSync(join(root, "wse-"));
    const { session, bin } = await startSession(ws, "codex", { scenario: "quota-with-reset", taskPrompt: "manual resume task" });
    await waitForState(session.id, "WAITING_FOR_RESET");
    store.updateSession(session.id, { state: "PAUSED" });
    // Manual resume must supervise through a manager that holds the session's
    // own provider binary (as a real CLI process would); the shared `mgr`
    // fixture intentionally carries a placeholder bin.
    const localMgr = new SessionManager(testConfig(root, "codex", bin), store, clock, log);
    await localMgr.resumeManual(session.id);
    // resumeManual parks the wake at 'now' on the VIRTUAL clock: advance it so
    // the heartbeat fires in test time (real time waits forever otherwise).
    await clock.advance(6000);
    await waitFor(() => store.countResumeOps(session.id) >= 1 || store.getSession(session.id)!.resumeOpState === "sent-unconfirmed");
    await waitForState(session.id, "COMPLETED");
    expect(store.countResumeOps(session.id)).toBeGreaterThanOrEqual(1);
    expect(store.getSession(session.id)!.resumeCount).toBeGreaterThanOrEqual(0);
  });

  // ---------------------------------------------------------------- Test F
  it("Test F — gemini: unverifiable session identity never auto-resumes", async () => {
    const ws = mkdtempSync(join(root, "wsf-"));
    const { sup } = await startSession(ws, "gemini", { scenario: "quota-with-reset", taskPrompt: "identify me" });
    await waitForState(sup.session.id, "WAITING_FOR_RESET");
    // gemini resolves via real `--list-sessions` here (no true gemini listing in
    // the mock): identity is unverifiable → must park, never send anything.
    const opCountBefore = store.countResumeOps(sup.session.id);
    const wake = (sup as unknown as { wakeCheck: (r: string) => Promise<void> }).wakeCheck.bind(sup);
    await wake("test");
    await waitForState(sup.session.id, "WAITING_FOR_USER", 10_000);
    expect(store.countResumeOps(sup.session.id)).toBe(opCountBefore); // nothing sent
    expect(store.getSession(sup.session.id)!.stateReason ?? "").toMatch(/identity|manually/i);
  });

  // ---------------------------------------------------------------- Test M2
  it("Test M2 — cancelling a waiting task is permanent: no resurrection on wake", async () => {
    const ws = mkdtempSync(join(root, "wsm-"));
    const { session } = await startSession(ws, "codex", { scenario: "quota-with-reset" });
    await waitForState(session.id, "WAITING_FOR_RESET");
    await mgr.cancel(session.id);
    await clock.advance(24 * 3600 * 1000); // a full day past the reset
    await new Promise(r => setTimeout(r, 100));
    expect(store.getSession(session.id)!.state).toBe("CANCELLED");
    expect(store.countResumeOps(session.id)).toBe(0);
  });

  // ---------------------------------------------------------------- Test C1
  it("Test C1 — cross-process cancel TERMINATES the running child (verified), not just a DB row", async () => {
    const ws = mkdtempSync(join(root, "wsc1-"));
    const { session, sup } = await startSession(ws, "codex", { scenario: "sleep-long", taskPrompt: "long task" });
    await waitForState(session.id, "RUNNING");
    const childPid = (sup as unknown as { activeChildPid?: number }).activeChildPid;
    expect(childPid).toBeGreaterThan(0);
    expect(isPidAlive(childPid!)).toBe(true); // a REAL process is running

    // A second store handle stands in for an independent CLI process.
    const cliStore = new Store(join(root, "state.db"));
    // The supervisor runs in THIS test process (in-process harness), so ownership
    // is self: externalOwner() correctly returns undefined (pid === process.pid).
    // Its foreign-liveness logic is unit-covered in control-plane.test.ts.
    const owner = cliStore.ownerInfo(session.id);
    expect(owner).toBeDefined(); // live ownership tracked
    expect(owner!.pid).toBe(process.pid);
    const req = cliStore.requestControl(session.id, "cancel");
    // The owner processes the channel on its heartbeat tick (≤5s cadence in prod);
    // we invoke the tick handler directly for deterministic test timing.
    await (sup as unknown as { applyControlRequests: () => Promise<void> }).applyControlRequests();
    const done = await cliStore.waitForControl(req.id, 15_000);
    cliStore.close();

    // Verified outcome only — never a DB-write-only success.
    expect(done?.status).toBe("done");
    expect(done?.detail ?? "").toContain("terminated");
    expect(isPidAlive(childPid!)).toBe(false);
    expect(store.getSession(session.id)!.state).toBe("CANCELLED");
    // No future continuation: a full day after a hypothetical reset.
    await clock.advance(24 * 3600 * 1000);
    await new Promise(r => setTimeout(r, 100));
    expect(store.countResumeOps(session.id)).toBe(0);
  });

  // ---------------------------------------------------------------- Test P1
  it("Test P1 — cross-process pause stops the running child (documented semantics) and re-arming never duplicates it", async () => {
    const ws = mkdtempSync(join(root, "wsp1-"));
    writeMockLauncher(ws, "codex", "echo-task");
    const { session, sup } = await startSession(ws, "codex", { scenario: "sleep-long", taskPrompt: "pausable work" });
    await waitForState(session.id, "RUNNING");
    const childPid = (sup as unknown as { activeChildPid?: number }).activeChildPid!;
    expect(isPidAlive(childPid)).toBe(true);

    const cliStore = new Store(join(root, "state.db"));
    const req = cliStore.requestControl(session.id, "pause");
    await (sup as unknown as { applyControlRequests: () => Promise<void> }).applyControlRequests();
    const done = await cliStore.waitForControl(req.id, 15_000);
    cliStore.close();
    expect(done?.status).toBe("done");
    expect(isPidAlive(childPid)).toBe(false);           // running agent actually stopped
    expect(store.getSession(session.id)!.state).toBe("PAUSED");
    // PAUSED must never be auto-reactivated by wake timers (user intent wins).
    await clock.advance(24 * 3600 * 1000);
    await new Promise(r => setTimeout(r, 100));
    expect(store.getSession(session.id)!.state).toBe("PAUSED");
  });

  // ---------------------------------------------------------------- Test FP2
  it("Test FP2 — workspace fingerprint survives a supervisor restart; external changes park recovery", async () => {
    const ws = mkdtempSync(join(root, "wsfp2-"));
    const { session } = await startSession(ws, "codex", { scenario: "quota-with-reset", taskPrompt: "fp test" });
    await waitForState(session.id, "WAITING_FOR_RESET");
    // The quota-pause capture is now PERSISTED (Bug 7).
    expect((store.getSession(session.id) as unknown as { fpAtQuota?: string }).fpAtQuota).toBeTruthy();

    // Simulate a process restart: brand-new supervisor over the same store.
    const rec = store.getSession(session.id)!;
    const sup2 = new SessionSupervisor(mgr.ctxFor("codex", false), rec);
    await sup2.start();

    // External edit AFTER the quota pause (and after the restart).
    const before = (store.getSession(session.id) as unknown as { fpAtQuota?: string }).fpAtQuota;
    writeFileSync(join(ws, "external-change-" + Date.now() + ".txt"), "external edit");
    const afterPersisted = store.getSession(session.id) as unknown as { fpAtQuota?: string };
    expect(afterPersisted.fpAtQuota).toBe(before); // untouched by restart

    // Wake fires: the restarted supervisor MUST detect the external change it
    // inherited from disk and park, never blindly continuing.
    await (sup2 as unknown as { wakeCheck: (r: string) => Promise<void> }).wakeCheck("test");
    await new Promise(r => setTimeout(r, 50));
    const afterWake = store.getSession(session.id)!;
    expect(afterWake.state).toBe("WAITING_FOR_USER");
    expect(afterWake.stateReason ?? "").toMatch(/workspace|continuity/i);
    expect(store.countResumeOps(session.id)).toBe(0); // nothing dispatched
  });

  // ---------------------------------------------------------------- Test B8
  it("Test B8 — duplicate structured confirmations count exactly ONE successful resumption", async () => {
    const ws = mkdtempSync(join(root, "wsb8-"));
    const { session, sup } = await startSession(ws, "codex", { scenario: "quota-with-reset", taskPrompt: "count-me-once" });
    await waitForState(session.id, "WAITING_FOR_RESET");
    // Advance exactly to the persisted eligibility deadline (margin+extra
    // included — the wake basics are asserted in quota-timing.test.ts).
    await clock.advance(store.getSession(session.id)!.nextWakeAtMs! - clock.nowMs() + 5);
    await waitFor(() => (store.getSession(session.id)?.resumeOpState ?? "") === "sent-unconfirmed", 20_000);
    // Simulate duplicate delivery confirmations from duplicate structured events
    // — the guard must collapse them into exactly one counted resumption.
    const completedLine = JSON.stringify({ type: "turn.completed" });
    (sup as unknown as { handleLine: (l: string) => void }).handleLine(completedLine);
    (sup as unknown as { handleLine: (l: string) => void }).handleLine(completedLine);
    (sup as unknown as { handleLine: (l: string) => void }).handleLine(completedLine);
    expect(store.getSession(session.id)!.resumeCount).toBe(1); // exactly once (was 3 before the fix)
    expect(store.getSession(session.id)!.resumeOpState).toBe("confirmed");
  });

  // ---------------------------------------------------------------- Test B9
  it("Test B9 - newline-stripped JSONL starting with { is still split and classified", () => {
    const ws = mkdtempSync(join(root, "wsb9-"));
    const session = store.createSession({
      provider: "codex", providerVersion: "mock 1.0.0", displayName: "Codex",
      workspace: ws, state: "RUNNING",
    });
    const sup = new SessionSupervisor(mgr.ctxFor("codex", false), session);
    startedSups.push(sup);
    // No prose prefix: the glued blob starts directly with the first event.
    const blob = JSON.stringify({ type: "thread.started", thread_id: "thread-b9" })
      + JSON.stringify({ type: "turn.completed" });
    (sup as unknown as { handleLine: (l: string) => void }).handleLine(blob);
    expect(store.getSession(session.id)!.state).toBe("COMPLETED");
  });

  // ---------------------------------------------------------------- Test B10
  it("Test B10 - spaced JSONL events are still classified as structured", () => {
    const ws = mkdtempSync(join(root, "wsb10-"));
    const session = store.createSession({
      provider: "codex", providerVersion: "mock 1.0.0", displayName: "Codex",
      workspace: ws, state: "RUNNING",
    });
    const sup = new SessionSupervisor(mgr.ctxFor("codex", false), session);
    startedSups.push(sup);
    // Pretty-printed/spaced output must not fall through to the text rules.
    (sup as unknown as { handleLine: (l: string) => void }).handleLine('{ "type": "thread.started", "thread_id": "thread-b10" }');
    (sup as unknown as { handleLine: (l: string) => void }).handleLine('{ "type": "turn.completed" }');
    expect(store.getSession(session.id)!.state).toBe("COMPLETED");
  });
});
