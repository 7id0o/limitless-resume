/**
 * Release-blocker e2e regressions (audit defects 1, 2, 4-local, 6, 9, 11,
 * 12, 14, 15, 16). Everything runs the REAL mock-agent child through the whole
 * supervisor path — no assertion on RunSpec alone; the accelerated virtual
 * clock keeps it fast. No real provider quota is used.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, isPidAlive } from "../../src/persist/store.ts";
import { SessionManager } from "../../src/supervisor/manager.ts";
import { SessionSupervisor, type SupervisorContext } from "../../src/supervisor/sessionSupervisor.ts";
import { FakeClock } from "../../src/core/clock.ts";
import { StructuredLogger } from "../../src/logging/logger.ts";
import { getAdapter } from "../../src/providers/registry.ts";
import { killTreePid } from "../../src/supervisor/treeKill.ts";
import { writeMockLauncher, testConfig, waitFor, rmRfRetry, killFixtureProcs } from "./helpers.ts";
import type { SessionRecord, SessionState } from "../../src/core/types.ts";
import type { ProviderId } from "../../src/detect/rules.ts";

let root: string;
let store: Store;
let clock: FakeClock;
const log = new StructuredLogger({ level: "error", quiet: true, timestamps: false });
const sups: SessionSupervisor[] = [];
const spawnedPids: number[] = [];
const RECEIVED = ".limitless-received-args.json";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "limitless-audit-"));
  clock = new FakeClock();
  clock.setEpoch(Date.now());
  store = new Store(join(root, "state.db"));
});

afterEach(async () => {
  for (const s of sups) { try { await s.stop(); } catch { /* noop */ } }
  sups.length = 0;
  for (const pid of spawnedPids) { await killTreePid(pid, 3_000); }
  spawnedPids.length = 0;
  store.close();
  try { killFixtureProcs(root); } catch { /* best-effort */ }
  await rmRfRetry(root);
});

function makeMgr(provider: ProviderId, bin: string, over: { adapterArgs?: string[] } = {}, autoResume = true): SessionManager {
  const cfg = testConfig(root, provider, bin);
  cfg.autoResume = autoResume;
  if (over.adapterArgs) cfg.providers[provider].adapterArgs = over.adapterArgs;
  return new SessionManager(cfg, store, clock, log);
}

async function waitForState(id: string, target: SessionState | SessionState[], timeoutMs = 20_000, st: Store = store): Promise<SessionRecord> {
  const targets = Array.isArray(target) ? target : [target];
  await waitFor(() => targets.includes(st.getSession(id)!.state as SessionState), timeoutMs);
  return st.getSession(id)!;
}

interface RunSup { session: SessionRecord; sup: SessionSupervisor; mgr: SessionManager; bin: string; ws: string }
interface StartOpts {
  taskPrompt?: string;
  interactive?: boolean;
  sessionArgs?: string[];
  autoResume?: boolean;
  beforeStart?: (sup: SessionSupervisor, session: SessionRecord) => void;
}
async function startSup(provider: ProviderId, ws: string, scenario: string, opts: StartOpts = {}): Promise<RunSup> {
  const bin = writeMockLauncher(ws, provider, scenario);
  const mgr = makeMgr(provider, bin, {}, opts.autoResume ?? true);
  const session = store.createSession({
    provider, providerVersion: "mock 1.0.0", displayName: getAdapter(provider).displayName,
    workspace: ws, taskPrompt: opts.interactive ? undefined : opts.taskPrompt,
  });
  if (opts.sessionArgs && opts.sessionArgs.length > 0) store.updateSession(session.id, { adapterArgs: [...opts.sessionArgs] });
  const sup = new SessionSupervisor(mgr.ctxFor(provider, opts.interactive ?? false), session);
  sup.taskPrompt = opts.taskPrompt;
  sup.adapterArgs = opts.sessionArgs;
  sups.push(sup);
  opts.beforeStart?.(sup, session);
  await sup.start();
  return { session, sup, mgr, bin, ws };
}

function ctxOf(sup: SessionSupervisor): SupervisorContext {
  return (sup as unknown as { ctx: SupervisorContext }).ctx;
}

