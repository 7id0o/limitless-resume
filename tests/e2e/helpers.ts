import { chmodSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AppConfig } from "../../src/config/config.ts";
import { ConfigSchema } from "../../src/config/config.ts";
import type { ProviderId } from "../../src/detect/rules.ts";

export const MOCK_AGENT = fileURLToPath(new URL("../../mocks/mock-agent.mjs", import.meta.url));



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

/** Windows-safe recursive delete with brief retries (EBUSY from lingering handles). */
export function rmRfRetry(p: string, attempts = 5): void {
  for (let i = 0; i < attempts; i++) {
    try { rmSync(p, { recursive: true, force: true }); return; }
    catch (e) {
      if (i === attempts - 1) throw e;
      const wait = 100 * (i + 1);
      const end = Date.now() + wait;
      while (Date.now() < end) { /* spin-wait */ }
    }
  }
}
