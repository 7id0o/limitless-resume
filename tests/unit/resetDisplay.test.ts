/**
 * Terminal reset display (window title, parked countdown line, `status
 * --watch` rows). Formatting is local-timezone sensitive, so assertions stick
 * to durations, states, and ISO timestamps.
 */
import { describe, it, expect } from "vitest";
import {
  sessionTitle,
  parkedLine,
  watchRow,
  statusBlock,
  startResetTicker,
  formatClock,
} from "../../src/cli/resetDisplay.ts";
import type { SessionRecord } from "../../src/core/types.ts";

const NOW = Date.UTC(2026, 10, 8, 12, 0, 0);

function rec(over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: "81f33c5f-67af-4cea-9081-39999cd85695",
    provider: "codex",
    providerVersion: "0.163.0",
    displayName: "Codex",
    workspace: "C:\\work",
    resumeCount: 0,
    state: "WAITING_FOR_RESET",
    retryCount: 0,
    usageWindow: 1,
    createdAtMs: NOW - 60_000,
    updatedAtMs: NOW,
    ...over,
  };
}

describe("formatClock", () => {
  it("renders a fixed-width local 24h clock", () => {
    expect(formatClock(NOW)).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(formatClock(Date.UTC(2026, 10, 8, 1, 2, 3))).toMatch(/^\d{2}:\d{2}:\d{2}$/);
  });
});

describe("sessionTitle", () => {
  const clock = formatClock(NOW);

  it("leads with the live clock and shows reset clock + wake countdown", () => {
    const title = sessionTitle(rec({ nextWakeAtMs: NOW + 42 * 60_000 }), NOW);
    expect(title).toContain(`limitless — ${clock} · reset pending`);
    expect(title).toContain("resume in 42m");
  });

  it("reports due-now when the wake time has passed", () => {
    expect(sessionTitle(rec({ nextWakeAtMs: NOW - 5_000 }), NOW)).toContain("resume due now");
  });

  it("shows running/resume count and terminal states", () => {
    expect(sessionTitle(rec({ state: "RUNNING", resumeCount: 2 }), NOW)).toBe(`limitless — ${clock} · running · 2 resumes`);
    expect(sessionTitle(rec({ state: "RUNNING", resumeCount: 1 }), NOW)).toBe(`limitless — ${clock} · running · 1 resume`);
    expect(sessionTitle(rec({ state: "WAITING_FOR_USER" }), NOW)).toBe(`limitless — ${clock} · waiting for you`);
    expect(sessionTitle(rec({ state: "FAILED" }), NOW)).toBe(`limitless — ${clock} · failed`);
  });

  it("never copies stateReason or error text into the title", () => {
    const title = sessionTitle(rec({ state: "PAUSED", stateReason: "token sk-secret" }), NOW);
    expect(title).toBe(`limitless — ${clock} · paused`);
  });
});

describe("parkedLine", () => {
  it("renders the live clock, quota countdown, and retry count", () => {
    const line = parkedLine(
      rec({ resetAtMs: NOW - 10 * 60_000, nextWakeAtMs: NOW + 42 * 60_000, retryCount: 2 }),
      NOW,
    );
    expect(line.startsWith(`${formatClock(NOW)} · `)).toBe(true);
    expect(line).toContain("waiting for quota reset");
    expect(line).toContain("(in 42m)");
    expect(line).toContain("2 retries");
  });

  it("explains user-action waits and pauses", () => {
    expect(parkedLine(rec({ state: "WAITING_FOR_USER", stateReason: "auth required" }), NOW)).toContain("auth required");
    expect(parkedLine(rec({ state: "PAUSED" }), NOW)).toContain("limitless resume 81f33c5f");
  });
});

describe("statusBlock", () => {
  it("adds local clock and countdown next to the ISO reset/wake times", () => {
    const block = statusBlock(
      rec({
        resetAtMs: NOW + 30 * 60_000,
        resetBasis: "iso-8601",
        nextWakeAtMs: NOW + 31 * 60_000,
      }),
      NOW,
    );
    expect(block).toContain(new Date(NOW + 30 * 60_000).toISOString());
    expect(block).toContain("(iso-8601)");
    expect(block).toContain("in 30m");
    expect(block).toContain(new Date(NOW + 31 * 60_000).toISOString());
    expect(block).toContain("in 31m");
  });

  it("marks a passed wake as overdue instead of negative time", () => {
    const block = statusBlock(rec({ nextWakeAtMs: NOW - 90_000 }), NOW);
    expect(block).toContain("due now");
    expect(block).toContain("overdue");
    expect(block).not.toContain("in -");
  });

  it("keeps the existing status fields", () => {
    const block = statusBlock(rec({ sessionRef: "01a1b4ff", resumeOpId: "op-1", resumeOpState: "confirmed" }), NOW);
    expect(block).toContain("provider:    Codex (codex 0.163.0)");
    expect(block).toContain("session ref: 01a1b4ff");
    expect(block).toContain("resume op:   op-1 (confirmed)");
  });
});

describe("watchRow", () => {
  it("fits one session on one line", () => {
    const row = watchRow(rec({ nextWakeAtMs: NOW + 42 * 60_000 }), NOW);
    expect(row).toContain("81f33c5f");
    expect(row).toContain("WAITING_FOR_RESET");
    expect(row).toContain("resume");
    expect(row).toContain("in 42m");
    expect(row).not.toContain("\n");
  });
});

describe("startResetTicker", () => {
  it("draws immediately when parked and clears the line on stop/attach", () => {
    const chunks: string[] = [];
    const out = { write: (s: string) => { chunks.push(s); return true; } } as unknown as NodeJS.WritableStream;
    const ticker = startResetTicker(
      () => rec({ nextWakeAtMs: Date.now() + 60_000 }),
      { out, intervalMs: 60_000, startAttached: false },
    );
    expect(chunks.join("")).toContain("waiting for quota reset");
    ticker.setAttached(true);
    expect(chunks[chunks.length - 1]).toBe("\r\x1b[K");
    ticker.stop();
  });

  it("starts the parked line on a fresh row after the TUI exits", () => {
    const chunks: string[] = [];
    const out = { write: (s: string) => { chunks.push(s); return true; } } as unknown as NodeJS.WritableStream;
    const ticker = startResetTicker(
      () => rec({ nextWakeAtMs: Date.now() + 60_000 }),
      { out, intervalMs: 60_000, title: false, startAttached: true },
    );
    ticker.setAttached(false);
    expect(chunks[0]).toBe("\n");
    expect(chunks.join("")).toContain("waiting for quota reset");
    ticker.stop();
  });
});
