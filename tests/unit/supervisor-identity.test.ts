/**
 * Supervisor-level identity precreation (acceptance E wiring):
 * an interactive Codex session must obtain its conversation id from the
 * provider's app-server BEFORE the TUI is spawned, persist it, and launch the
 * TUI against `resume <id>` — not hope the TUI prints a structured event.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../../src/persist/store.ts";
import { SessionManager } from "../../src/supervisor/manager.ts";
import { SessionSupervisor } from "../../src/supervisor/sessionSupervisor.ts";
import { FakeClock } from "../../src/core/clock.ts";
import { StructuredLogger } from "../../src/logging/logger.ts";
import { writeMockLauncher, testConfig, rmRfRetry, killFixtureProcs } from "../e2e/helpers.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let root: string;
let store: Store;
let clock: FakeClock;
const log = new StructuredLogger({ level: "error", quiet: true, timestamps: false });
const sups: SessionSupervisor[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "limitless-supervisor-identity-"));
  clock = new FakeClock();
  clock.setEpoch(Date.now());
  store = new Store(join(root, "state.db"));
});

afterEach(async () => {
  for (const s of sups) { try { await s.stop(); } catch { /* noop */ } }
  sups.length = 0;
  store.close();
  try { killFixtureProcs(root); } catch { /* best-effort */ }
  await rmRfRetry(root);
});

describe("supervisor identity precreation", () => {
  it("persists the app-server thread id and launches the interactive TUI with resume <id>", async () => {
    const ws = mkdtempSync(join(root, "ws-"));
    const bin = writeMockLauncher(ws, "codex", "version-drift");
    const cfg = testConfig(root, "codex", bin);
    cfg.notifications.terminal = false;

    const mgr = new SessionManager(cfg, store, clock, log);
    const session = store.createSession({
      provider: "codex",
      providerVersion: "mock 1.0.0",
      displayName: "codex",
      workspace: ws,
    });
    const sup = new SessionSupervisor(mgr.ctxFor("codex", true), session);
    sups.push(sup);
    await sup.start();

    const rec = store.getSession(session.id)!;
    expect(rec.sessionRef).toMatch(UUID_RE);
    expect(rec.masterArgv).toContain(`resume ${rec.sessionRef}`);

    const rolloutDir = join(ws, ".limitless-mock-sessions");
    const rollouts = readdirSync(rolloutDir).filter(f => /^rollout-.*\.jsonl$/.test(f));
    expect(rollouts).toHaveLength(1);
    const meta = JSON.parse(readFileSync(join(rolloutDir, rollouts[0]), "utf8")) as {
      id: string;
      name: string;
    };
    expect(meta.id).toBe(rec.sessionRef);
    expect(meta.name).toBe(`limitless-${session.id}`);
  });
});