/** Spawn a real live placeholder process (stands in for a still-running agent). */
function spawnLiveProcess(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "console.error('alive');setInterval(()=>{},1000);"], { stdio: ["ignore", "pipe", "pipe"] });
  spawnedPids.push(child.pid!);
  return new Promise(resolve => {
    child.stderr!.once("data", () => resolve(child.pid!));
    setTimeout(() => resolve(child.pid!), 1500);
  });
}

/* ================= defect 1: manual resume with autoResume DISABLED ================= */

describe("audit defect 1 — manual resume with autoResume disabled", () => {
  it("works without autoResume: exactly ONE authorized continuation, then real supervision", async () => {
    const ws = mkdtempSync(join(root, "ws1-"));
    const { session, bin } = await startSup("codex", ws, "quota-with-reset", { taskPrompt: "manual-only task" });
    await waitForState(session.id, "WAITING_FOR_RESET");
    expect(store.getSession(session.id)!.resumeCount).toBe(0);

    // The manager the user resumes through holds autoResume: false (config parity).
    const mgr = makeMgr("codex", bin, {}, false);
    await mgr.resumeManual(session.id);
    expect((store.getSession(session.id) as { manualWake?: boolean }).manualWake).toBe(true);

    await clock.advance(10_000);
    await waitForState(session.id, "COMPLETED", 25_000);
    expect(store.countResumeOps(session.id)).toBe(1);
    expect(store.getSession(session.id)!.resumeCount).toBe(1);
    expect((store.getSession(session.id) as { manualWake?: boolean }).manualWake).toBe(false); // consumed
  });

  it("without a manual attempt, the wait does NOT continue by itself", async () => {
    const ws = mkdtempSync(join(root, "ws1b-"));
    const { session } = await startSup("codex", ws, "quota-with-reset", { taskPrompt: "never auto", autoResume: false });
    await waitForState(session.id, "WAITING_FOR_RESET");
    await clock.advance(24 * 3600 * 1000);
    await new Promise(r => setTimeout(r, 150));
    expect(store.countResumeOps(session.id)).toBe(0);
    const rec = store.getSession(session.id)!;
    expect(["CANCELLED", "COMPLETED", "FAILED"]).not.toContain(rec.state);
  });
});

/* ================= defect 2: headless per-session argument forwarding ================= */

describe("audit defect 2 — per-session arguments reach the real child argv", () => {
  for (const provider of ["codex", "claude", "gemini"] as ProviderId[]) {
    it(`${provider}: model flags pass CLI → RunSpec → manager → supervisor → spawned child`, async () => {
      const ws = mkdtempSync(join(root, `ws2-${provider}-`));
      const bin = writeMockLauncher(ws, provider, "echo-task");
      const mgr = makeMgr(provider, bin);
      const rec = await mgr.run({
        provider, workspace: ws, prompt: `args test ${provider}`, interactive: false,
        adapterArgs: ["--model", `audit-model-${provider}`],
      });
      await waitForState(rec.id, "COMPLETED", 25_000);
      const received = JSON.parse(readFileSync(join(ws, RECEIVED), "utf8")) as { argv: string[] };
      expect(received.argv).toContain(`audit-model-${provider}`);
      const flagPositions = received.argv.reduce<number[]>((acc, t, i) => { if (t === "--model") acc.push(i); return acc; }, []);
      expect(flagPositions.length).toBe(1); // no duplicate conflicting flags
      expect(rec.masterArgv ?? "").toContain(`audit-model-${provider}`);
    });
  }

  it("documented precedence: session override beats conflicting default; unrelated defaults kept", async () => {
    const ws = mkdtempSync(join(root, "ws2m-"));
    const bin = writeMockLauncher(ws, "codex", "echo-task");
    const mgr = makeMgr("codex", bin, { adapterArgs: ["--model", "default-model", "--profile", "keepme"] });
    const rec = await mgr.run({
      provider: "codex", workspace: ws, prompt: "merge precedence", interactive: false,
      adapterArgs: ["--model", "audit-override"],
    });
    await waitForState(rec.id, "COMPLETED", 25_000);
    const received = JSON.parse(readFileSync(join(ws, RECEIVED), "utf8")) as { argv: string[] };
    expect(received.argv).toContain("audit-override");
    expect(received.argv).not.toContain("default-model");
    expect(received.argv).toContain("keepme");
  });

  it("continuation deliveries keep the per-session args (resume argv carries the model)", async () => {
    const ws = mkdtempSync(join(root, "ws2r-"));
    const { session, sup } = await startSup("codex", ws, "quota-with-reset", {
      taskPrompt: "resume with args", sessionArgs: ["--model", "persist-me"],
    });
    await waitForState(session.id, "WAITING_FOR_RESET");
    const rec = store.getSession(session.id)!;
    expect(rec.adapterArgs).toEqual(["--model", "persist-me"]); // persisted for restart

    // Restart reconciliation with a fresh supervisor object re-loads persisted args.
    const sup2 = new SessionSupervisor(ctxOf(sup), store.getSession(session.id)!);
    sup2.taskPrompt = rec.taskPrompt;
    sup2.adapterArgs = rec.adapterArgs;
    sups.push(sup2);
    // Advance exactly to the persisted eligibility deadline (postResetExtraDelayMs included).
    await clock.advance(store.getSession(session.id)!.nextWakeAtMs! - clock.nowMs() + 5);
    await waitForState(session.id, "COMPLETED", 25_000);
    const lastOp = store.getSession(session.id)!.resumeOpId;
    expect(lastOp).toBeTruthy();
    const op = store.resumeOp(lastOp!)!;
    expect(op.command).toContain("persist-me");
    expect(op.command).toContain("resume");
  });
});

