import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { Store } from "../../src/persist/store.ts";
import { isPtyAvailable } from "../../src/supervisor/process.ts";
import { getAdapter } from "../../src/providers/registry.ts";
import { ensureDistBuilt, writeMockLauncher, testConfig, killFixtureProcs, rmRfRetry } from "./helpers.ts";
import { acquireConsoleLease, releaseConsoleLease } from "./console-lease.ts";

const projectRoot = fileURLToPath(new URL("../..", import.meta.url));
const BIN = join(projectRoot, "bin", "limitless.mjs");
const require_ = createRequire(import.meta.url);
const REATTACH_LINE = "(supervisor re-opened the agent TUI to continue the same conversation)";
const RECEIVED = ".limitless-received-args.json";
// The first TUI stays open well past the (mock) quota reset, so the wake MUST
// find it alive and refuse to launch a duplicate agent.
const HOLD_MS = 6000;

interface PtyExit { exitCode: number | null; signal: number | null }
interface PtyProc {
  onData(cb: (data: string) => void): void;
  onExit(cb: (info: PtyExit) => void): void;
  kill(): void;
}

describe.skipIf(!isPtyAvailable())("CLI --reopen-tui after a refused live TUI", () => {
  let root = "";
  let ws = "";
  let cfgPath = "";
  let statePath = "";

  beforeAll(async () => {
    await acquireConsoleLease("cli-reopen-followthrough");
    await ensureDistBuilt();
    root = mkdtempSync(join(tmpdir(), "limitless-cli-reopen-"));
    ws = join(root, "ws");
    mkdirSync(ws, { recursive: true });
    const launcher = writeMockLauncher(ws, "codex", "tui-quota-live");
    const cfg = testConfig(root, "codex", launcher);
    // The safety margin (100ms from testConfig) is enough for the mock; the
    // default 60s post-reset delay would keep the test around for a minute.
    cfg.postResetExtraDelayMs = 0;
    cfgPath = join(root, "config.json");
    statePath = join(root, "state.db");
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
  }, 20 * 60_000);

  afterAll(async () => {
    try {
      killFixtureProcs(root);
      await rmRfRetry(root);
    } finally {
      releaseConsoleLease();
    }
  });

  it("reopens the TUI after the live one is closed and resumes the same conversation", async () => {
    const pty = require_("node-pty") as { spawn: (file: string, args: string[], opts: Record<string, unknown>) => PtyProc };
    const child = pty.spawn(process.execPath, [
      BIN,
      "--config", cfgPath,
      "--state-file", statePath,
      "--auto-resume",
      "--reopen-tui",
      "codex",
      "-w", ws,
      "--", "--yolo",
    ], {
      name: "xterm-256color",
      cols: 120,
      rows: 30,
      cwd: root,
      env: {
        ...process.env,
        NODE_SQLITE_WARN: "0",
        LIMITLESS_MOCK_RESET_SECONDS: "2",
        LIMITLESS_MOCK_QUOTA_HOLD_MS: String(HOLD_MS),
        LIMITLESS_MOCK_RESUME_SLEEP_MS: "300",
      },
    });

    let output = "";
    child.onData(data => { output = (output + data).slice(-40_000); });

    const exit = await new Promise<PtyExit>((resolve, reject) => {
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        reject(new Error(`CLI did not exit within 55s. Output tail:\n${output}`));
      }, 55_000);
      child.onExit(info => { clearTimeout(timer); resolve(info); });
    });
    expect(exit.exitCode, output).toBe(0);

    // The SECOND generation really was painted on this terminal after the
    // supervisor decided to reopen it.
    expect(output).toContain("mock codex TUI resumed");
    expect(output).toContain(REATTACH_LINE);

    const store = new Store(statePath, { readOnly: true });
    try {
      const sessions = store.findSessions();
      expect(sessions).toHaveLength(1);
      const session = sessions[0]!;

      // The --yolo agentarg rode along on the interactive launch AND was
      // persisted for later generations.
      expect(session.adapterArgs).toEqual(["--yolo"]);

      const audit = store.tailAudit(200);
      const actions = audit.map(a => a.action);
      const refusedAt = actions.indexOf("resume-refused-live-child");
      const armedAt = actions.indexOf("resume-armed-after-live-child-exit");
      const deliveredAt = actions.indexOf("resume-delivered-interactive");
      // Ordering proves the wake fired while the first TUI was alive, the
      // follow-through re-armed the plan after its exit, and only then did the
      // supervisor reopen the TUI.
      expect(refusedAt).toBeGreaterThanOrEqual(0);
      expect(armedAt).toBeGreaterThan(refusedAt);
      expect(deliveredAt).toBeGreaterThan(armedAt);

      // Parked for the user again, with exactly ONE delivery attempt.
      expect(session.state).toBe("WAITING_FOR_USER");
      expect(session.usageWindow).toBe(1);
      expect(session.retryCount).toBe(1);
      expect(store.countResumeOps(session.id)).toBe(1);
      // Below CONFIRM_MIN_OUTPUT_BYTES, so the delivery stays unconfirmed.
      expect(store.lastUnconfirmedResumeOp(session.id)?.state).toBe("sent-unconfirmed");

      const received = JSON.parse(readFileSync(join(ws, RECEIVED), "utf8")) as {
        argv: string[]; resuming: boolean; turns: number;
      };
      expect(received.resuming).toBe(true);
      expect(received.turns).toBe(2);
      const resumeAt = received.argv.indexOf("resume");
      expect(resumeAt).toBeGreaterThanOrEqual(0);
      expect(received.argv[resumeAt + 1]).toBe(session.sessionRef);
      expect(received.argv[resumeAt + 2]).toBe(getAdapter("codex").continuationPrompt());
      expect(received.argv).toContain("--yolo");
    } finally {
      store.close();
    }
  }, 60_000);
});
