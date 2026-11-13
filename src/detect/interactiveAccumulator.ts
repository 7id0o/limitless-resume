import type { ClassifiedEvent, ResetBasis } from "../core/types.ts";
import { RULESET_VERSION, type ProviderId } from "./rules.ts";
import { classifyInteractive } from "./classifier.ts";
import { parseResetTime } from "../time/resetTime.ts";

/**
 * Interactive terminal event accumulator (final stabilization §3).
 *
 * Real Codex / Claude / Gemini TUIs print interruption messages across
 * multiple physical lines, chunks, ANSI- colored redraws and CRLF breaks:
 *
 *   You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro),
 *   visit https://chatgpt.com/codex/settings/usage to purchase more credits
 *   or try again at 10:28 PM.
 *
 * Classifying each line in isolation detects the quota exhaustion but misses
 * the reset time (it sits on a LATER line). This accumulator:
 *   - reassembles text split across output chunks (line-buffered upstream);
 *   - holds one PENDING interruption and associates a later line's reset time
 *     with that SAME logical event (bounded horizon — no unbounded buffering);
 *   - strips ANSI/OSC terminal formatting and survives \r redraws;
 *   - dedupes terminal redraws/srollbacks of the same message within a window
 *     so ONE interruption never schedules TWO recovery plans;
 *   - keeps providers distinct (rules are per-provider; no conflation);
 *   - bounds memory explicitly (chars + lines + visitor-budget caps).
 */

const MAX_PENDING_LINES = 4;      // reset-time association horizon (lines)
const MAX_PENDING_CHARS = 2000;   // hard memory bound for the pending tail
const MAX_RECENT_TEXTS = 24;      // dedupe window entries (bounded)
const DEDUPE_MS = 15_000;         // a redraw of the same text inside this window = duplicate

/** CSI + OSC sequences, split into manageable alternates. */
const ANSI_CSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const ANSI_OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_STRAY = /\x1b[@-Z\\-_]/g;

function stripAnsi(s: string): string {
  return s.replace(ANSI_CSI, "").replace(ANSI_OSC, "").replace(ANSI_STRAY, "");
}

/** Stable-enough redraw key: case/space-insensitive, punctuation-tolerant tail. */
function normalizeKey(s: string): string {
  return stripAnsi(s).replace(/[^A-Za-z0-9]+/g, " ").trim().toLowerCase();
}

/**
 * Identity for a live newline-less tail: ignores ANSI/OSC formatting, CR
 * rewrites and whitespace-only repaint differences. Lets the supervisor tell
 * an unchanged screen (safe to flush) apart from text that is still streaming
 * (must stay buffered so a reset time later in the same line is not orphaned).
 */
export function stableTailKey(partial: string): string {
  return stripAnsi(partial).replace(/\r/g, "").replace(/\s+/g, " ").trim();
}

interface PendingInterruption {
  provider: ProviderId;
  kind: ClassifiedEvent["kind"];
  confidence: number;
  lines: string[];
  chars: number;
  createdAt: number;
  /** Lines consumed since the interruption phrase (association horizon). */
  horizonLeft: number;
}

export class InteractiveEventAccumulator {
  private pending: PendingInterruption | undefined;
  private recent = new Map<string, number>(); // normalized text → first-seen ms
  private nowMs = (): number => Date.now();

  constructor(private providerId: () => ProviderId) {}

  /**
   * Feed one interleaved line; returns at most ONE ClassifiedEvent. Multiple
   * pushes of duplicate redraw text return null (single logical interruption).
   */
  push(line: string): ClassifiedEvent | null {
    const provider = this.providerId();
    const cleaned = stripAnsi(line).replace(/\r/g, "");
    if (cleaned.trim().length === 0) return null;

    const strong = classifyInteractive(provider, cleaned);
    if (strong && strong.kind !== "INFO") {
      const key = normalizeKey(cleaned);
      const seenAt = this.recent.get(key);
      const now = this.nowMs();
      if (seenAt !== undefined && now - seenAt < DEDUPE_MS && !this.pending) {
        // Redraw/repaint of an already-handled interruption: do not schedule again.
        this.recent.set(key, now); // keep the window fresh
        return null;
      }
      if (seenAt === undefined) this.remember(key, now);
      return this.startPending(provider, strong, cleaned);
    }

    // Non-interruption line: either part of a pending message (associate its
    // reset time with the SAME event) or plain conversation text (ignore).
    const p = this.pending;
    if (!p) return null;
    return this.continuePending(cleaned);
  }

