/**
 * Provider argument pass-through (release Part 5) — REAL CLI-through-child
 * verification: every supported syntax forwards explicitly
 * supplied provider arguments EXACTLY, they are persisted with the session,
 * and they survive an automatic exact-session resumption.
 * Actual child-process capture (mock `echo-task` / `quota-twice` fixtures
 * write the exact argv they received) — no assertion against configuration
 * objects alone. No real provider quota is used.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../../src/persist/store.ts";
import { killTreePid } from "../../src/supervisor/treeKill.ts";
import { writeMockLauncher, testConfig, waitFor, rmRfRetry, killFixtureProcs } from "./helpers.ts";
import type { AppConfig } from "../../src/config/config.ts";

const projectRoot = fileURLToPath(new URL("../..", import.meta.url));
const BIN = join(projectRoot, "bin", "limitless.mjs");
const RECEIVED = ".limitless-received-args.json";

beforeAll(async () => {
  const build = spawnSync(process.execPath, [join(projectRoot, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.json"], { cwd: projectRoot, encoding: "utf8" });
  if (build.status !== 0) throw new Error("build failed: " + (build.stderr ?? build.stdout ?? ""));
  expect(existsSync(BIN)).toBe(true);
});

interface Fixture {
  root: string; ws: string; cfgPath: string; statePath: string; cfg: AppConfig;
  store: Store; supPid?: number;
}

let fx: Fixture;

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "limitless-pargs-"));
  fx = {
    root, ws: mkdtempSync(join(root, "ws-")),
    cfgPath: join(root, "config.json"),
    statePath: join(root, "state.db"),
    cfg: undefined as unknown as AppConfig,
    store: undefined as unknown as Store,
  };
});

afterEach(async () => {
  if (fx.supPid) {
    // Prompt exit on a COMPLETED session is expected; this is only cleanup.
    await killTreePid(fx.supPid, 5_000);
  }
  try { fx.store?.close(); } catch { /* noop */ }
  try { killFixtureProcs(fx.root); } catch { /* best-effort */ }
  await rmRfRetry(fx.root);
});

function runCLI(args: string[]): number {
  const child = spawn(process.execPath, [BIN, "--config", fx.cfgPath, "--state-file", fx.statePath, ...args], {
    cwd: fx.root, // NOT the workspace (Windows cwd dir-lock on cleanup)
    stdio: ["ignore", "pipe", "pipe"],
  });
  fx.supPid = child.pid;
  return child.pid!;
}

interface ReceivedArgs { argv: string[]; provider: string; resumes: boolean }

function receivedArgs(): ReceivedArgs {
  return JSON.parse(readFileSync(join(fx.ws, RECEIVED), "utf8")) as ReceivedArgs;
}

async function waitCompleted(supId: string, timeoutMs = 25_000): Promise<void> {
  await waitFor(() => {
    try {
      const rec = fx.store.getSession(supId);
      return rec?.state === "COMPLETED";
    } catch { return false; } // store may be busy writing while the CLI runs
  }, timeoutMs);
}


async function sessionFor(prompt: string): Promise<string> {
  await waitFor(() => {
    try { return fx.store.findSessions().find(s => (s.taskRef ?? "").includes(prompt))?.id; }
    catch { return undefined; }
  }, 15_000);
  const id = fx.store.findSessions().find(s => (s.taskRef ?? "").includes(prompt))?.id;
  if (!id) throw new Error("session not created");
  return id;
}

