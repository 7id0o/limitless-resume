import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { Store } from "../../src/persist/store.ts";
import { isPtyAvailable } from "../../src/supervisor/process.ts";
import { ensureDistBuilt, writeMockLauncher, testConfig, killFixtureProcs, rmRfRetry } from "./helpers.ts";
import { acquireConsoleLease, releaseConsoleLease } from "./console-lease.ts";

const projectRoot = fileURLToPath(new URL("../..", import.meta.url));
const BIN = join(projectRoot, "bin", "limitless.mjs");
const require_ = createRequire(import.meta.url);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface PtyExit { exitCode: number | null; signal: number | null }
interface PtyProc {
  onData(cb: (data: string) => void): void;
  onExit(cb: (info: PtyExit) => void): void;
  kill(): void;
}

describe.skipIf(!isPtyAvailable())("CLI interactive identity precreation", () => {
  let root = "";
  let ws = "";
  let cfgPath = "";
  let statePath = "";

  beforeAll(async () => {
    await acquireConsoleLease("cli-interactive-identity");
    await ensureDistBuilt();
    root = mkdtempSync(join(tmpdir(), "limitless-cli-identity-"));
    ws = join(root, "ws");
    mkdirSync(ws, { recursive: true });
    const launcher = writeMockLauncher(ws, "codex", "tui-quiet");
    const cfg = testConfig(root, "codex", launcher);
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

  it("persists the precreated id and exits without hanging", async () => {
    const pty = require_("node-pty") as { spawn: (file: string, args: string[], opts: Record<string, unknown>) => PtyProc };
    const child = pty.spawn(process.execPath, [
      BIN,
      "--config", cfgPath,
      "--state-file", statePath,
      "run",
      "--provider", "codex",
      "-w", ws,
      "-p", "probe identity",
    ], {
      name: "xterm-256color",
      cols: 120,
      rows: 30,
      cwd: root,
      env: { ...process.env, NODE_SQLITE_WARN: "0", LIMITLESS_MOCK_SLEEP_MS: "1500" },
    });

    let output = "";
    child.onData(data => { output = (output + data).slice(-20_000); });

    const exit = await new Promise<PtyExit>((resolve, reject) => {
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        reject(new Error(`CLI did not exit within 30s. Output tail:\n${output}`));
      }, 30_000);
      child.onExit(info => { clearTimeout(timer); resolve(info); });
    });
    expect(exit.exitCode, output).toBe(0);

    const store = new Store(statePath, { readOnly: true });
    try {
      const sessions = store.findSessions();
      expect(sessions).toHaveLength(1);
      const session = sessions[0]!;
      expect(session.sessionRef).toMatch(UUID_RE);
      expect(session.masterArgv).toContain(`resume ${session.sessionRef}`);
    } finally {
      store.close();
    }
  }, 40_000);

  it("forwards `codex --yolo --no-daemon resume <id>` verbatim after the provider name", async () => {
    const ref = "7c1e5a52-3b7e-4b1f-9a26-2f6d0f7a9e11";
    const pty = require_("node-pty") as { spawn: (file: string, args: string[], opts: Record<string, unknown>) => PtyProc };
    const child = pty.spawn(process.execPath, [
      BIN,
      "--config", cfgPath,
      "--state-file", statePath,
      "codex",
      "--yolo",
      "--no-daemon",
      "resume",
      ref,
    ], {
      name: "xterm-256color",
      cols: 120,
      rows: 30,
      cwd: root,
      env: { ...process.env, NODE_SQLITE_WARN: "0", LIMITLESS_MOCK_SLEEP_MS: "800" },
    });

    let output = "";
    child.onData(data => { output = (output + data).slice(-20_000); });

    const exit = await new Promise<PtyExit>((resolve, reject) => {
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        reject(new Error(`CLI did not exit within 30s. Output tail:\n${output}`));
      }, 30_000);
      child.onExit(info => { clearTimeout(timer); resolve(info); });
    });
    expect(exit.exitCode, output).toBe(0);

    const store = new Store(statePath, { readOnly: true });
    try {
      const session = store.findSessions().find(s => s.sessionRef === ref);
      expect(session, output).toBeDefined();
      expect(session!.provider).toBe("codex");
      expect(session!.adapterArgs).toEqual(["--yolo", "--no-daemon"]);
      expect(session!.masterArgv).toContain("--yolo");
      expect(session!.masterArgv).toContain("--no-daemon");
      expect(session!.masterArgv).toContain(`resume ${ref}`);
    } finally {
      store.close();
    }
  }, 40_000);
});
