import type { ClassifiedEvent, ResetBasis } from "../core/types.ts";
import { RULESET_VERSION, type ProviderId } from "./rules.ts";
import { classifyInteractive, isSourceOrQuotedLimitText } from "./classifier.ts";
import { parseResetTime } from "../time/resetTime.ts";

/**
 * Interactive terminal event accumulator.
 *
 * Real Codex / Claude / Gemini TUIs print interruption messages across many
 * physical lines, chunks, ANSI-colored redraws, cursor-addressed screens and
 * CRLF breaks:
 *
 *   You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro),
 *   visit https://chatgpt.com/codex/settings/usage to purchase more credits
 *   or try again at 10:28 PM.
 *
 * The reset can arrive several screen lines AFTER the interruption phrase, and
 * the TUI can repaint its quota header repeatedly in between. This assembler:
 *   - holds ONE logical interruption (it never replaces it with a redraw);
 *   - associates a later reset line with that same event;
 *   - retains a bounded post-event window so a reset discovered after an early
 *     flush can ENRICH the existing plan instead of creating a second window;
 *   - strips ANSI/OSC formatting and survives CR rewrites;
 *   - dedupes repaints within an explicit time window;
 *   - ignores source-code / quoted-documentation lookalikes;
 *   - is bounded by lines, characters, and wall-clock time (never unbounded).
 */

const MAX_PENDING_LINES = 24;       // realistic multi-line dialog, not a screen dump
const MAX_PENDING_CHARS = 4096;     // hard memory bound for one interruption
const MAX_PENDING_MS = 15_000;      // hard association horizon
const PENDING_IDLE_MS = 1_200;      // static screen with no reset line: emit estimate
const MAX_RECENT_TEXTS = 32;        // redraw dedupe entries (bounded)
const DEDUPE_MS = 20_000;           // same repaint inside this window = duplicate
const MAX_ENRICH_LINES = 48;        // post-event reset-association horizon
const MAX_ENRICH_CHARS = 8192;
const ENRICH_MS = 120_000;          // late reset can still amend the same plan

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
 * an unchanged screen (safe to flush) apart from text that is still streaming.
 */
export function stableTailKey(partial: string): string {
  return stripAnsi(partial).replace(/\r/g, "").replace(/\s+/g, " ").trim();
}

interface PendingInterruption {
  provider: ProviderId;
  kind: ClassifiedEvent["kind"];
  confidence: number;
  /** The provider rule itself says automatic recovery needs a reset. */
  requiresReset: boolean;
  lines: string[];
  chars: number;
  createdAt: number;
  lastSeenAt: number;
}

interface RecentInterruption {
  provider: ProviderId;
  kind: ClassifiedEvent["kind"];
  confidence: number;
  lines: string[];
  chars: number;
  createdAt: number;
  emittedAt: number;
  emittedResetAtMs?: number;
  linesSinceEmit: number;
}

export class InteractiveEventAccumulator {
  private pending: PendingInterruption | undefined;
  /** Bounded post-event window used ONLY to enrich the same quota plan. */
  private recentInterruption: RecentInterruption | undefined;
  private recent = new Map<string, number>(); // normalized text → first-seen ms
  /** Code fences in terminal output are content, never provider status. */
  private inCodeFence = false;
  private fenceStartedAt = 0;
  private fenceLines = 0;
  private nowMs = (): number => Date.now();

  constructor(private providerId: () => ProviderId) {}

