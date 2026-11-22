/**
 * Desktop release gate (Phase 6): the BUILT Tauri shell, not just a compile.
 *
 * Requires a prior `cargo build --release` / `@tauri-apps/cli build` artifact;
 * skips honestly when it is absent (or AV-quarantined) on this machine.
 *
 * Verifies:
 *   - `limitless ui` resolves the REAL cargo output path and launches it
 *   - the shell is single-instance (a second launch exits; one window remains)
 *   - killing the GUI does NOT stop the daemon or drop a supervised session
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Store, isPidAlive } from "../../src/persist/store.ts";
import { readPidFile } from "../../src/daemon/processIdentity.ts";
import { killTreePid } from "../../src/supervisor/treeKill.ts";
import { findDesktopShell } from "../../src/cli/ui.ts";
import { writeMockLauncher, testConfig, waitFor, rmRfRetry, ensureDistBuilt } from "./helpers.ts";

const projectRoot = fileURLToPath(new URL("../..", import.meta.url));
const BIN = join(projectRoot, "bin", "limitless.mjs");

let built = false;
// Evaluated at COLLECTION time so skipIf() sees the real artifact.
const shellExe = findDesktopShell();
beforeAll(async () => {
  await ensureDistBuilt();
  built = existsSync(BIN);
  expect(built).toBe(true);
});

interface Fixture { root: string; cfgPath: string; statePath: string; sessionId: string }
let fx: Fixture;
const extraPids: number[] = [];

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "limitless-desktop-"));
  const ws = mkdtempSync(join(root, "ws-"));
  const mockBin = writeMockLauncher(ws, "codex", "echo-task");
  const cfg = testConfig(root, "codex", mockBin);
  const cfgPath = join(root, "config.json");
  const statePath = join(root, "state.db");
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  const st = new Store(statePath);
  const s = st.createSession({
    provider: "codex", displayName: "mock codex", workspace: ws,
    taskPrompt: "desktop smoke", state: "WAITING_FOR_RESET",
  });
  st.updateSession(s.id, { sessionRef: "sess_desktop_smoke", nextWakeAtMs: Date.now() + 3_600_000 });
  st.close();
  fx = { root, cfgPath, statePath, sessionId: s.id };
  extraPids.length = 0;
});

afterEach(async () => {
  spawnSync(process.execPath, [BIN, "--config", fx.cfgPath, "--state-file", fx.statePath, "daemon", "stop"],
    { cwd: projectRoot, encoding: "utf8", timeout: 60_000 });
  // Stop can return before a loaded daemon has released SQLite handles. Wait
  // for the recorded fixture process to be gone, then remove the tree; never
  // let cleanup turn a passing assertion into a Windows EBUSY flake.
  const pidFile = join(fx.root, "logs", "daemon.pid");
  const rec = readPidFile(pidFile);
  if (rec.kind === "record" && isPidAlive(rec.record.pid)) {
    try { process.kill(rec.record.pid, "SIGTERM"); } catch { /* gone */ }
    await waitFor(() => !isPidAlive(rec.record.pid), 10_000).catch(() => undefined);
    if (isPidAlive(rec.record.pid)) await killTreePid(rec.record.pid, 5_000).catch(() => undefined);
  }
  for (const pid of shellPids()) {
    await killTreePid(pid, 3_000).catch(() => undefined);
    try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  }
  await rmRfRetry(fx.root);
});

function shellPids(): number[] {
  if (process.platform !== "win32") return [];
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "Get-Process -Name limitless-resume-ui -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id"],
  { encoding: "utf8", timeout: 10_000, windowsHide: true });
  return (r.stdout ?? "").split(/\r?\n/).map(x => Number(x.trim())).filter(n => Number.isInteger(n) && n > 0);
}

function cli(args: string[]): { status: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [BIN, "--config", fx.cfgPath, "--state-file", fx.statePath, ...args],
    { cwd: projectRoot, encoding: "utf8", timeout: 90_000 });
  return { status: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

describe("desktop shell release smoke", () => {
  it.skipIf(!shellExe)("limitless ui launches the REAL exe; it is single-instance; killing it keeps supervision alive", async () => {
    expect(existsSync(shellExe!)).toBe(true);

    const launched = cli(["ui", "--minimized"]);
    if (launched.status !== 0) console.error("[desktop-smoke] ui failed:", launched.out, launched.err);
    expect(launched.status).toBe(0);
    expect(launched.out).toContain("desktop UI launched");
    expect(launched.out).toContain("limitless-resume-ui");

    // The shell process exists independently of the launching CLI.
    await waitFor(() => shellPids().length === 1, 20_000);
    const [first] = shellPids();
    expect(first).toBeGreaterThan(0);
    expect(isPidAlive(first!)).toBe(true);

    // A second launch is absorbed by the single-instance plugin: it exits and
    // no second shell process survives.
    const second = spawn(shellExe!, [], { cwd: projectRoot, stdio: "ignore", detached: true });
    extraPids.push(second.pid!);
    second.unref();
    await new Promise(r => setTimeout(r, 4_000));
    expect(shellPids().length).toBe(1);

    // The daemon (the only supervisor) and its claimed session survive a GUI kill.
    const before = new Store(fx.statePath);
    const ownedBefore = before.ownerInfo(fx.sessionId);
    before.close();
    expect(ownedBefore).toBeDefined();

    await killTreePid(first!, 5_000);
    try { process.kill(first!, "SIGKILL"); } catch { /* already gone */ }
    await waitFor(() => !isPidAlive(first!), 10_000);

    const status = cli(["daemon", "status"]);
    expect(status.out).toMatch(/daemon: RUNNING/);
    const after = new Store(fx.statePath);
    const rec = after.getSession(fx.sessionId)!;
    const owner = after.ownerInfo(fx.sessionId);
    after.close();
    expect(rec.state).toBe("WAITING_FOR_RESET");
    expect(owner).toBeDefined(); // supervision never depended on the GUI
  }, 180_000);
});
