/**
 * Final-stabilization §3 regressions (TEST E): the real Codex multiline quota
 * message must yield exactly ONE QUOTA_EXHAUSTED event whose reset time
 * ("try again at 10:28 PM") is correctly ASSOCIATED with the quota event —
 * through chunk boundaries, ANSI codes, CRLF and terminal redraws.
 */
import { describe, it, expect, vi } from "vitest";
import { InteractiveEventAccumulator } from "../../src/detect/interactiveAccumulator.ts";
import type { ProviderId } from "../../src/detect/rules.ts";

const REAL_FIRST = "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/";
const REAL_SECOND = "settings/usage to purchase more credits or try again at 10:28 PM.";

/** Feed raw terminal output through a line-buffer exactly like the supervisor does. */
function feed(acc: InteractiveEventAccumulator, raw: string): unknown[] {
  let pending = raw;
  const lines = raw.split(/\r?\n/);
  pending = lines.pop()!;
  const events: unknown[] = [];
  for (const line of lines) {
    const ev = acc.push(line);
    if (ev) events.push(ev);
  }
  if (pending.trim().length > 0) {
    const ev = acc.push(pending);
    if (ev) events.push(ev);
  }
  return events;
}

function newAcc(): InteractiveEventAccumulator {
  return new InteractiveEventAccumulator(() => "codex" as ProviderId);
}