  /**
   * Feed one interleaved line; returns at most ONE ClassifiedEvent. Multiple
   * pushes of duplicate redraw text return null (single logical interruption).
   */
  push(line: string): ClassifiedEvent | null {
    const provider = this.providerId();
    const cleaned = stripAnsi(line).replace(/\r/g, "").trimEnd();
    if (cleaned.trim().length === 0) return null;
    // Fence delimiters are handled before the bounded content hint so a closing
    // fence is never mistaken for a new opening after the hint expires.
    if (/^\s*(?:```|~~~)/.test(cleaned)) {
      this.inCodeFence = !this.inCodeFence;
      this.fenceLines = 0;
      this.fenceStartedAt = this.inCodeFence ? this.nowMs() : 0;
      return null;
    }
    // A fence is a bounded content hint, not a permanent mute: an unterminated
    // or unrelated fence must never hide a real provider quota forever.
    if (this.inCodeFence) {
      this.fenceLines++;
      if (this.fenceLines > 60 || this.nowMs() - this.fenceStartedAt > 20_000) {
        this.inCodeFence = false;
        this.fenceLines = 0;
        this.fenceStartedAt = 0;
      }
    }
    if (this.inCodeFence) return null;

    const strong = classifyInteractive(provider, cleaned);
    const guarded = strong && strong.kind === "QUOTA_EXHAUSTED" && isSourceOrQuotedLimitText(cleaned)
      ? null
      : strong;

    // While an interruption is open, a repeated header is absorbed, never
    // allowed to replace the pending event and lose an earlier association.
    if (this.pending) return this.absorbPending(provider, cleaned, guarded);

    // A late reset line can amend a just-emitted interruption. This is how a
    // static TUI that flushed before its reset line still gets a correct plan.
    if (!guarded) {
      const enriched = this.absorbRecentReset(cleaned);
      if (enriched) return enriched;
    }

    if (!guarded || guarded.kind === "INFO") return null;
    const key = normalizeKey(cleaned);
    const seenAt = this.recent.get(key);
    const now = this.nowMs();
    if (seenAt !== undefined && now - seenAt < DEDUPE_MS) {
      this.recent.set(key, now); // keep the window fresh
      return null;
    }
    if (seenAt === undefined) this.remember(key, now);
    return this.startPending(provider, guarded, cleaned);
  }

  /**
   * Idle/age flush for a static full-screen TUI: no more bytes may arrive, but
   * supervision must not wait forever for a reset line that does not exist.
   */
  flushExpired(now = this.nowMs()): ClassifiedEvent | null {
    const p = this.pending;
    if (!p) return null;
    if (now - p.lastSeenAt < PENDING_IDLE_MS && now - p.createdAt < MAX_PENDING_MS) return null;
    this.pending = undefined;
    return this.emit(p);
  }

  /** Finalize any pending buffered message (child exit / teardown / mode switch). */
  flush(): ClassifiedEvent | null {
    const p = this.pending;
    if (!p) return null;
    this.pending = undefined;
    return this.emit(p);
  }

  /**
   * Live-tail hint for the supervisor: a newline-less screen fragment must be
   * fed early when a logical interruption is already open, or when the
   * fragment itself carries a strong interruption signal.
   */
  wantsEarlyFlush(partial: string): boolean {
    const cleaned = stripAnsi(partial).replace(/\r/g, "");
    if (cleaned.trim().length === 0) return false;
    if (this.pending) return true;
    const strong = classifyInteractive(this.providerId(), cleaned);
    return !!strong && strong.kind !== "INFO" &&
      !(strong.kind === "QUOTA_EXHAUSTED" && isSourceOrQuotedLimitText(cleaned));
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
    const now = this.nowMs();
    const merged: PendingInterruption = {
      provider,
      kind: strong.kind,
      confidence: strong.confidence,
      requiresReset: strong.requiresReset === true,
      lines: [cleaned],
      chars: cleaned.length,
      createdAt: now,
      lastSeenAt: now,
    };
    // An interruption phrase whose OWN line already carries a reset time
    // (\"… limit reached · resets at 07:27 PM\") emits immediately.
    const immediate = this.findReset(merged.lines);
    if (immediate) {
      const ev = this.buildEvent(merged, immediate);
      this.rememberRecent(merged, ev.resetAtMs);
      return ev;
    }
    this.pending = merged;
    return null;
  }

  private absorbPending(provider: ProviderId, cleaned: string, strong: ClassifiedEvent | null): ClassifiedEvent | null {
    const p = this.pending!;
    const now = this.nowMs();
    p.lastSeenAt = now;

    // A different strong condition (auth/billing/approval) must not be silently
    // lost. Emit the quota event first; the new condition becomes pending.
    if (strong && strong.kind !== "INFO" && strong.kind !== p.kind) {
      const prior = this.emit(p);
      this.pending = undefined;
      this.startPending(provider, strong, cleaned);
      return prior;
    }

    // A repeated quota header/repaint is not new evidence and must not reset
    // the horizon or overwrite reset lines already collected.
    if (strong && strong.kind === p.kind && normalizeKey(cleaned) === normalizeKey(p.lines[0] ?? "")) {
      return null;
    }
    // Source/quote lookalikes inside an open quota screen are not provider text.
    if (!strong && p.kind === "QUOTA_EXHAUSTED" && isSourceOrQuotedLimitText(cleaned)) return null;

    if (!p.lines.some(l => normalizeKey(l) === normalizeKey(cleaned))) {
      p.lines.push(cleaned);
      p.chars += cleaned.length + 1;
    }
    const reset = this.findReset(p.lines);
    if (reset) {
      this.pending = undefined;
      return this.emit(p, reset);
    }
    if (p.lines.length >= MAX_PENDING_LINES || p.chars >= MAX_PENDING_CHARS || now - p.createdAt >= MAX_PENDING_MS) {
      this.pending = undefined;
      return this.emit(p);
    }
    return null;
  }

  /**
   * Only reset-bearing lines are appended after an interruption was emitted.
   * Ordinary scrollback/conversation text is ignored, so the enrichment window
   * cannot be polluted into a second quota event.
   */
  private absorbRecentReset(cleaned: string): ClassifiedEvent | null {
    const r = this.recentInterruption;
    if (!r) return null;
    const now = this.nowMs();
    if (now - r.emittedAt > ENRICH_MS || r.linesSinceEmit >= MAX_ENRICH_LINES) {
      this.recentInterruption = undefined;
      return null;
    }
    const looksTimeBearing = /\b(?:reset|resets|try again|retry|at)\b.*\b(?:\d{1,2}(?::\d{2})?\s*(?:am|pm)?|\d{4}-\d{2}-\d{2}|in\s+\d+)\b/i.test(cleaned)
      || /\b\d{1,2}:\d{2}\s*(?:am|pm)?\b/i.test(cleaned);
    if (!looksTimeBearing) return null;
    if (isSourceOrQuotedLimitText(cleaned)) return null;
    if (r.lines.some(l => normalizeKey(l) === normalizeKey(cleaned))) return null;

    r.lines.push(cleaned);
    r.chars += cleaned.length + 1;
    r.linesSinceEmit++;
    if (r.chars > MAX_ENRICH_CHARS) {
      this.recentInterruption = undefined;
      return null;
    }
    const reset = this.findReset(r.lines);
    if (!reset) return null;
    if (r.emittedResetAtMs !== undefined && Math.abs(r.emittedResetAtMs - reset.atMs) <= 60_000) return null;

    r.emittedResetAtMs = reset.atMs;
    const p: PendingInterruption = {
      provider: r.provider,
      kind: r.kind,
      confidence: r.confidence,
      requiresReset: false,
      lines: [...r.lines],
      chars: r.chars,
      createdAt: r.createdAt,
      lastSeenAt: now,
    };
    const ev = this.buildEvent(p, reset);
    ev.summary = `quota reset time observed after the interruption (${reset.matched.trim()})`;
    return ev;
  }

  /** Reset-time association: provider wall-clock semantics on the COMBINED text. */
  private findReset(lines: string[]): { atMs: number; basis: ResetBasis; matched: string } | undefined {
    const combined = lines.join(" ");
    const parsed = parseResetTime(combined, this.nowMs(), { wallClockAssumesLocal: true });
    if (parsed.atMs && parsed.atMs > this.nowMs() - 60_000) {
      return { atMs: parsed.atMs, basis: parsed.basis ?? "provider-local-clock", matched: parsed.matched ?? "" };
    }
    return undefined;
  }

  private emit(p: PendingInterruption, reset?: { atMs: number; basis: ResetBasis; matched: string }): ClassifiedEvent {
    const ev = this.buildEvent(p, reset);
    this.rememberRecent(p, ev.resetAtMs);
    return ev;
  }

  private rememberRecent(p: PendingInterruption, resetAtMs?: number): void {
    // One bounded enrichment window per logical interruption. A genuinely new
    // quota window starts after a resume; reset-association enrichment only
    // amends the event that was just emitted.
    this.recentInterruption = {
      provider: p.provider,
      kind: p.kind,
      confidence: p.confidence,
      lines: [...p.lines],
      chars: p.chars,
      createdAt: p.createdAt,
      emittedAt: this.nowMs(),
      emittedResetAtMs: resetAtMs,
      linesSinceEmit: 0,
    };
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
      : `${p.kind.toLowerCase().replace(/_/g, " ")} (interactive multiline; no reset time observed)`;
    return {
      kind: p.kind,
      confidence: p.confidence,
      source: "text",
      summary,
      raw,
      resetAtMs: reset?.atMs,
      resetBasis: reset?.basis,
      // The provider rule may explicitly require reset metadata (vague wording).
      // A concrete \"you hit your usage limit\" is auto-recovery-grade even
      // without a date; the supervisor applies its authorized bounded policy.
      requiresReset: !reset && p.requiresReset,
      rulesetVersion: RULESET_VERSION,
    };
  }
}
