import { chmodSync, writeFileSync, rmSync, existsSync, openSync, closeSync, statSync, readdirSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AppConfig } from "../../src/config/config.ts";
import { ConfigSchema } from "../../src/config/config.ts";
import type { ProviderId } from "../../src/detect/rules.ts";

export const MOCK_AGENT = fileURLToPath(new URL("../../mocks/mock-agent.mjs", import.meta.url));

const PROJECT_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const DIST_CLI = join(PROJECT_ROOT, "dist", "cli", "index.js");
const BUILD_LOCK = join(PROJECT_ROOT, ".dist-build.lock");
const BUILD_STAMP = join(PROJECT_ROOT, ".dist-build.stamp");
let distBuild: Promise<void> | undefined;

export function ensureDistBuilt(): Promise<void> {
  distBuild ??= buildDistOnce();
  return distBuild;
}

function newestSourceMtimeMs(): number {
  let newest = 0;
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) visit(p);
      else if (entry.isFile()) newest = Math.max(newest, statSync(p).mtimeMs);
    }
  };
  for (const rel of ["src", "mocks", "bin"]) visit(join(PROJECT_ROOT, rel));
  for (const rel of ["package.json", "tsconfig.json"]) {
    newest = Math.max(newest, statSync(join(PROJECT_ROOT, rel)).mtimeMs);
  }
  return newest;
}

function distIsFresh(): boolean {
  try {
    if (!existsSync(DIST_CLI) || !existsSync(BUILD_STAMP)) return false;
    const built = statSync(BUILD_STAMP).mtimeMs;
    return built >= statSync(DIST_CLI).mtimeMs && built > newestSourceMtimeMs();
  } catch {
    return false;
  }
}

async function buildDistOnce(): Promise<void> {
  const tsc = join(PROJECT_ROOT, "node_modules", "typescript", "bin", "tsc");
  const deadline = Date.now() + 120_000;
  while (true) {
    let fd: number | undefined;
    try {
      fd = openSync(BUILD_LOCK, "wx");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        if (Date.now() - statSync(BUILD_LOCK).mtimeMs > 120_000) {
          rmSync(BUILD_LOCK, { force: true });
          continue;
        }
      } catch {}
      if (Date.now() > deadline) throw new Error("timed out waiting for the dist build lock");
      await new Promise(r => setTimeout(r, 100));
      continue;
    }
    try {
      if (distIsFresh()) return;
      const build = spawnSync(process.execPath, [tsc, "-p", "tsconfig.json"], {
        cwd: PROJECT_ROOT,
        encoding: "utf8",
      });
      if (build.status !== 0) {
        throw new Error("build failed: " + (build.stderr ?? build.stdout ?? ""));
      }
      if (!existsSync(DIST_CLI)) throw new Error("build produced no dist/cli/index.js");
      writeFileSync(BUILD_STAMP, new Date().toISOString(), "utf8");
    } finally {
      closeSync(fd);
      rmSync(BUILD_LOCK, { force: true });
    }
    return;
  }
}



/**
 * Writes a launcher that pins the scenario env before running the shared mock.
 * Windows: a .cmd shim (the adapter spawns via shell:true).
 * POSIX: an executable .mjs with shebang + chmod.
 */
export function writeMockLauncher(ws: string, provider: string, scenario: string): string {
  const shims = {
    scenario: JSON.stringify(scenario),
    provider: JSON.stringify(provider),
    workspace: JSON.stringify(ws),
    mock: JSON.stringify(MOCK_AGENT),
  };
  if (process.platform === "win32") {
    const p = join(ws, `mock-${provider}.cmd`);
    writeFileSync(p, [
      "@echo off",
      `set "LIMITLESS_MOCK_SCENARIO=${scenario}"`,
      `set "LIMITLESS_MOCK_PROVIDER=${provider}"`,
      `set "LIMITLESS_MOCK_WORKSPACE=${ws}"`,
      `node "${MOCK_AGENT}" %*`,
    ].join("\r\n"), { encoding: "utf8" });
    return p;
  }
  const p = join(ws, `mock-${provider}.mjs`);
  writeFileSync(p, [
    "#!/usr/bin/env node",
    `process.env.LIMITLESS_MOCK_SCENARIO=${shims.scenario};`,
    `process.env.LIMITLESS_MOCK_PROVIDER=${shims.provider};`,
    `process.env.LIMITLESS_MOCK_WORKSPACE=${shims.workspace};`,
    `await import(${shims.mock});`,
  ].join("\n"));
  chmodSync(p, 0o755);
  return p;
}