/* ================= defect 6: restart reconciliation of interrupted states ================= */

describe("audit defect 6 — conservative recovery of abandoned transitional states", () => {
  it("RUNNING orphan with a LIVE child is never duplicated: parked, pid untouched", async () => {
    const ws = mkdtempSync(join(root, "ws6a-"));
    const pid = await spawnLiveProcess();
    const session = store.createSession({ provider: "codex", displayName: "mock", workspace: ws, taskPrompt: "would be duplicated", state: "RUNNING" });
    store.updateSession(session.id, { detachPid: pid });
    const mgr = makeMgr("codex", writeMockLauncher(ws, "codex", "echo-task"));
    const sup = new SessionSupervisor(mgr.ctxFor("codex", false), session);
    sups.push(sup);
    await sup.start();
    await waitForState(session.id, "WAITING_FOR_USER", 10_000);
    const after = store.getSession(session.id)!;
    expect(after.stateReason ?? "").toMatch(/still running|manually/i);
    expect(isPidAlive(pid)).toBe(true);
    expect(store.countResumeOps(session.id)).toBe(0);
    expect(after.detachPid).toBe(pid); // metadata preserved for human intervention
  });

  it("RUNNING orphan without a persisted prompt parks for manual resume (no blind re-run)", async () => {
    const ws = mkdtempSync(join(root, "ws6b-"));
    const session = store.createSession({ provider: "codex", displayName: "mock", workspace: ws, state: "RUNNING" });
    const mgr = makeMgr("codex", writeMockLauncher(ws, "codex", "echo-task"));
    const sup = new SessionSupervisor(mgr.ctxFor("codex", false), session);
    sups.push(sup);
    await sup.start();
    await waitForState(session.id, "WAITING_FOR_USER", 10_000);
    expect(store.getSession(session.id)!.stateReason ?? "").toMatch(/no persisted task prompt/i);
    expect(store.countResumeOps(session.id)).toBe(0);
  });

  it("RUNNING orphan with a provider thread resumes the EXACT conversation", async () => {
    const ws = mkdtempSync(join(root, "ws6c-"));
    const session = store.createSession({
      provider: "codex", displayName: "mock", workspace: ws, taskPrompt: "carry on",
      sessionRef: "sess_recovery", state: "RUNNING",
    });
    const mgr = makeMgr("codex", writeMockLauncher(ws, "codex", "quota-with-reset"));
    const sup = new SessionSupervisor(mgr.ctxFor("codex", false), session);
    sups.push(sup);
    await sup.start();
    await waitForState(session.id, "COMPLETED", 25_000);
    expect(store.countResumeOps(session.id)).toBe(1);
    expect(store.getSession(session.id)!.resumeOpState).toBe("confirmed");
  });
});

/* ================= defect 9: ownership conflicts never corrupt ================= */

