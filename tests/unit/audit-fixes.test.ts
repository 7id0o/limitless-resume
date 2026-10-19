/**
 * Release-blocker unit regressions (audit defects 1b, 2b, 5, 13):
 * pure decision surfaces, exercised on the same branches the broken paths used.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeAdapterArgs } from "../../src/providers/argv.ts";
import { effectiveAutoResume } from "../../src/config/config.ts";
import { Store, isPidAlive } from "../../src/persist/store.ts";
import { spawn } from "node:child_process";
import { onceHandoff } from "../../src/cli/index.ts";

describe("mergeAdapterArgs (defect 2 precedence contract)", () => {
  it("empty per-session vector keeps the provider defaults verbatim", () => {
    expect(mergeAdapterArgs(["--model", "gpt-5", "--profile", "work"], undefined)).toEqual(["--model", "gpt-5", "--profile", "work"]);
    expect(mergeAdapterArgs(["--model", "gpt-5"], [])).toEqual(["--model", "gpt-5"]);
  });

  it("per-session duplicate flags replace the default (no duplicate --model)", () => {
    const merged = mergeAdapterArgs(["--model", "gpt-5-low", "--profile", "work"], ["--model", "test-model"]);
    expect(merged.filter(t => t === "--model").length).toBe(1);
    expect(merged).toContain("test-model");
    expect(merged).not.toContain("gpt-5-low");
    expect(merged).not.toContain("gpt-5");
    expect(merged).toContain("--profile"); // unrelated default retained
  });

  it("--flag=value session override drops the default pair without orphaning its value", () => {
    const merged = mergeAdapterArgs(["--model", "gpt-5-low", "--profile", "work"], ["--model=x"]);
    expect(merged).toEqual(["--profile", "work", "--model=x"]);
  });

  it("keeps argv element boundaries: args are separate strings, never joined", () => {
    const merged = mergeAdapterArgs([], ["--model", "some model"]);
    expect(merged).toEqual(["--model", "some model"]);
  });

  it("order is defaults first, per-session extras appended", () => {
    expect(mergeAdapterArgs(["--alpha"], ["--beta"])).toEqual(["--alpha", "--beta"]);
  });
});

describe("effectiveAutoResume (defect 5 preference matrix)", () => {
  it("disabled + normal launch → disabled", () => {
    expect(effectiveAutoResume(false, undefined, false)).toBe(false);
  });
  it("disabled + detached launch → still disabled (internal flag has no authority)", () => {
    expect(effectiveAutoResume(false, undefined, true)).toBe(false);
  });
  it("enabled + detached launch → enabled (user's own setting survives the re-exec)", () => {
    expect(effectiveAutoResume(true, undefined, true)).toBe(true);
  });
  it("explicit --auto-resume override wins over disabled config", () => {
    expect(effectiveAutoResume(false, true, false)).toBe(true);
  });
  it("disabled via explicit no?? — absent override never turns a disabled setting on", () => {
    expect(effectiveAutoResume(false, false, true)).toBe(false);
  });
});

describe("onceHandoff (defect 13: --once must hand off, not merely report)", () => {
  let root: string;
  let store: Store;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "limitless-once-"));
    store = new Store(join(root, "state.db"));
  });
  afterEach(() => store.close());

  it("without a daemon it fails honestly instead of reporting a fake handoff", () => {
    const s = store.createSession({ provider: "codex", displayName: "m", workspace: root, state: "WAITING_FOR_RESET" });
    const out = onceHandoff(store, s.id, { daemonRunning: false });
    expect(out.ok).toBe(false);
    expect(out.detail).toMatch(/daemon start|omit --once/);
    expect(store.getSession(s.id)!.manualWake).toBeFalsy(); // nothing persisted
  });

  it("live external owner cannot be handed off — states the owner's pid", () => {
    const s = store.createSession({ provider: "codex", displayName: "m", workspace: root, state: "WAITING_FOR_RESET" });
    // A REAL live process is required: liveness is verified with the spawn's
    // actual pid (a guessed pid may simply not exist on this machine).
    const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e9)"], { stdio: "ignore" });
    try {
      const deadline = Date.now() + 5_000;
      while (sleeper.pid === undefined && Date.now() < deadline) { /* brief spin until the OS assigns the pid */ }
      expect(sleeper.pid).toBeDefined();
      expect(isPidAlive(sleeper.pid!)).toBe(true);
      store.seedOwnershipForTest(s.id, sleeper.pid!);
      const out = onceHandoff(store, s.id, { daemonRunning: true, daemonPid: 1234 });
      expect(out.ok).toBe(false);
      expect(out.detail).toContain(`pid ${sleeper.pid}`);
    } finally {
      sleeper.kill();
    }
  });

  it("unowned WAITING_FOR_RESET: persists a REAL one-shot manual wake request", () => {
    const s = store.createSession({ provider: "codex", displayName: "m", workspace: root, state: "WAITING_FOR_RESET" });
    const out = onceHandoff(store, s.id, { daemonRunning: true, daemonPid: 1234 });
    expect(out.ok).toBe(true);
    const rec = store.getSession(s.id)!;
    expect(rec.manualWake).toBe(true);
    expect(rec.nextWakeAtMs).toBeLessThanOrEqual(Date.now());
    expect((rec.nextWakeAtMs ?? 0) + 60_000).toBeGreaterThan(Date.now());
    expect(rec.stateReason ?? "").toMatch(/--once/);
  });

  it("PAUSED sessions are never claimed by --once (user pause intent wins)", () => {
    const s = store.createSession({ provider: "codex", displayName: "m", workspace: root, state: "PAUSED", stateReason: "paused by user" });
    const out = onceHandoff(store, s.id, { daemonRunning: true, daemonPid: 1234 });
    expect(out.ok).toBe(false);
    expect(store.getSession(s.id)!.manualWake).toBeFalsy();
  });
});