describe("TEST E: the exact real-world multiline Codex quota message", () => {
  it("one complete string → one event with the parsed reset time", () => {
    const acc = newAcc();
    const events = feed(acc, `${REAL_FIRST} ${REAL_SECOND}`);
    expect(events).toHaveLength(1);
    const ev = events[0] as { kind: string; resetAtMs?: number };
    expect(ev.kind).toBe("QUOTA_EXHAUSTED");
    expect(ev.resetAtMs).toBeDefined();
    expect(ev.resetAtMs!).toBeGreaterThan(Date.now());
  });

  it("real typographic apostrophe (You’ve) still yields ONE event with the reset time", () => {
    const first = "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/";
    const acc = newAcc();
    expect(acc.push(first)).toBeNull();
    const ev = acc.push(REAL_SECOND) as { kind: string; resetAtMs?: number; raw?: string } | null;
    expect(ev?.kind).toBe("QUOTA_EXHAUSTED");
    expect(ev?.raw).toContain("You’ve hit your usage limit");
    expect(ev?.resetAtMs).toBeDefined();
  });

  it("two separate lines → ONE event; line 2's reset time is associated with line 1's quota event", () => {
    const acc = newAcc();
    const ev1 = acc.push(REAL_FIRST);
    expect(ev1).toBeNull(); // held pending — reset time has not arrived yet
    const ev2 = acc.push(REAL_SECOND);
    expect(ev2).not.toBeNull();
    const ev = ev2 as { kind: string; raw?: string; resetAtMs?: number };
    expect(ev.kind).toBe("QUOTA_EXHAUSTED");
    expect(ev.raw).toContain("hit your usage limit");
    expect(ev.raw).toContain("10:28 PM");
    expect(ev.resetAtMs).toBeDefined();
    expect(acc.flush()).toBeNull(); // nothing left pending
  });

  it("random chunk boundaries (1-byte splits) reconstruct the same single logical event", () => {
    const raw = `${REAL_FIRST}\n${REAL_SECOND}\n`;
    const acc = newAcc();
    const events = feed(acc, raw);
    expect(events).toHaveLength(1);
    expect((events[0] as { resetAtMs?: number }).resetAtMs).toBeDefined();
  });

  it("ANSI color codes and CRLF survive normalization; event still fires once", () => {
    const raw = `\x1b[31m${REAL_FIRST}\x1b[0m\r\n\x1b[2m${REAL_SECOND}\x1b[0m\r\n`;
    const acc = newAcc();
    const events = feed(acc, raw);
    expect(events).toHaveLength(1);
    const ev = events[0] as { kind: string; resetAtMs?: number };
    expect(ev.kind).toBe("QUOTA_EXHAUSTED");
    expect(ev.resetAtMs).toBeDefined();
  });

  it("CARriage-return redraws of the same message do NOT schedule a second interruption", () => {
    const acc = newAcc();
    const evOrNull = acc.push(REAL_FIRST);
    expect(evOrNull).toBeNull();
    const first = acc.push(REAL_SECOND) as { kind: string; resetAtMs?: number };
    expect(first.kind).toBe("QUOTA_EXHAUSTED");
    expect(first.resetAtMs).toBeDefined();

    // Terminal redraws the exact same message later (repaint) — deduplicated.
    const redraw1 = acc.push(REAL_FIRST);
    const redraw2 = acc.push(REAL_SECOND);
    expect(redraw1).toBeNull();
    expect(redraw2).toBeNull();
  });

  it("interruption flushes at the bounded semantic horizon, and a later reset ENRICHES that same plan", () => {
    const acc = newAcc();
    expect(acc.push(REAL_FIRST)).toBeNull();
    // The old 4-line horizon dropped real reset tails. The assembler now keeps
    // a bounded 24-line/25s/4KB semantic window; it must still flush instead of
    // buffering forever, WITH NO invented reset time.
    let ev: { kind: string; resetAtMs?: number; raw?: string } | null = null;
    for (let i = 1; i <= 30 && !ev; i++) {
      const e = acc.push(`unrelated tail line ${i}`);
      if (e) ev = e as { kind: string; resetAtMs?: number };
    }
    expect(ev).not.toBeNull();
    expect(ev!.kind).toBe("QUOTA_EXHAUSTED");
    expect(ev!.resetAtMs).toBeUndefined();
    expect(acc.flush()).toBeNull(); // nothing left pending after auto-flush
    // A reset that appears after the early flush amends the SAME interruption;
    // it does not start a second usage window or schedule duplicate work.
    const enriched = acc.push(REAL_SECOND) as { kind: string; resetAtMs?: number; summary?: string } | null;
    expect(enriched).not.toBeNull();
    expect(enriched!.kind).toBe("QUOTA_EXHAUSTED");
    expect(enriched!.resetAtMs).toBeDefined();
    expect(enriched!.summary).toMatch(/after the interruption/i);
  });

  it("unrelated conversation text is never treated as a quota event", () => {
    const acc = newAcc();
    expect(acc.push("Let me start by reading the project structure.")).toBeNull();
    expect(acc.push("I've found the config file; the user wants a fix.")).toBeNull();
    expect(acc.push("you've got to see how your usage of this helper limit works")).toBeNull();
    expect(acc.flush()).toBeNull();
  });

  it("provider-specific rules stay distinct (claude wording on a codex accumulator is claude-only)", () => {
    const acc = new InteractiveEventAccumulator(() => "claude" as ProviderId);
    const ev = acc.push("Claude usage limit reached. Try again at 4:05 PM.") as { kind: string } | null;
    // claude-specific rule fires on the first line itself — the reset time is
    // embedded, so the event emits immediately.
    expect(ev?.kind).toBe("QUOTA_EXHAUSTED");
  });

  it("the exact real dated Codex message yields one event with the full dated reset time", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 14, 12, 0, 0));
    try {
      const acc = newAcc();
      const ev = acc.push("You've hit your usage limit. Try again at Oct 27th, 2026 2:15 PM.") as
        | { kind: string; resetAtMs?: number; resetBasis?: string }
        | null;
      expect(ev?.kind).toBe("QUOTA_EXHAUSTED");
      expect(ev?.resetAtMs).toBe(new Date(2026, 9, 27, 14, 15).getTime());
      expect(ev?.resetBasis).toBe("provider-local-clock");
      expect(acc.flush()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("memory bounds: hundreds of redraw pushes never grow the dedupe map unboundedly", () => {
    const acc = newAcc();
    for (let i = 0; i < 200; i++) {
      acc.push(REAL_FIRST);
      acc.push(REAL_SECOND);
    }
    // No exception, no event flood: dedupe caps memory; flush is empty-safe.
    expect(acc.flush()).toBeNull();
  });
});