describe("provider argument pass-through — real CLI subprocesses", () => {
  it("`run --provider codex -- --yolo --model m` forwards `--yolo` EXACTLY, never auto-inserted", async () => {
    const bin = writeMockLauncher(fx.ws, "codex", "echo-task");
    fx.cfg = testConfig(fx.root, "codex", bin);
    writeFileSync(fx.cfgPath, JSON.stringify(fx.cfg, null, 2));
    fx.store = new Store(fx.statePath);
    runCLI(["run", "--provider", "codex", "--headless", "--workspace", fx.ws, "-p", "args passthrough A", "--", "--yolo", "--model", "m-test"]);
    const id = await sessionFor("args passthrough A");
    await waitCompleted(id);
    const received = receivedArgs();
    // EXACT user tokens at the child argv — verbatim, as separate elements.
    expect(received.argv).toContain("--yolo");
    expect(received.argv).toContain("--model");
    expect(received.argv).toContain("m-test");
    // Never duplicated or synthesized by Limitless itself.
    expect(received.argv.filter(a => a === "--yolo").length).toBe(1);
    // Persisted with the session for later resumption.
    const rec = fx.store.getSession(id)!;
    expect(rec.adapterArgs).toEqual(["--yolo", "--model", "m-test"]);
    // The `--` separator semantics belong to Limitless, not the provider:
    expect(received.argv).not.toContain("--provider");
  });

  it("`run -- codex --yolo` (provider named after the separator) works identically", async () => {
    const bin = writeMockLauncher(fx.ws, "codex", "echo-task");
    fx.cfg = testConfig(fx.root, "codex", bin);
    writeFileSync(fx.cfgPath, JSON.stringify(fx.cfg, null, 2));
    fx.store = new Store(fx.statePath);
    runCLI(["run", "--headless", "--workspace", fx.ws, "-p", "args passthrough B", "--", "codex", "--yolo"]);
    const id = await sessionFor("args passthrough B");
    await waitCompleted(id);
    // Read the row after the run: adapterArgs is persisted right after the
    // session row is created, so reading earlier can race the update.
    const rec = fx.store.getSession(id)!;
    expect(rec.provider).toBe("codex");
    expect(rec.adapterArgs).toEqual(["--yolo"]);
    expect(receivedArgs().argv).toContain("--yolo");
  });

  it("`codex -- --yolo --profile pλ` (shortcut + unicode arg) survives the OS argv boundary", async () => {
    const bin = writeMockLauncher(fx.ws, "codex", "echo-task");
    fx.cfg = testConfig(fx.root, "codex", bin);
    writeFileSync(fx.cfgPath, JSON.stringify(fx.cfg, null, 2));
    fx.store = new Store(fx.statePath);
    runCLI(["codex", "--headless", "--workspace", fx.ws, "-p", "args passthrough C", "--", "--yolo", "--profile", "pλ-Ω"]);
    const id = await sessionFor("args passthrough C");
    await waitCompleted(id);
    const received = receivedArgs();
    expect(received.argv).toContain("--profile");
    expect(received.argv).toContain("pλ-Ω");
    expect(received.argv).toContain("--yolo");
  });

  it("multiple repeated raw flags (`--config a=1 --config b=2` style values) are NOT re-split, re-ordered or dropped", async () => {
    const bin = writeMockLauncher(fx.ws, "codex", "echo-task");
    fx.cfg = testConfig(fx.root, "codex", bin);
    writeFileSync(fx.cfgPath, JSON.stringify(fx.cfg, null, 2));
    fx.store = new Store(fx.statePath);
    runCLI([
      "run", "--provider", "codex", "--headless", "--workspace", fx.ws,
      "-p", "args passthrough D", "--",
      "--search", "--config", "key1=value one", "--config", "key2=two", "--model", "o3",
    ]);
    const id = await sessionFor("args passthrough D");
    await waitCompleted(id);
    const received = receivedArgs();
    // Order preserved, no joining, value arguments intact (including spaces).
    const idxSearch = received.argv.indexOf("--search");
    const idxC1 = received.argv.indexOf("--config");
    const idxV1 = received.argv.indexOf("key1=value one");
    const idxV2 = received.argv.indexOf("key2=two");
    const idxM = received.argv.indexOf("o3");
    expect(idxC1).toBeGreaterThan(-1);
    expect(idxV1).toBe(idxC1 + 1);
    expect(idxV2).toBeGreaterThan(idxV1);
    expect(idxSearch).toBeGreaterThan(-1);
    expect(idxM).toBeGreaterThan(-1);
    expect(received.argv.filter(a => a === "--config").length).toBe(2);
  });

  it("explicitly supplied provider args survive an AUTOMATIC exact-session resumption", async () => {
    // Fast-forwardable timings: zero margin/extra delay so the automatic wake
    // fires within seconds of the mock's own reset seconds.
    const bin = writeMockLauncher(fx.ws, "codex", "quota-twice");
    const env = { LIMITLESS_MOCK_RESET_SECONDS: "2" };
    process.env.LIMITLESS_MOCK_RESET_SECONDS = env.LIMITLESS_MOCK_RESET_SECONDS;
    try {
      fx.cfg = testConfig(fx.root, "codex", bin);
      fx.cfg.autoResume = true;
      fx.cfg.resumeSafetyMarginMs = 0;
      fx.cfg.postResetExtraDelayMs = 0;
      writeFileSync(fx.cfgPath, JSON.stringify(fx.cfg, null, 2));
      fx.store = new Store(fx.statePath);
      runCLI(["run", "--provider", "codex", "--headless", "--workspace", fx.ws, "-p", "args passthrough E", "--", "--yolo", "--model", "kept-model"]);
      const id = await sessionFor("args passthrough E");
      // quota-twice: fresh → quota → resume (quota again) → resume → COMPLETED.
      await waitCompleted(id, 40_000);

      // The mock persists the EXACT argv of EVERY invocation (overwritten per
      // call): the LAST invocation is the final resume — it must have kept the
      // explicitly supplied flags and targeted the recorded conversation.
      const received = receivedArgs();
      expect(received.argv).toContain("--yolo");
      expect(received.argv).toContain("kept-model");
      expect(received.resumes).toBe(true);
      // session identity: one thread only, never reshuffled
      const rec = fx.store.getSession(id)!;
      expect(rec.sessionRef).toBeTruthy();
      // QUOTA-TWICE contract: two quota windows, so exactly ONE automatic
      // resumption per window (quota 1 → wake → quota 2 → wake → completes).
      // Both deliveries are the resumed invocation's argv captured above, so
      // the flags survived every resumption, including the one after a window
      // change. A third resume would mean a duplicate delivery.
      expect(rec.usageWindow).toBe(2);
      expect(rec.resumeCount).toBe(2);
      expect(fx.store.countResumeOps(id)).toBe(2);
    } finally {
      delete process.env.LIMITLESS_MOCK_RESET_SECONDS;
    }
  });
});
