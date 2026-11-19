import type { ClassifiedEvent, EvidenceSource, EventKind } from "../core/types.ts";
import { AUTH_FALSE_POSITIVE, AUTO_RESUME_THRESHOLD, RULESET_VERSION, STRUCTURED_ENVELOPE, normalizeApostrophes, rulesFor, type ProviderId, type TextRule } from "./rules.ts";

/**
 * Rate-limit classifier (spec §5): structured provider events (trusted) take
 * precedence, then HTTP headers, then versioned textual rules. Weak evidence
 * never triggers automatic resumption.
 */

export interface StructuredCandidate {
  /** Vague wording angle: see TextRule.requiresReset. */
  requiresReset?: boolean;
  /** A structured event mapped into the classifier vocabulary by provider adapters. */
  kind: EventKind;
  confidence?: number;         // defaults 0.99 (structured = trusted)
  resetAtMs?: number;
  retryAfterMs?: number;
  summary: string;
  /** Human-readable provider message, kept so reset-time parsers can resolve
   * wall-clock tails that structured events carry but epochs do not. */
  raw?: string;
}

// Severity ranking: quota exhaustion ranks above transient limits.
const KIND_WEIGHT: EventKind[] = [
  "QUOTA_EXHAUSTED", "AUTH_EXPIRED", "BILLING", "CONTEXT_EXHAUSTED",
  "APPROVAL_REQUIRED", "NETWORK", "RATE_LIMIT_TRANSIENT", "COMPLETED", "UNKNOWN_ERROR", "INFO",
];

function srcRank(s: EvidenceSource): number {
  return s === "structured" ? 0 : s === "headers" ? 1 : s === "text" ? 2 : 3;
}

/**
 * Code/quoted-documentation lookalikes are not provider quota evidence.
 *
 * Real terminals display source files, diffs, test fixtures and prose that
 * QUOTE a provider message. Matching those would park a healthy session (or
 * schedule a recovery against a conversation that never hit a limit). Provider
 * banners are unquoted status prose; code is usually fenced, diff-prefixed,
 * comment-prefixed, or a quoted string inside a statement.
 */
