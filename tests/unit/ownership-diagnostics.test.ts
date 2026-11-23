import { describe, expect, it } from "vitest";
import { splitOwnershipDiagnostics, type OwnershipDiagnosticRow } from "../../src/cli/ownershipDiagnostics.ts";
import type { SessionState } from "../../src/core/types.ts";

const row = (sessionId: string, verdict: OwnershipDiagnosticRow["verdict"]): OwnershipDiagnosticRow => ({
  sessionId,
  verdict,
  pid: 4242,
  host: "test-host",
  heartbeatAtMs: 1,
});

describe("doctor ownership diagnostics", () => {
  it("treats dead owners on terminal sessions as historical, not actionable", () => {
    const states = new Map<string, SessionState>([
      ["cancelled", "CANCELLED"],
      ["completed", "COMPLETED"],
      ["failed", "FAILED"],
      ["waiting", "WAITING_FOR_RESET"],
    ]);
    const split = splitOwnershipDiagnostics(
      [
        row("cancelled", "owner-dead"),
        row("completed", "owner-dead-same-pid"),
        row("failed", "owner-dead"),
        row("waiting", "owner-dead"),
      ],
      states
    );
    expect(split.historicalDead.map(r => r.sessionId)).toEqual(["cancelled", "completed", "failed"]);
    expect(split.actionableDead.map(r => r.sessionId)).toEqual(["waiting"]);
  });

  it("treats a live-but-stale terminal owner as historical and keeps unfinished sessions actionable", () => {
    const states = new Map<string, SessionState>([
      ["cancelled", "CANCELLED"],
      ["running", "RUNNING"],
    ]);
    const split = splitOwnershipDiagnostics(
      [row("cancelled", "owner-alive-stale"), row("running", "owner-alive-stale")],
      states
    );
    expect(split.historicalLive.map(r => r.sessionId)).toEqual(["cancelled"]);
    expect(split.actionableLive.map(r => r.sessionId)).toEqual(["running"]);
  });

  it("keeps unknown sessions actionable so missing state cannot hide an orphan", () => {
    const split = splitOwnershipDiagnostics([row("missing", "owner-dead")], new Map());
    expect(split.actionableDead.map(r => r.sessionId)).toEqual(["missing"]);
    expect(split.historicalDead).toEqual([]);
  });
});