describe("audit defect 9 — ownership conflict reported without corruption", () => {
  it("losing a claim leaves the live owner's session state untouched", async () => {
    const ws = mkdtempSync(join(root, "ws9-"));
    const pid = await spawnLiveProcess();
    const session = store.createSession({ provider: "codex", displayName: "mock", workspace: ws, state: "WAITING_FOR_RESET", stateReason: "reset scheduled" });
    store.seedOwnershipForTest(session.id, pid); // live foreign supervisor
    const before = store.getSession(session.id)!;
    const mgr = makeMgr("codex", writeMockLauncher(ws, "codex", "echo-task"));
    const sup = new SessionSupervisor(mgr.ctxFor("codex", false), session);
    let threw = "";
    try { await sup.start(); } catch (e) { threw = e instanceof Error ? e.message : String(e); }
    expect(threw).toMatch(/already owned/);
    const after = store.getSession(session.id)!;
    expect(after.state).toBe(before.state);
    expect(after.stateReason).toBe(before.stateReason);
    expect(after.state).not.toBe("FAILED");
    expect(store.countResumeOps(session.id)).toBe(0);
    expect(store.ownerInfo(session.id)!.pid).toBe(pid); // owner unchanged
  });
});

/* ================= defect 4 (owner side): dashboard-issued resume requests ================= */

describe("audit defect 4 — control-channel resume handled by the OWNING supervisor", () => {
  it("resume request develops ONE delivered continuation, verified in the outcome", async () => {
    const ws = mkdtempSync(join(root, "ws4-"));
    const { session, sup } = await startSup("codex", ws, "quota-with-reset", { taskPrompt: "channel resume" });
    await waitForState(session.id, "WAITING_FOR_RESET");
    const req = store.requestControl(session.id, "resume");
    await (sup as unknown as { applyControlRequests: () => Promise<void> }).applyControlRequests();
    expect(store.controlRequest(req.id)?.status).toBe("done");
    await waitForState(session.id, "COMPLETED", 25_000);
    expect(store.countResumeOps(session.id)).toBe(1);
  });

  it("resume request for an ALREADY-RUNNING agent: success without duplicate delivery", async () => {
    const ws = mkdtempSync(join(root, "ws4b-"));
    const { session, sup } = await startSup("codex", ws, "sleep-long", { taskPrompt: "already running" });
    await waitForState(session.id, "RUNNING");
    const req = store.requestControl(session.id, "resume");
    await (sup as unknown as { applyControlRequests: () => Promise<void> }).applyControlRequests();
    expect(store.controlRequest(req.id)?.status).toBe("done");
    expect(store.countResumeOps(session.id)).toBe(0);
  });
});

/* ================= defect 12: paused sessions never auto-restart ================= */

describe("audit defect 12 — paused sessions are never auto-adopted", () => {
  it("recoverAndSupervise skips PAUSED even with long-past wakes", async () => {
    const ws = mkdtempSync(join(root, "ws12-"));
    const bin = writeMockLauncher(ws, "codex", "echo-task");
    const session = store.createSession({ provider: "codex", displayName: "mock", workspace: ws, taskPrompt: "paused work", state: "PAUSED" });
    store.updateSession(session.id, { nextWakeAtMs: clock.nowMs() - 1000, wakeReason: "long gone" });
    const recovered = await makeMgr("codex", bin).recoverAndSupervise();
    expect(recovered).not.toContain(session.id);
    expect(store.getSession(session.id)!.state).toBe("PAUSED");
    expect(store.countResumeOps(session.id)).toBe(0);
  });
});

/* ================= defect 14: multi-provider session isolation ================= */

describe("audit defect 14 — multi-provider session isolation", () => {
  it("codex and claude run isolated binaries/args/workspaces under one manager", async () => {
    const wsC = mkdtempSync(join(root, "ws14c-"));
    const wsL = mkdtempSync(join(root, "ws14l-"));
    const binC = writeMockLauncher(wsC, "codex", "echo-task");
    const binL = writeMockLauncher(wsL, "claude", "echo-task");
    // One manager — but each provider resolves its OWN binary through config.
    const cfg = testConfig(root, "codex", binC);
    cfg.providers.claude = { enabled: true, bin: binL, adapterArgs: [] };
    const mgr = new SessionManager(cfg, store, clock, log);
    const recC = await mgr.run({ provider: "codex", workspace: wsC, prompt: "isolate c", interactive: false, adapterArgs: ["--token", "TOK-CODEX"] });
    const recL = await mgr.run({ provider: "claude", workspace: wsL, prompt: "isolate l", interactive: false, adapterArgs: ["--token", "TOK-CLAUDE"] });
    await waitForState(recC.id, "COMPLETED", 25_000);
    await waitForState(recL.id, "COMPLETED", 25_000);
    const cArgs = JSON.parse(readFileSync(join(wsC, RECEIVED), "utf8")) as { argv: string[] };
    const lArgs = JSON.parse(readFileSync(join(wsL, RECEIVED), "utf8")) as { argv: string[] };
    expect(cArgs.argv).toContain("TOK-CODEX");
    expect(cArgs.argv).not.toContain("TOK-CLAUDE");
    expect(lArgs.argv).toContain("TOK-CLAUDE");
    expect(lArgs.argv).not.toContain("TOK-CODEX");
    expect(recC.provider).toBe("codex");
    expect(recL.provider).toBe("claude");
  });
});