export function isSourceOrQuotedLimitText(line: string): boolean {
  const t = line.trim();
  if (!t) return false;
  if (/^(?:```|~~~|\/\/|\/\*|\*|#\s|<!--)/.test(t)) return true;
  if (/^(?:diff --git|@@|[+-]{3}\s|[+-]\s*\S)/.test(t)) return true;
  if (/^(?:const|let|var|function|class|def|import|from|return|print|echo|assert|expect|it|describe|test)\b/i.test(t)) return true;
  if (/\b(?:const|let|var|function|class|def|import|from|return|print|echo|assert|expect|it|describe|test)\b[^\n]{0,120}(?:usage limit|rate limit|quota)/i.test(t)) return true;
  // A limit phrase wrapped in quotes inside a sentence is quoted material,
  // not the provider's own status line (which is unquoted TUI prose).
  if (/(?:^|[\s(:])["'`][^"'`\n]{0,120}(?:usage limit|rate limit|quota)[^"'`\n]{0,120}["'`]/.test(t)) return true;
  return false;
}

function bounded(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1) + "…";
}

/**
 * Reset-time evidence lives at the END of provider interruption messages
 * ("… or try again at 7:27 PM."), while a head-only bound (say 600 chars)
 * truncates exactly that tail away before the reset parser ever sees it
 * (found on real codex output: Windows strips newlines, so the whole turn
 * arrives as one blob; the head was MCP preamble, the tail was the reset).
 * Keep both ends instead.
 */
function headTail(s: string, head: number, tail: number): string {
  if (s.length <= head + tail + 3) return s;
  return s.slice(0, head) + "…" + s.slice(-tail);
}

/** Classify a chunk of agent output. Returns the best (most severe) event, or null for noise. */
export function classify(
  provider: ProviderId,
  raw: string,
  structured?: StructuredCandidate[],
  headersRetryAfter?: number
): ClassifiedEvent | null {
  const candidates: ClassifiedEvent[] = [];

  // 1. Structured provider events — trusted (confidence 0.99)
  for (const s of structured ?? []) {
    candidates.push({
      kind: s.kind,
      confidence: s.confidence ?? 0.99,
      source: "structured",
      resetAtMs: s.resetAtMs,
      retryAfterMs: s.retryAfterMs,
      summary: s.summary,
      raw: s.raw,
      requiresReset: s.requiresReset,
      rulesetVersion: RULESET_VERSION,
    });
  }

  // 2. HTTP header metadata (Retry-After alone = transient limit, not quota exhaustion)
  if (headersRetryAfter && headersRetryAfter > 0) {
    const quota = candidates.find(c => c.kind === "QUOTA_EXHAUSTED");
    candidates.push({
      kind: quota ? quota.kind : "RATE_LIMIT_TRANSIENT",
      confidence: 0.95,
      source: "headers",
      retryAfterMs: headersRetryAfter * 1000,
      summary: `Retry-After header: ${headersRetryAfter}s`,
      rulesetVersion: RULESET_VERSION,
    });
  }

  // 3. Textual rules (lowest precedence). Never scan provider JSON envelopes:
  // command output and error payloads can contain rule words (a live codex run
  // matched its own `backoff` rule from a command_execution item), and clean
  // JSON is authoritative through structured candidates only.
  const matchable = normalizeApostrophes(raw);
  if (!STRUCTURED_ENVELOPE.test(matchable)) {
    for (const rule of rulesFor(provider)) {
      if (rule.negative?.test(matchable)) continue;
      if (rule.kind === "QUOTA_EXHAUSTED" && isSourceOrQuotedLimitText(matchable)) continue;
      const m = rule.pattern.exec(matchable);
      if (m) {
        candidates.push({
          kind: rule.kind,
          confidence: rule.confidence,
          source: "text",
          summary: `${rule.kind.toLowerCase().replace(/_/g, " ")} (rule: ${bounded(String(rule.pattern), 40)})`,
          // Preserve BOTH ends of the original output: reset-time parsers need
          // the surrounding tail ("try again at 7:27 PM"), not only the matched
          // phrase, and not a head-truncated blob (spec §1.7).
          raw: headTail(raw, 300, 300),
          requiresReset: rule.requiresReset,
          rulesetVersion: RULESET_VERSION,
        });
      }
    }
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    const sa = srcRank(a.source) - srcRank(b.source);
    if (sa !== 0) return sa;
    const ka = KIND_WEIGHT.indexOf(a.kind), kb = KIND_WEIGHT.indexOf(b.kind);
    if (ka !== kb) return ka - kb;
    return b.confidence - a.confidence;
  });
  const best = candidates[0];
  // The requiresReset gate stays true even when a stronger rule of the same
  // kind also matched: vague wording never schedules recovery on its own.
  if (best.kind === "QUOTA_EXHAUSTED" && candidates.some(c => c.kind === "QUOTA_EXHAUSTED" && c.requiresReset)) {
    best.requiresReset = true;
  }
  return best;
}

/** Can this event drive an automatic resume decision? */
export function isAutoResumeGrade(ev: ClassifiedEvent): boolean {
  if (ev.source === "inference") return false;
  if (ev.confidence < AUTO_RESUME_THRESHOLD) return false;
  return ev.kind === "QUOTA_EXHAUSTED" || ev.kind === "RATE_LIMIT_TRANSIENT";
}

/** Should this event park the session and require user attention? */
export function kindRequiresUserAttention(kind: EventKind): boolean {
  return kind === "AUTH_EXPIRED" || kind === "BILLING" || kind === "APPROVAL_REQUIRED";
}

/**
 * TUI-safe classification for interactive redraw streams.
 * Only strong interruption signals are used — completion is NEVER inferred
 * from TUI text (the agent may write the words "task completed" itself).
 * Completion in interactive mode is determined on process exit instead.
 */
export function classifyInteractive(provider: ProviderId, line: string): ClassifiedEvent | null {
  const tuiRules: Array<{ kind: EventKind; re: RegExp; confidence: number; negative?: RegExp }> = [
    { kind: "QUOTA_EXHAUSTED", re: /you(?:'ve| have)? hit your usage limit/i, confidence: 0.95 },
    { kind: "QUOTA_EXHAUSTED", re: /usage limit (?:has been )?reached/i, confidence: 0.95 },
    { kind: "QUOTA_EXHAUSTED", re: /limit reached ∙/i, confidence: 0.9 },
    { kind: "QUOTA_EXHAUSTED", re: /claude usage limit reached/i, confidence: 0.95 },
    { kind: "QUOTA_EXHAUSTED", re: /429\s+RESOURCE_EXHAUSTED/i, confidence: 0.95 },
    { kind: "QUOTA_EXHAUSTED", re: /quota exceeded for quota metric/i, confidence: 0.95 },
    { kind: "AUTH_EXPIRED", re: /not logged in|please (?:log ?in|sign ?in)|authentication (?:required|failed|expired)|invalid api key|invalid token/i, confidence: 0.9, negative: AUTH_FALSE_POSITIVE },
    { kind: "BILLING", re: /insufficient (?:credits?|funds?|balance)|payment (?:method|failed)|credit limit/i, confidence: 0.9 },
    { kind: "APPROVAL_REQUIRED", re: /do you want to (?:proceed|allow|make this edit|create|run)|need your (?:permission|approval)|\[y\/n\]/i, confidence: 0.9 },
    { kind: "CONTEXT_EXHAUSTED", re: /context (?:window|length) (?:exceeded|full|limit)|maximum context length/i, confidence: 0.9 },
  ];
  void provider; // TUI rules are provider-agnostic; shared wording settles most vendors
  const matchable = normalizeApostrophes(line);
  for (const r of tuiRules) {
    if (r.negative?.test(matchable)) continue;
    if (r.re.test(matchable)) {
      return { kind: r.kind, confidence: r.confidence, source: "text", summary: `${r.kind.toLowerCase().replace(/_/g, " ")} (interactive)`, raw: headTail(line, 90, 90), rulesetVersion: RULESET_VERSION };
    }
  }
  return null;
}

export { AUTO_RESUME_THRESHOLD };
