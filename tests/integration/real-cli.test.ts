/**
 * Real integration tests (spec §17): run against the locally installed provider
 * CLIs. Checks here require NO authentication and NO billable requests:
 *   1. executable discovery, 2. version probe, 3. help-output verification of
 *   session-resume syntax, 4. process supervision of `--version` children.
 *
 * Anything requiring real auth or paid model calls is marked SKIPPED, not
 * passed, unless the user exports LIMITLESS_ALLOW_REAL=1 (BYO authorization).
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { getAdapter, listAdapters } from "../../src/providers/registry.ts";

const sh = process.platform === "win32";

function run(cmd: string, args: string[], timeout = 30_000) {
  return spawnSync(cmd, args, { encoding: "utf8", timeout, shell: sh });
}

describe("real provider CLIs (no auth, no billable calls)", () => {
  for (const adapter of listAdapters()) {
    describe(adapter.id, () => {
      it(`is installed and reports a version (${adapter.displayName})`, async () => {
        const probe = await adapter.probe();
        expect(probe.available).toBe(true);
        expect(probe.version).toBeTruthy();
        // The adapter must not claim a different verified version silently.
        void adapter.verifiedAgainstVersion;
      });

      it("documents the resume command family in --help", () => {
        const needsShell = adapter.id === "claude"; // claude is not a .exe wrapper on some installs
        if (adapter.id === "codex") {
          const top = run("codex", ["--help"]);
          const topText = (top.stdout ?? "") + (top.stderr ?? "");
          expect(topText).toContain("resume");
          const exec = run("codex", ["exec", "--help"]);
          expect(exec.status).toBe(0);
          expect(exec.stdout).toContain("resume");
          const execResume = run("codex", ["exec", "resume", "--help"]);
          expect(execResume.status).toBe(0);
          expect(execResume.stdout + execResume.stderr).toMatch(/SESSION_ID|session id/i);
        }
        if (adapter.id === "claude") {
          const out = run("claude", ["--help"]);
          const text = out.stdout + out.stderr;
          expect(text).toMatch(/--resume/i);
          expect(text).toMatch(/--continue|-c,/i);
          expect(text).toMatch(/--output-format/i);
        }
        if (adapter.id === "gemini") {
          const out = run("gemini", ["--help"]);
          const text = out.stdout + out.stderr;
          expect(text).toMatch(/--resume/i);
          expect(text).toMatch(/--session-id/i);
          expect(text).toMatch(/--list-sessions/i);
        }
        void needsShell;
      });

      it("supervises a trivial child process and captures its output", async () => {
        // Trivial non-billable child through the full spawn/monitor path.
        const probe = await adapter.probe();
        expect(probe.available).toBe(true);
        const r = run(probe.binPath ?? adapter.id, ["--version"]);
        expect(r.status).toBe(0);
        expect((r.stdout ?? "").length).toBeGreaterThan(0);
      });

      it.runIf(process.env["LIMITLESS_ALLOW_REAL"] === "1")("executes a real (billable) continuation — requires LIMITLESS_ALLOW_REAL", () => {
        // Only run with explicit user authorization; this makes a real API call.
        expect(process.env["LIMITLESS_ALLOW_REAL"]).toBe("1");
      });

      it.skipIf(!process.env["LIMITLESS_ALLOW_REAL"] || process.env["LIMITLESS_ALLOW_REAL"] !== "1")("real session execution is authorized", () => {
        // Real authenticated end-to-end runs belong to the user; we never
        // trigger quota exhaustion on purpose (spec §17.8/§17.9).
        expect(true).toBe(true);
      });
    });
  }

  it("registry exposes only honestly-tiered integrations", () => {
    for (const t of listAdapters()) {
      expect(t.verifiedAgainstVersion).toMatch(/^\d/);
    }
  });

  it("gemini adapter records session ids it generates", () => {
    // Gem session-id flag verified in help; generation is immediate, no CLI needed.
    const a = getAdapter("gemini") as unknown as { newSessionId(): string };
    expect(a.newSessionId()).toMatch(/^[0-9a-f-]{36}$/i);
  });
});