/* ================= defect 15: completion stops scheduling ================= */

describe("audit defect 15 — successful completion stops all scheduling", () => {
  it("after COMPLETED: no new wakes, no resume ops, no resurrection", async () => {
    const ws = mkdtempSync(join(root, "ws15-"));
    const { session } = await startSup("codex", ws, "echo-task", { taskPrompt: "finish and stop" });
    await waitForState(session.id, "COMPLETED", 25_000);
    const opsBefore = store.countResumeOps(session.id);
    await clock.advance(48 * 3600 * 1000);
    await new Promise(r => setTimeout(r, 150));
    expect(store.getSession(session.id)!.state).toBe("COMPLETED");
    expect(store.countResumeOps(session.id)).toBe(opsBefore);
    expect(store.findWaitingNeedingWake(clock.nowMs()).some(s => s.id === session.id)).toBe(false);
  });
});

/* ================= defect 16: repeated quota interruptions resume the original conversation ================= */

describe("audit defect 16 — repeated quota windows resume the SAME conversation", () => {
  it("both deliveries carry the identical saved session ref; budget eventually parks honestly", async () => {
    const ws = mkdtempSync(join(root, "ws16-"));
    const { session, sup } = await startSup("codex", ws, "quota-persistent", { taskPrompt: "repeat quota" });
    const wakeCheck = (sup as unknown as { wakeCheck: (r: string) => Promise<void> }).wakeCheck.bind(sup);
    await waitForState(session.id, "WAITING_FOR_RESET");
    const ref0 = store.getSession(session.id)!.sessionRef;
    expect(ref0).toBeTruthy();

    // Advances reach the CURRENT persisted eligibility deadline (each window
    // re-waits with margin+extra; the window-2 advance re-reads the new plan).
    await clock.advance(store.getSession(session.id)!.nextWakeAtMs! - clock.nowMs() + 5);
    await wakeCheck("window 1");
    await waitFor(() => store.countResumeOps(session.id) >= 1, 20_000);
    await waitForState(session.id, ["WAITING_FOR_RESET", "WAITING_FOR_USER"], 30_000);
    expect(store.getSession(session.id)!.sessionRef ?? "").toBe(ref0 ?? "MISSING-REF-CHANGED"); // one thread only

    await clock.advance(store.getSession(session.id)!.nextWakeAtMs! - clock.nowMs() + 5);
    await wakeCheck("window 2");
    await waitFor(() => store.countResumeOps(session.id) >= 2, 20_000);
    const rec = store.getSession(session.id)!;
    expect(rec.usageWindow).toBeGreaterThanOrEqual(2);
    // last delivered op still references the same conversation
    const op = store.resumeOp(rec.resumeOpId ?? "")!;
    expect(op.command).toContain(ref0!);
  });
});

/* ================= defect 11: no duplicate continuation after uncertain restart ================= */

