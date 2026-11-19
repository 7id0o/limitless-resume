/**
 * Real-world terminal regressions for the screenshot failures.
 *
 * The chunks below model Windows ConPTY repaint traffic: clear-screen, cursor
 * addressing, erase-line, CRLF, a repeated quota header, and the reset line
 * arriving several screen rows later. They are fed through the same
 * InteractiveEventAccumulator the supervisor uses.
 */
import { describe, it, expect, vi } from "vitest";
import { InteractiveEventAccumulator } from "../../src/detect/interactiveAccumulator.ts";
import type { ProviderId } from "../../src/detect/rules.ts";

const HEADER = "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro),";
const SECOND = "visit https://chatgpt.com/codex/settings/usage to purchase more credits";
const RESET = "or try again at 10:28 PM.";

function acc(): InteractiveEventAccumulator {
  return new InteractiveEventAccumulator(() => "codex" as ProviderId);
}

function screenChunks(rows: string[]): string[] {
  const out = ["\x1b[2J\x1b[H"];
  rows.forEach((text, i) => {
    out.push(`\x1b[${i + 1};1H\x1b[2K${text}\r\n`);
  });
  return out;
}

describe("authentic Windows ConPTY quota assembly", () => {
  it("TEST 1 — fragmented multiline quota message yields exactly one event with its later reset", () => {
    const a = acc();
    const chunks = screenChunks([
      "\x1b[32m╭──────────────────────────────────────────────╮\x1b[0m",
      `\x1b[31m│ ${HEADER}`,
      `\x1b[31m│ ${SECOND}`,
      "\x1b[2m│ (Ctrl+C to cancel)\x1b[0m",
      "\x1b[2m│ model: gpt-5.2-codex   workspace: C:\\work\\api\x1b[0m",
      "\x1b[2m│ tokens used this turn: 18,402\x1b[0m",
      `\x1b[1m│ ${RESET}\x1b[0m`,
      "\x1b[32m╰──────────────────────────────────────────────╯\x1b[0m",
    ]);
    const events = chunks.map(c => a.push(c)).filter(Boolean) as Array<{
      kind: string; resetAtMs?: number; resetBasis?: string; raw?: string;
    }>;
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe("QUOTA_EXHAUSTED");
    expect(events[0]!.resetAtMs).toBeDefined();
    expect(events[0]!.resetBasis).toBe("provider-local-clock");
    expect(events[0]!.raw).toContain("10:28 PM");
  });

  it("TEST 2 — repeated quota-header redraws preserve the pending event and create one window", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 19, 13, 0, 0));
    try {
      const a = acc();
      // Six redraws of the same header at different cursor positions. The old
      // accumulator called startPending() for each and lost the earlier tail.
      for (let i = 0; i < 6; i++) {
        expect(a.push(`\x1b[${2 + i};1H${HEADER}`)).toBeNull();
        expect(a.push(`\x1b[${2 + i};2H${SECOND}`)).toBeNull();
      }
      // The reset appears after unrelated status rows and another header repaint.
      expect(a.push("\x1b[9;1Hstatus: waiting for capacity\r\n")).toBeNull();
      expect(a.push(`\x1b[10;1H${HEADER}`)).toBeNull();
      const events: Array<{ kind: string; resetAtMs?: number }> = [];
      const ev = a.push(`\x1b[11;1H${RESET}\r\n`);
      if (ev) events.push(ev as { kind: string; resetAtMs?: number });
      expect(events).toHaveLength(1);
      expect(events[0]!.kind).toBe("QUOTA_EXHAUSTED");
      expect(events[0]!.resetAtMs).toBe(new Date(2026, 10, 19, 22, 28).getTime());
      expect(a.flush()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("TEST 3b — a concrete no-reset quota is auto-recovery grade, not requiresReset", () => {
    const a = acc();
    expect(a.push(HEADER)).toBeNull();
    const ev = a.flush() as { kind: string; resetAtMs?: number; requiresReset?: boolean; summary?: string } | null;
    expect(ev).not.toBeNull();
    expect(ev!.kind).toBe("QUOTA_EXHAUSTED");
    expect(ev!.resetAtMs).toBeUndefined();
    expect(ev!.requiresReset).toBe(false);
    expect(ev!.summary).toMatch(/no reset time observed/i);
  });

  it("TEST 3c — a reset arriving after an early flush amends the SAME event", () => {
    const a = acc();
    expect(a.push(HEADER)).toBeNull();
    const first = a.flush() as { kind: string; resetAtMs?: number } | null;
    expect(first?.resetAtMs).toBeUndefined();
    const amended = a.push(RESET) as { kind: string; resetAtMs?: number; summary?: string } | null;
    expect(amended).not.toBeNull();
    expect(amended!.kind).toBe("QUOTA_EXHAUSTED");
    expect(amended!.resetAtMs).toBeDefined();
    expect(amended!.summary).toMatch(/after the interruption/i);
  });

  it("does NOT treat source code, diffs, or quoted documentation as quota exhaustion", () => {
    const a = acc();
    const lookalikes = [
      'const message = "You\'ve hit your usage limit. Upgrade to Pro.";',
      "+ You've hit your usage limit. Upgrade to Pro.",
      "  // Claude usage limit reached. Try again at 4:05 PM.",
      'The provider docs say: "You’ve hit your usage limit" — handle it.',
      "```text",
      "You've hit your usage limit",
      "```",
      'expect(output).toContain("usage limit reached");',
    ];
    for (const line of lookalikes) expect(a.push(line)).toBeNull();
    expect(a.flush()).toBeNull();
  });

  it("an unterminated code fence cannot mute a later real quota forever", () => {
    const a = acc();
    expect(a.push("```text")).toBeNull();
    for (let i = 0; i < 61; i++) expect(a.push(`code line ${i}`)).toBeNull();
    expect(a.push(HEADER)).toBeNull();
    const ev = a.flush() as { kind: string } | null;
    expect(ev?.kind).toBe("QUOTA_EXHAUSTED");
  });

  it("still detects an unquoted provider banner after quoted code on the same screen", () => {
    const a = acc();
    expect(a.push('const docs = "You\'ve hit your usage limit";')).toBeNull();
    expect(a.push(HEADER)).toBeNull();
    const ev = a.push(RESET) as { kind: string; resetAtMs?: number } | null;
    expect(ev?.kind).toBe("QUOTA_EXHAUSTED");
    expect(ev?.resetAtMs).toBeDefined();
  });
});
