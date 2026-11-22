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

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const BIN = join(ROOT, "bin", "limitless.mjs");
const require_ = createRequire(import.meta.url);

interface PtyExit { exitCode: number | null; signal: number | null }
interface PtyProc {
  onData(cb: (data: string) => void): void;
  onExit(cb: (info: PtyExit) => void): void;
  write(data: string): void;
  kill(): void;
}

describe.skipIf(!isPtyAvailable())("guided launcher (bare `limitless`)", () => {
  let root = "";
  let ws = "";
  let cfgPath = "";
  let statePath = "";

  beforeAll(async () => {
    await acquireConsoleLease("cli-wizard-interactive");
    await ensureDistBuilt();
    root = mkdtempSync(join(tmpdir(), "limitless-wizard-"));
    ws = join(root, "ws");
    mkdirSync(ws, { recursive: true });
    const launcher = writeMockLauncher(ws, "codex", "tui-title");
    cfgPath = join(root, "config.json");
    statePath = join(root, "state.db");
    writeFileSync(cfgPath, JSON.stringify(testConfig(root, "codex", launcher), null, 2), "utf8");
  }, 20 * 60_000);

  afterAll(async () => {
    try {
      killFixtureProcs(root);
      await rmRfRetry(root);
    } finally {
      releaseConsoleLease();
    }
  });

  it("asks the options, launches the run path, and filters the TUI title", async () => {
    const pty = require_("node-pty") as { spawn: (file: string, args: string[], opts: Record<string, unknown>) => PtyProc };
    const child = pty.spawn(process.execPath, [
      BIN,
      "--config", cfgPath,
      "--state-file", statePath,
    ], {
      name: "xterm-256color",
      cols: 120,
      rows: 40,
      cwd: ws,
      env: { ...process.env, NODE_SQLITE_WARN: "0", LIMITLESS_MOCK_SLEEP_MS: "400" },
    });

    let output = "";
    const script: Array<[string, string]> = [
      ["Choose provider [", "\r"],
      ["Workspace [", "\r"],
      ["Task (blank", "\r"],
      ["Automatically resume when", "n\r"],
      ["Bypass approvals/sandbox", "\r"],
    ];
    let answered = 0;
    child.onData(data => {
      output = (output + data).slice(-40_000);
      while (answered < script.length && output.includes(script[answered]![0])) {
        const reply = script[answered]![1];
        answered++;
        child.write(reply);
      }
    });

    const exit = await new Promise<PtyExit>((resolve, reject) => {
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        reject(new Error(`guided launcher did not exit within 40s. Output tail:\n${output}`));
      }, 40_000);
      child.onExit(info => { clearTimeout(timer); resolve(info); });
    });
    expect(exit.exitCode, output).toBe(0);
    expect(answered, output).toBe(script.length);

    expect(output).toContain("LIMITLESS RESUME");
    expect(output).toContain("guided launch");
    expect(output).toContain("auto-resume: off");
    expect(output).toContain("Launching codex in");
    expect(output).toContain("mock codex TUI ready");
    expect(output).not.toContain("MOCK-TITLE-OSC0");
    expect(output).not.toContain("MOCK-TITLE-OSC1");
    expect(output).not.toContain("MOCK-TITLE-OSC2");
    expect(output).toContain("MOCK-COLOR-TEXT");

    const store = new Store(statePath, { readOnly: true });
    try {
      expect(store.findSessions()).toHaveLength(1);
    } finally {
      store.close();
    }
  }, 60_000);
});
