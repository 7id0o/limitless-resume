import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../src/persist/store.ts";
import { buildProgram } from "../../src/cli/index.ts";
import { VERSION } from "../../src/core/version.ts";

/** The CLI is what agents and scripts drive; --json must stay stable. */
describe("CLI machine output", () => {
  let root: string;
  let cfgPath: string;
  let dbPath: string;
  let sessionId: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "lr-cli-json-"));
    cfgPath = join(root, "config.json");
    dbPath = join(root, "state.db");
    writeFileSync(cfgPath, JSON.stringify({
      stateFile: dbPath,
      background: { logDir: join(root, "logs") },
    }));
    const store = new Store(dbPath);
    const rec = store.createSession({
      provider: "codex",
      displayName: "OpenAI Codex CLI",
      workspace: root,
      taskRef: "Add retry to the uploader",
      sessionRef: "ref-123",
      state: "WAITING_FOR_RESET",
      masterArgv: "codex --secret test-token",
    });
    sessionId = rec.id;
    store.updateSession(rec.id, {
      resetAtMs: Date.now() + 600_000,
      resetBasis: "provider-local-clock",
      nextWakeAtMs: Date.now() + 660_000,
    });
    store.close();
  });

  afterEach(() => {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* locked on Windows */ }
  });

  async function runJson(args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number | undefined }> {
    const out: string[] = [];
    const err: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { out.push(a.map(String).join(" ")); });
    const error = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { err.push(a.map(String).join(" ")); });
    let exitCode: number | undefined;
    try {
      const program = buildProgram();
      // Keep a command-line error from terminating the test worker.
      program.exitOverride();
      await program.parseAsync(["node", "limitless", "--config", cfgPath, "--state-file", dbPath, ...args]);
      exitCode = process.exitCode;
    } finally {
      log.mockRestore();
      error.mockRestore();
      process.exitCode = undefined;
    }
    return { stdout: out.join("\n"), stderr: err.join("\n"), exitCode };
  }

  it("sessions --json prints a bounded list and never the stored argv", async () => {
    const { stdout } = await runJson(["sessions", "--json"]);
    const parsed = JSON.parse(stdout) as { sessions: Array<Record<string, unknown>> };
    expect(parsed.sessions).toHaveLength(1);
    expect(parsed.sessions[0]).toMatchObject({
      id: sessionId,
      provider: "codex",
      state: "WAITING_FOR_RESET",
      sessionRef: "ref-123",
    });
    expect(stdout).not.toContain("masterArgv");
    expect(stdout).not.toContain("test-token");
  });

  it("status --json prints the same shape for one session prefix", async () => {
    const { stdout } = await runJson(["status", sessionId.slice(0, 8), "--json"]);
    const parsed = JSON.parse(stdout) as { sessions: Array<Record<string, unknown>> };
    expect(parsed.sessions).toHaveLength(1);
    expect(parsed.sessions[0]?.id).toBe(sessionId);
    expect(parsed.sessions[0]?.resetBasis).toBe("provider-local-clock");
  });

  it("providers --json prints one machine-readable row per adapter", async () => {
    const { stdout } = await runJson(["providers", "--json"]);
    const parsed = JSON.parse(stdout) as { providers: Array<Record<string, unknown>>; tier2: unknown[] };
    expect(parsed.providers.length).toBeGreaterThanOrEqual(6);
    const codex = parsed.providers.find(p => p.provider === "codex");
    expect(codex).toBeTruthy();
    expect(codex).toHaveProperty("capabilities");
    expect(Array.isArray(parsed.tier2)).toBe(true);
  }, 60_000);

  it("doctor --json prints one machine-readable report", async () => {
    const { stdout } = await runJson(["doctor", "--json"]);
    const parsed = JSON.parse(stdout) as {
      tool: string;
      version: string;
      ok: boolean;
      problems: number;
      generatedAt: string;
      checks: Array<{ level: string; message: string }>;
    };
    expect(parsed.tool).toBe("limitless-resume");
    // The runtime marker must match the shipped version, whatever it is.
    expect(parsed.version).toBe(VERSION);
    expect(parsed.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(typeof parsed.ok).toBe("boolean");
    expect(parsed.problems).toBeGreaterThanOrEqual(0);
    expect(parsed.checks.length).toBeGreaterThan(0);
    expect(parsed.checks.every(c => ["ok", "warn", "info"].includes(c.level))).toBe(true);
    expect(stdout).not.toContain("test-token");
  }, 120_000);

  it("enhance --json turns a draft into a brief from the real folder", async () => {
    writeFileSync(join(root, "AGENTS.md"), "Use plain English in every message.\n");
    const { stdout } = await runJson(["enhance", "Fix the invoice rounding in money.ts", "--workspace", root, "--json"]);
    const parsed = JSON.parse(stdout) as {
      prompt: string; kind: string; kindLabel: string; files: string[];
      rules: Array<{ file: string; lines: string[] }>;
      workspace: string; exists: boolean; transcript: { read: boolean };
    };
    expect(parsed.kind).toBe("bug");
    expect(parsed.kindLabel).toBe("bug fix");
    expect(parsed.prompt).toContain("## Goal\nFix the invoice rounding in money.ts");
    expect(parsed.prompt).toContain("## Limits");
    expect(parsed.prompt).toContain("## Project rules (AGENTS.md)");
    expect(parsed.prompt).toContain("- Use plain English in every message.");
    expect(parsed.rules[0]?.file).toBe("AGENTS.md");
    expect(parsed.exists).toBe(true);
    expect(parsed.transcript.read).toBe(false);
    expect(parsed.workspace.replace(/\\/g, "/")).toContain("lr-cli-json-");
  });

  it("enhance keeps stdout clean for piping and puts notes on stderr", async () => {
    const { stdout, stderr } = await runJson(["enhance", "Add a CSV export button", "--workspace", root, "--mode", "short"]);
    expect(stdout.startsWith("Goal: Add a CSV export button")).toBe(true);
    expect(stdout).not.toContain("brief ·");
    expect(stderr).toContain("brief ·");
    expect(stderr).toContain("file(s) read from");
  });

  it("reports an unknown command instead of an excess-argument error", async () => {
    const { stderr, exitCode } = await runJson(["bogus"]);
    expect(stderr).toContain("unknown command 'bogus'");
    expect(stderr).toContain("limitless --help");
    expect(exitCode).toBe(1);
  });
});
