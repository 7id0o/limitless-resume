import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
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
  kill(): void;
}

describe.skipIf(!isPtyAvailable())("forwarded terminal title filtering", () => {
  let root = "";
  let ws = "";
  let cfgPath = "";
  let statePath = "";

  beforeAll(async () => {
    await acquireConsoleLease("cli-title-filter");
    await ensureDistBuilt();
    root = mkdtempSync(join(tmpdir(), "limitless-title-filter-"));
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

  it("strips the agent's OSC titles and keeps colors, links and text", async () => {
    const pty = require_("node-pty") as { spawn: (file: string, args: string[], opts: Record<string, unknown>) => PtyProc };
    const child = pty.spawn(process.execPath, [
      BIN,
      "--config", cfgPath,
      "--state-file", statePath,
      "run",
      "--provider", "codex",
      "-w", ws,
      "-p", "title probe",
    ], {
      name: "xterm-256color",
      cols: 120,
      rows: 30,
      cwd: root,
      env: { ...process.env, NODE_SQLITE_WARN: "0", LIMITLESS_MOCK_SLEEP_MS: "300" },
    });

    let output = "";
    child.onData(data => { output = (output + data).slice(-40_000); });

    const exit = await new Promise<PtyExit>((resolve, reject) => {
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        reject(new Error(`CLI did not exit within 30s. Output tail:\n${output}`));
      }, 30_000);
      child.onExit(info => { clearTimeout(timer); resolve(info); });
    });
    expect(exit.exitCode, output).toBe(0);

    expect(output).not.toContain("MOCK-TITLE-OSC0");
    expect(output).not.toContain("MOCK-TITLE-OSC1");
    expect(output).not.toContain("MOCK-TITLE-OSC2");
    expect(output).toContain("MOCK-COLOR-TEXT");
    expect(output).toContain("MOCK-LINK-TEXT");
    expect(output).toContain("mock codex TUI ready");
  }, 40_000);
});