describe("audit defect 11 — unconfirmed delivery is reconciled, never resent blind", () => {
  it("a silent resume (lossy-continue) parks the session; restarts add NO second op", async () => {
    const ws = mkdtempSync(join(root, "ws11-"));
    const { session, sup } = await startSup("codex", ws, "lossy-continue", { taskPrompt: "lossy task" });
    // First quota of the FRESH run must be fully processed before virtual
    // time moves (the reset epoch is real wall-clock): otherwise the wake
    // would look 'past' and the conservative policy would re-plan (harness race).
    await waitForState(session.id, "WAITING_FOR_RESET");
    // Advance exactly to the persisted eligibility deadline.
    await clock.advance(store.getSession(session.id)!.nextWakeAtMs! - clock.nowMs() + 5);
    // Delivery goes out — the op is sent-unconfirmed…
    await waitFor(() => store.countResumeOps(session.id) >= 1, 25_000);
    // …and the silent resumed child confirms nothing: parked for the user.
    await waitForState(session.id, "WAITING_FOR_USER", 25_000);
    expect(store.countResumeOps(session.id)).toBe(1);
    const rec = store.getSession(session.id)!;
    expect(rec.stateReason ?? rec.lastError ?? "").toMatch(/unconfirmed|confirm/i);

    // Restart reconciliation on the SAME unclear op: never resend blindly.
    const sup3 = new SessionSupervisor(ctxOf(sup), store.getSession(session.id)!);
    sup3.taskPrompt = rec.taskPrompt;
    sups.push(sup3);
    await sup3.start();
    // Simulate a stale snapshot restore that forces another wake attempt.
    store.updateSession(session.id, { state: "WAITING_FOR_RESET", nextWakeAtMs: clock.nowMs() });
    (sup3 as unknown as { ctx: SupervisorContext }).ctx.scheduler.schedule(session.id, clock.nowMs() + 50, "quota-reset", () => {
      void (sup3 as unknown as { wakeCheck: (r: string) => Promise<void> }).wakeCheck("restart-reconcile");
    });
    await clock.advance(30_000);
    await new Promise(r => setTimeout(r, 300));
    await waitForState(session.id, "WAITING_FOR_USER", 10_000);
    expect(store.countResumeOps(session.id)).toBe(1); // exactly the ONE delivered op
    const post = store.getSession(session.id)!;
    expect(post.stateReason ?? "").toMatch(/reconcil|re-sent|review|confirm/i);
  });
});

/* ================= defect 3: manager cancel is verified teardown ================= */

describe("audit defect 3 — manager.cancel genuinely terminates the child", () => {
  it("child is dead, DB truthful, ownership released", async () => {
    const ws = mkdtempSync(join(root, "ws3m-"));
    const { session, sup } = await startSup("codex", ws, "sleep-long", { taskPrompt: "cancel me" });
    await waitForState(session.id, "RUNNING");
    const pid = (sup as unknown as { activeChildPid?: number }).activeChildPid!;
    expect(isPidAlive(pid)).toBe(true);
    const mgr = makeMgr("codex", join(ws, "mock-codex.cmd"));
    await mgr.cancel(session.id);
    const rec = store.getSession(session.id)!;
    expect(rec.state).toBe("CANCELLED");
    expect(isPidAlive(pid)).toBe(false);
    expect(store.ownerInfo(session.id)).toBeUndefined();
  });
});

/* ================= P0: stderr is never delivery/completion evidence ================= */

describe("P0 — stderr-only output cannot confirm or complete a session", () => {
  it("confirmation-shaped stderr never confirms; the silent resume parks unconfirmed", async () => {
    const ws = mkdtempSync(join(root, "ws-stderr-"));
    const { session } = await startSup("codex", ws, "stderr-only", { taskPrompt: "stderr is not evidence" });
    await waitForState(session.id, "WAITING_FOR_RESET");
    await clock.advance(store.getSession(session.id)!.nextWakeAtMs! - clock.nowMs() + 5);
    await waitFor(() => store.countResumeOps(session.id) >= 1, 25_000);
    const rec = await waitForState(session.id, "WAITING_FOR_USER", 25_000);
    expect(rec.stateReason ?? rec.lastError ?? "").toMatch(/unconfirmed/i);
    expect(store.countResumeOps(session.id)).toBe(1);

    // Parked for the user: time alone must never trigger a blind resend.
    await clock.advance(24 * 3600 * 1000);
    await new Promise(r => setTimeout(r, 300));
    expect(store.countResumeOps(session.id)).toBe(1);
    expect(store.getSession(session.id)!.state).toBe("WAITING_FOR_USER");
  });

  it("rmcp/MCP auth noise on stderr does not park a healthy resumed session", async () => {
    const ws = mkdtempSync(join(root, "ws-stderr-auth-"));
    const { session } = await startSup("codex", ws, "stderr-auth-noise", { taskPrompt: "noise must not park" });
    await waitForState(session.id, "WAITING_FOR_RESET");
    await clock.advance(store.getSession(session.id)!.nextWakeAtMs! - clock.nowMs() + 5);
    await waitForState(session.id, "COMPLETED", 25_000);
    expect(store.countResumeOps(session.id)).toBe(1);
  });
});

