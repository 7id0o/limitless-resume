/**
 * Phase-7 regression suite (spec Test A/B/D/E/F/M).
 * Uses the in-repo mock agents and the virtual clock — no real provider quota.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../../src/persist/store.ts";
import { SessionManager } from "../../src/supervisor/manager.ts";
import { SessionSupervisor } from "../../src/supervisor/sessionSupervisor.ts";
import { FakeClock } from "../../src/core/clock.ts";
import { StructuredLogger } from "../../src/logging/logger.ts";
import { getAdapter } from "../../src/providers/registry.ts";
import type { AppConfig, SessionRecord, SessionState } from "../../src/core/types.ts";
import type { ProviderId } from "../../src/detect/rules.ts";
import { writeMockLauncher, testConfig, waitFor, rmRfRetry } from "./helpers.ts";

let root: string;
let store: Store;
let clock: FakeClock;
let mgr: SessionManager;
const log = new StructuredLogger({ level: "error", quiet: true, timestamps: false });
const RECEIVED_ARGS = ".limitless-received-args.json";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "limitless-reg-"));
  clock = new FakeClock();
  clock.setEpoch(Date.now());
  store = new Store(join(root, "state.db"));
  mgr = new SessionManager(testConfig(root, "codex", "unused"), store, clock, log);
});

afterEach(() => {
  mgr.dispose();
  store.close();
  rmRfRetry(root);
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
    const projectRoot = fileURLToPath(new URL("../..", import.meta.url));
    const bin = join(projectRoot, "bin", "limitless.mjs");
    const { spawnSync } = await import("node:child_process");
    const build = spawnSync("npx", ["tsc", "-p", "tsconfig.json"], { cwd: projectRoot, encoding: "utf8", shell: process.platform === "win32" });
    if (build.status !== 0) throw new Error("build failed: " + (build.stderr ?? ""));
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
    const childStore = new Store(stateChild, { readOnly: true });
    try {
      await waitFor(() => {
        try { return childStore.findSessions().some(s => s.state === "COMPLETED" || s.state === "WAITING_FOR_RESET"); } catch { return false; }
      }, 30_000);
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
    const { session } = await startSession(ws, "codex", { scenario: "quota-with-reset", taskPrompt: "manual resume task" });
    await waitForState(session.id, "WAITING_FOR_RESET");
    store.updateSession(session.id, { state: "PAUSED" });
    await mgr.resumeManual(session.id);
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
});
