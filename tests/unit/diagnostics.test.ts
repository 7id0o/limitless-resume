import { describe, expect, it } from "vitest";
import { buildSupportBundle, sanitizeDiagnosticText, type DiagnosticSession } from "../../src/ui/diagnostics.ts";

const session: DiagnosticSession = {
  id: "33ab454a-2403-42f7-a0c2-c9aac7ac02ec",
  provider: "codex",
  displayName: "OpenAI Codex CLI",
  state: "WAITING_FOR_RESET",
  stateReason: "quota reached in C:\\Users\\example\\SecretProject; reset 19:45",
  lastError: "Bearer sk-abcdefghijklmnopqrstuvwxyz123456 rejected",
  workspace: "C:\\Users\\example\\SecretProject",
  sessionRef: "01a1fd2e-7cac-7772-b677-98e2d065e538",
  createdAtMs: 1_700_000_000_000,
  updatedAtMs: 1_700_000_100_000,
  resetAtMs: 1_700_000_200_000,
  resetBasis: "provider-local-clock",
  nextWakeAtMs: 1_700_000_300_000,
  budgetExpiresAtMs: 1_700_003_000_000,
  resumeCount: 1,
  retryCount: 0,
  usageWindow: 1,
  status: {
    agentRunning: false,
    recoveryArmed: true,
    needsUser: false,
    readiness: "armed",
    budgetCoverage: "covered",
  },
};

describe("sanitized support bundle", () => {
  it("removes workspace paths, secret shapes and provider argv", () => {
    const bundle = buildSupportBundle({
      generatedAtMs: 1_700_000_400_000,
      version: "1.0.0-rc.1",
      daemonPid: 1234,
      daemonRunning: true,
      platform: "win32",
      arch: "x64",
      nodeVersion: "22.19.0",
      uptimeSeconds: 42.6,
      profile: "default",
      database: { ok: true, detail: "sqlite responsive in C:\\Users\\example\\SecretProject" },
      supervision: { autoResume: true, manualOnly: false, dryRun: false },
      sessions: [session],
      activity: [{
        atMs: 1_700_000_350_000,
        actor: "supervisor",
        action: "state",
        detail: "session=33ab454a WAITING_FOR_RESET in C:\\Users\\example\\SecretProject token=super-secret-value",
      }],
    });
    const json = JSON.stringify(bundle);
    expect(json).not.toContain("SecretProject");
    expect(json).not.toContain("C:\\\\");
    expect(json).not.toContain("sk-abc");
    expect(json).not.toContain("super-secret-value");
    expect(json).not.toContain("01a1fd2e-7cac-7772-b677-98e2d065e538");
    for (const forbidden of ["workspace", "adapterArgs", "taskPrompt", "masterArgv", "logPath"]) {
      expect(json).not.toContain(`"${forbidden}"`);
    }
    expect(bundle.sessions[0]).toMatchObject({
      idPrefix: "33ab454a",
      provider: "codex",
      hasSessionRef: true,
      recoveryArmed: true,
      budgetCoverage: "covered",
    });
    expect(bundle.counts).toMatchObject({ total: 1, active: 1, scheduled: 1, needsUser: 0 });
  });

  it("keeps non-sensitive text diagnosable", () => {
    expect(sanitizeDiagnosticText("quota reset at 19:45; retry 2 of 3")).toBe("quota reset at 19:45; retry 2 of 3");
    expect(sanitizeDiagnosticText("failed under /home/alice/project while writing")).toBe("failed under <path> while writing");
  });

  it("caps exported collections without mutating input order", () => {
    const many = Array.from({ length: 300 }, (_, i) => ({
      ...session,
      id: `session-${String(i).padStart(4, "0")}`,
      updatedAtMs: session.updatedAtMs! + i,
    }));
    const bundle = buildSupportBundle({
      generatedAtMs: 1,
      version: "1.0.0-rc.1",
      platform: "win32",
      arch: "x64",
      nodeVersion: "22.19.0",
      uptimeSeconds: 1,
      profile: "default",
      database: { ok: true, detail: "ok" },
      supervision: { autoResume: false, manualOnly: false, dryRun: false },
      sessions: many,
      activity: [],
    });
    expect(bundle.sessions).toHaveLength(250);
    expect(bundle.sessions[0]!.idPrefix).toBe("session-"); // newest first; ids share the prefix
    expect(bundle.counts.total).toBe(300);
  });
});
