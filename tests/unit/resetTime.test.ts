import { describe, it, expect } from "vitest";
import { parseResetTime, formatDuration, formatIso } from "../../src/time/resetTime.ts";

// Fixed reference: Wednesday 2026-10-14 10:00:00 UTC == 06:00 New York (EDT) == 12:00 Berlin (CEST)
const NOW = Date.parse("2026-10-14T10:00:00Z");

describe("reset-time parser", () => {
  it("parses ISO 8601 UTC", () => {
    const r = parseResetTime("Usage limit reached. Try again after 2026-10-14T16:30:00Z", NOW);
    expect(r.atMs).toBe(Date.parse("2026-10-14T16:30:00Z"));
    expect(r.basis).toBe("iso-8601");
  });

  it("parses ISO 8601 with offset", () => {
    const r = parseResetTime("resets at 2026-10-14T18:30:00+02:00", NOW);
    expect(r.atMs).toBe(Date.parse("2026-10-14T16:30:00Z"));
  });

  it("parses relative delays", () => {
    const r = parseResetTime("Try again in 42 minutes", NOW);
    expect(r.atMs).toBe(NOW + 42 * 60_000);
    const r2 = parseResetTime("retry after 1h30m", NOW);
    expect(r2.atMs).toBe(NOW + 90 * 60_000);
  });

  it("parses Retry-After header seconds", () => {
    const r = parseResetTime("", NOW, { retryAfterSeconds: 30 });
    expect(r.atMs).toBe(NOW + 30_000);
    expect(r.basis).toBe("retry-after-header");
  });

  it("wall-clock '4:30 PM' resolves the next future occurrence", () => {
    // In a UTC+0 environment (test runner), 4:30 PM local = 16:30 local.
    const r = parseResetTime("Usage limit reached. Try again at 4:30 PM.", NOW, { wallClockAssumesLocal: true });
    expect(r.atMs).toBeGreaterThan(NOW);
    expect(r.basis).toBe("provider-local-clock");
    expect(r.assumption).toMatch(/timezone/);
  });

  it("wall-clock '16:05' (24h form) resolves future local", () => {
    const r = parseResetTime("limit will reset at 16:05", NOW, { wallClockAssumesLocal: true });
    expect(r.atMs).toBeGreaterThan(NOW);
  });

  it("wall-clock in the current minute is not bumped by an hour", () => {
    // Providers print minute precision: "try again at 4:46PM" seen at 16:46:05
    // means now-ish, not 17:46 (regression: DST-overlap heuristic misfired).
    const now = new Date(2026, 9, 14, 16, 46, 5).getTime();
    const r = parseResetTime("visit ... or try again at 4:46PM.", now, { wallClockAssumesLocal: true });
    expect(r.atMs).toBe(new Date(2026, 9, 14, 16, 46, 0).getTime());
    expect(r.atMs!).toBeGreaterThanOrEqual(now - 60_000);
  });

  it("parses dated Codex reset 'Oct 27th, 2026 2:15 PM' in local time", () => {
    const r = parseResetTime(
      "You've hit your usage limit. Try again at Oct 27th, 2026 2:15 PM.",
      NOW,
      { wallClockAssumesLocal: true }
    );
    expect(r.atMs).toBeDefined();
    expect(r.basis).toBe("provider-local-clock");
    expect(r.matched).toContain("Oct 27th, 2026");
    expect(r.assumption).toMatch(/local timezone/);
    const d = new Date(r.atMs!);
    expect(d.getFullYear()).toBe(2026);
    expect(d.getMonth()).toBe(9);
    expect(d.getDate()).toBe(27);
    expect(d.getHours()).toBe(14);
    expect(d.getMinutes()).toBe(15);
  });

  it("parses dated reset with a full month and 'at' before the time", () => {
    const r = parseResetTime("Try again at October 27, 2026 at 2:15 PM.", NOW, { wallClockAssumesLocal: true });
    const d = new Date(r.atMs!);
    expect([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()])
      .toEqual([2026, 9, 27, 14, 15]);
  });

  it("does not invent times when none present", () => {
    const r = parseResetTime("Usage limit reached.", NOW);
    expect(r.atMs).toBeUndefined();
    expect(r.assumption).toMatch(/no reliable reset time/);
  });

  it("rejects implausible far-future ISO dates", () => {
    const r = parseResetTime("resets at 2035-01-01T00:00:00Z", NOW);
    expect(r.atMs).toBeUndefined();
  });
});

describe("formatting", () => {
  it("formatDuration", () => {
    expect(formatDuration(45_000)).toBe("45s");
    expect(formatDuration(120_000)).toBe("2m");
    expect(formatDuration(90 * 60_000)).toBe("1h 30m");
    expect(formatDuration(3 * 24 * 60 * 60_000)).toBe("3d");
  });
  it("formatIso stable UTC", () => {
    expect(formatIso(NOW)).toBe("2026-10-14T10:00:00Z");
  });
});