  /** Finalize any pending buffered message (child exit / teardown / mode switch). */
  flush(): ClassifiedEvent | null {
    const p = this.pending;
    if (!p) return null;
    this.pending = undefined;
    return this.buildEvent(p);
  }

  /**
   * Live-tail hint for the supervisor: a newline-less screen fragment must be
   * fed early when a logical interruption is already open (full-screen TUIs can
   * leave its reset-time line unterminated until exit), or when the fragment
   * itself carries a strong interruption signal (a redraw that never produced
   * a single newline).
   */
  wantsEarlyFlush(partial: string): boolean {
    const cleaned = stripAnsi(partial).replace(/\r/g, "");
    if (cleaned.trim().length === 0) return false;
    if (this.pending) return true;
    const strong = classifyInteractive(this.providerId(), cleaned);
    return !!strong && strong.kind !== "INFO";
  }

  /* ---------- internals ---------- */

  private remember(key: string, now: number): void {
    this.recent.set(key, now);
    if (this.recent.size > MAX_RECENT_TEXTS) {
      const oldest = [...this.recent.entries()].sort((a, b) => a[1] - b[1]);
      for (const [k] of oldest.slice(0, this.recent.size - MAX_RECENT_TEXTS)) this.recent.delete(k);
    }
  }

  private startPending(provider: ProviderId, strong: ClassifiedEvent, cleaned: string): ClassifiedEvent | null {
    // An interruption phrase whose OWN line already carries a reset time
    // ("… limit reached · resets at 07:27 PM") emits immediately.
    const immediate = this.findReset([cleaned]);
    const merged: PendingInterruption = {
      provider,
      kind: strong.kind,
      confidence: strong.confidence,
      lines: [cleaned],
      chars: cleaned.length,
      createdAt: this.nowMs(),
      horizonLeft: MAX_PENDING_LINES,
    };
    if (immediate) {
      const ev = this.buildEvent(merged, immediate);
      this.pending = undefined;
      return ev;
    }
    this.pending = merged; // hold ONE logical event open for its reset-time tail
    return null;
  }

  private continuePending(cleaned: string): ClassifiedEvent | null {
    const p = this.pending!;
    // Identical redraw while pending: do not append a duplicate line, do not
    // reset the horizon (avoid never flushing on a redraw loop).
    if (p.lines.some(l => normalizeKey(l) === normalizeKey(cleaned))) {
      return null;
    }
    p.lines.push(cleaned);
    p.chars += cleaned.length;
    p.horizonLeft--;
    const reset = this.findReset(p.lines);
    if (reset) {
      this.pending = undefined;
      return this.buildEvent(p, reset);
    }
    if (p.horizonLeft <= 0 || p.chars >= MAX_PENDING_CHARS) {
      // Horizon consumed with no reset info — emit now so the supervisor can
      // apply its documented conservative fallback; do NOT hold state forever.
      this.pending = undefined;
      return this.buildEvent(p);
    }
    return null;
  }

  /** Reset-time association (§3): provider wall-clock semantics on the COMBINED text. */
  private findReset(lines: string[]): { atMs: number; basis: ResetBasis; matched: string } | undefined {
    const combined = lines.join(" ");
    const parsed = parseResetTime(combined, this.nowMs(), { wallClockAssumesLocal: true });
    if (parsed.atMs && parsed.atMs > this.nowMs() - 60_000) {
      return { atMs: parsed.atMs, basis: parsed.basis ?? "provider-local-clock", matched: parsed.matched ?? "" };
    }
    return undefined;
  }

  /** ONE logical event: kind + confidence from the interruption rule, raw = the reassembled tail. */
  private buildEvent(p: PendingInterruption, reset?: { atMs: number; basis: ResetBasis; matched: string }): ClassifiedEvent {
    const rawComplete = p.lines.join("\n");
    // Bounded diagnostic tail truly bounded: keep FIRST + LAST slice if huge.
    const raw = rawComplete.length > 1200
      ? `${rawComplete.slice(0, 600)}\n…\n${rawComplete.slice(-600)}`
      : rawComplete;
    const summary = reset
      ? `${p.kind.toLowerCase().replace(/_/g, " ")} (interactive multiline; resets ${reset.matched.trim()})`
      : `${p.kind.toLowerCase().replace(/_/g, " ")} (interactive multiline)`;
    return {
      kind: p.kind,
      confidence: p.confidence,
      source: "text",
      summary,
      raw,
      resetAtMs: reset?.atMs,
      resetBasis: reset?.basis,
      requiresReset: !reset,
      rulesetVersion: RULESET_VERSION,
    };
  }
}