export function testConfig(root: string, provider: ProviderId, binPath: string): AppConfig {
  return ConfigSchema.parse({
    autoResume: true,
    // Tests are explicit about same-window typing. The shipping default is ON
    // (it is what makes an open Codex TUI resume), but the refusal/park paths
    // are asserted across many suites, so keep injection opt-in here.
    resume: { allowPtyInjection: false },
    resumeSafetyMarginMs: 100,
    retry: { maxRetriesPerInterruption: 3, maxUsageWindows: 5, noResetTimeDelayMs: 2000, backoffMultiplier: 2, maxBackoffMs: 60_000 },
    background: { enabled: false, logDir: join(root, "logs") },
    notifications: { terminal: true, native: false },
    logging: { level: "error", fileDir: join(root, "logs") },
    concurrency: { maxActiveSessions: 10 },
    providers: { [provider]: { enabled: true, bin: binPath, adapterArgs: [] } },
    stateFile: join(root, "state.db"),
  });
}

export async function waitFor(cond: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !cond()) {
    await new Promise(r => setTimeout(r, 20));
  }
  if (!cond()) throw new Error("timeout waiting for condition");
}

/**
 * Kill any LIVE process whose command line references the fixture root (mock
 * Agent descendants whose cwd locks a workspace dir on Windows). Idempotent:
 * WS-dependent tests call this in their cleanup hook BEFORE rmRfRetry.
 */
export function killFixtureProcs(root: string): void {
  // This sweep is Windows-only (CIM command lines + Stop-Process) and the
  // Linux runners have no powershell binary. Killing the tree is not needed
  // there, because POSIX releases the files a removed workspace held.
  if (process.platform !== "win32") return;
  if (!existsSync(root)) return;
  // Base64-encoded UTF-16LE PowerShell avoids catastrophic quoting on Win bash.
  const cmd = [
    `$PROOT = $env:LIMITLESS_FIXTURE_ROOT;`,
    `Get-CimInstance Win32_Process -Filter "Name='node.exe' or Name='cmd.exe'" |`,
    `Where-Object { $_.CommandLine -and $_.CommandLine.Contains($PROOT) } |`,
    `ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop } catch {} }`,
  ].join("\n");
  const b64 = Buffer.from(cmd, "utf16le").toString("base64");
  execFileSync("powershell", ["-NoProfile", "-EncodedCommand", b64], {
    env: { ...process.env, LIMITLESS_FIXTURE_ROOT: root },
    stdio: "ignore",
    // PowerShell startup can pass 10 s when the suite runs beside a busy IDE
    // or another test process. Cleanup should not report a false failure.
    timeout: 30_000,
  });
}

/**
 * Windows-safe recursive delete with RETRIES (ENOENT-or-EBUSY from freshly-killed
 * tree handles / indexers). REAL awaited sleeps between attempts — a busy-spin
 * starves the kernel's handle-release path and just burns CPU.
 */
export async function rmRfRetry(p: string, attempts = 20): Promise<void> {
  let sweeps = 0;
  for (let i = 0; i < attempts; i++) {
    try { rmSync(p, { recursive: true, force: true }); return; }
    catch (e) {
      // A live descendant still owns a directory handle on Windows. Sweep the
      // fixture processes again whenever the lock survives a few backoffs.
      const code = (e as NodeJS.ErrnoException).code;
      const locked = code === "EBUSY" || code === "EPERM" || code === "ENOTEMPTY";
      if (locked && i >= 2 && sweeps < 3 && i >= sweeps * 6) {
        sweeps += 1;
        try { killFixtureProcs(p); } catch { /* best effort */ }
      }
      if (i === attempts - 1) throw e;
      await new Promise(r => setTimeout(r, 250 * (i + 1))); // 250ms .. ~5s
    }
  }
}
