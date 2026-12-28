import { describe, expect, it } from "vitest";
import { OpenCodeAdapter } from "../../src/providers/opencode.ts";
import { getAdapter } from "../../src/providers/registry.ts";
import type { ProviderId } from "../../src/detect/rules.ts";

/**
 * Provider contract checks against the CLIs actually installed on this machine.
 * These are read-only: version probes and session LISTING only. No prompt is
 * sent to a provider and no quota is spent. If a CLI is absent the test skips
 * with an explicit reason instead of claiming to verify it.
 */

describe("installed primary provider contracts", () => {
  for (const id of ["codex", "claude", "gemini", "opencode"] as const satisfies readonly ProviderId[]) {
    it(`${id}: probe returns an installed version and capability shape`, async (ctx) => {
      const adapter = getAdapter(id);
      const p = await adapter.probe();
      if (!p.available) ctx.skip(`${id} is not installed here: ${p.detail ?? "not found"}`);
      expect(p.version?.length ?? 0).toBeGreaterThan(0);
      expect(adapter.id).toBe(id);
      expect(adapter.capabilities.nonInteractive).toBe(true);
    });
  }

  it("freebuff: probe returns an installed version and interactive-only capability shape", async (ctx) => {
    const adapter = getAdapter("freebuff");
    const p = await adapter.probe();
    if (!p.available) ctx.skip(`freebuff is not installed here: ${p.detail ?? "not found"}`);
    expect(p.version?.length ?? 0).toBeGreaterThan(0);
    expect(adapter.id).toBe("freebuff");
    expect(adapter.capabilities.nonInteractive).toBe(false);
  });
});

describe("OpenCode real CLI contract (read-only)", () => {
  it("lists real exact session ids as JSON", async (ctx) => {
    const adapter = new OpenCodeAdapter();
    const p = await adapter.probe();
    if (!p.available) ctx.skip(`opencode is not installed here: ${p.detail ?? "not found"}`);
    const sessions = adapter.listSessions(process.cwd());
    expect(Array.isArray(sessions)).toBe(true);
    for (const s of sessions) expect(s.id).toMatch(/^ses_/);
  });

  it("constructs exact-session resume from a real listed id (argv only)", async (ctx) => {
    const adapter = new OpenCodeAdapter();
    const p = await adapter.probe();
    if (!p.available) ctx.skip(`opencode is not installed here: ${p.detail ?? "not found"}`);
    const sessions = adapter.listSessions(process.cwd());
    if (sessions.length === 0) ctx.skip("no OpenCode sessions exist on this profile; nothing to resume");
    const id = sessions[0]!.id;
    const spec = adapter.resumeExec({ sessionRef: id, continuation: "contract check", workspace: process.cwd() });
    expect(spec.argv).toContain("--session");
    expect(spec.argv[spec.argv.indexOf("--session") + 1]).toBe(id);
    expect(spec.argv).not.toContain("--continue");
    expect(spec.argv).not.toContain("latest");
  });
});