/* ================= P0: resumeNow goes through the state machine ================= */

describe("P0 — manual resumeNow is state-machine checked", () => {
  it("refuses while the supervisor is stopping and leaves state untouched", async () => {
    const ws = mkdtempSync(join(root, "ws-resume-now-"));
    const { session, sup } = await startSup("codex", ws, "quota-with-reset", { taskPrompt: "stopping guard", autoResume: false });
    await waitForState(session.id, "WAITING_FOR_RESET");
    (sup as unknown as { stopping: boolean }).stopping = true;
    const r = await sup.resumeNow("manual probe");
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("stopping");
    expect(store.getSession(session.id)!.state).toBe("WAITING_FOR_RESET");
    expect(store.countResumeOps(session.id)).toBe(0);
  });

  it("delivers exactly ONE continuation even with autoResume disabled", async () => {
    const ws = mkdtempSync(join(root, "ws-resume-now2-"));
    const { session, sup } = await startSup("codex", ws, "quota-with-reset", { taskPrompt: "resume now", autoResume: false });
    await waitForState(session.id, "WAITING_FOR_RESET");
    const r = await sup.resumeNow("user asked now");
    expect(r.ok).toBe(true);
    await waitForState(session.id, "COMPLETED", 25_000);
    expect(store.countResumeOps(session.id)).toBe(1);
    expect((store.getSession(session.id) as { manualWake?: boolean }).manualWake).toBe(false); // consumed
  });
});

describe("P0 — weak quota evidence followed by a clean agent exit", () => {
  it("parks for the user instead of stranding a session with no child and no wake", async () => {
    const ws = mkdtempSync(join(root, "ws-weak-quota-"));
    let notified: Array<{ event: string; detail?: string }> = [];
    const { session } = await startSup("codex", ws, "weak-quota-exit", {
      taskPrompt: "weak quota exit",
      beforeStart: (sup) => {
        notified = [];
        const ctx = ctxOf(sup);
        ctx.notifier.notify = ((event: string, detail?: string) => {
          notified.push({ event, detail });
        }) as unknown as typeof ctx.notifier.notify;
      },
    });
    const rec = await waitForState(session.id, "WAITING_FOR_USER");
    expect(rec.nextWakeAtMs).toBeUndefined();
    expect(rec.stateReason ?? "").toMatch(/no scheduled reset/i);
    expect(store.countResumeOps(session.id)).toBe(0);
    expect(notified.some(n => n.event === "recovery-failed")).toBe(true);
    // Single event sink: the weak limit line is persisted exactly once.
    const quotaRows = store.eventsFor(session.id).filter(e => e.kind === "QUOTA_EXHAUSTED");
    expect(quotaRows).toHaveLength(1);
    expect(quotaRows[0].source).toBe("text");
    expect(quotaRows[0].confidence).toBeCloseTo(0.55, 5);
  });

  it("retains the session when a quota reset plan is already pending", async () => {
    const ws = mkdtempSync(join(root, "ws-weak-quota-planned-"));
    const wakeAt = clock.nowMs() + 600_000;
    let notified: Array<{ event: string; detail?: string }> = [];
    const { session } = await startSup("codex", ws, "weak-quota-exit", {
      taskPrompt: "weak quota exit with plan",
      beforeStart: (sup, s) => {
        notified = [];
        const ctx = ctxOf(sup);
        ctx.notifier.notify = ((event: string, detail?: string) => {
          notified.push({ event, detail });
        }) as unknown as typeof ctx.notifier.notify;
        store.updateSession(s.id, { lastKind: "QUOTA_EXHAUSTED", nextWakeAtMs: wakeAt });
        ctx.scheduler.schedule(s.id, wakeAt, "quota-reset", () => {});
      },
    });
    await waitFor(
      () => store.tailAudit(200).some(a => a.action === "agent-exit" && (a.detail ?? "").includes(session.id)),
      20_000,
    );
    await new Promise(r => setTimeout(r, 100));
    const rec = store.getSession(session.id)!;
    expect(rec.state).toBe("RUNNING");
    expect(rec.nextWakeAtMs).toBe(wakeAt);
    expect(store.countResumeOps(session.id)).toBe(0);
    expect(notified.some(n => n.event === "recovery-failed")).toBe(false);
  });
});
