import type { EventKind } from "../core/types.ts";

/**
 * Versioned textual detection rules. Structured provider events always
 * take precedence over these. Each rule carries a confidence; rules below
 * AUTO_RESUME_THRESHOLD never trigger automatic resumption.
 */

export const RULESET_VERSION = 4;

/** Below this confidence the supervisor records the event but requires human validation. */
export const AUTO_RESUME_THRESHOLD = 0.75;

export interface TextRule {
  kind: EventKind;
  pattern: RegExp;
  confidence: number;
  /** Provider prints reset times in the supervisor/user local timezone. */
  wallClockLocal?: boolean;
  /** Automatic recovery is only legitimate when the message also yields a
   * resolvable reset time (e.g. bare "try again in ~1h" phrasing). */
  requiresReset?: boolean;
  /** Must NOT also match elsewhere (guard against e.g. docs quotes). */
  negative?: RegExp;
  description?: string;
}

export type ProviderId = "codex" | "claude" | "gemini" | "opencode" | "cursor" | "copilot" | "freebuff";

/**
 * Providers (real Codex 0.163.0 among them) print typographic apostrophes
 * ("You’ve hit your usage limit"), while rules are authored with ASCII. Fold
 * the look-alikes before matching so wording rules are encoding-insensitive;
 * the original text is still preserved in event evidence.
 */
const APOSTROPHE_LIKE = /[\u2018\u2019\u201B\u02BC\u00B4\u0060]/g;

export function normalizeApostrophes(text: string): string {
  return text.replace(APOSTROPHE_LIKE, "'");
}

/**
 * Auth words that come from tooling/infrastructure rather than the provider
 * session: MCP transport logs, rmcp worker "AuthRequired" noise, and
 * PowerShell's NativeCommandError wrapper. Parking a live coding session for
 * these wastes a manual intervention and can strand the session in
 * WAITING_FOR_USER even though the provider login is healthy.
 */
export const AUTH_FALSE_POSITIVE = /rmcp::transport|\bMCP\b[^\n]{0,80}\bauth|worker[^\n]{0,80}\bAuthRequired\b|NativeCommandError/i;

/**
 * Completion is never inferred from provider JSON envelopes: codex emits
 * `{"type":"item.completed",...}` for ordinary items (including error items),
 * and the literal `item.completed` used to satisfy the `completed` text rule.
 * Structured `turn.completed`/`result` events remain the authoritative signal.
 */
export const STRUCTURED_ENVELOPE = /^\s*\{[^\n]*"(?:type|event)"\s*:/i;

const COMPLETION_RULES: TextRule[] = [
  { kind: "COMPLETED", pattern: /\b(?:task\s+)?(?:is\s+)?comp(?:leted|ete|lètes)\d?\b/i, confidence: 0.7, negative: STRUCTURED_ENVELOPE },
  { kind: "COMPLETED", pattern: /\bcompleted successfully\b/i, confidence: 0.9, negative: STRUCTURED_ENVELOPE },
  { kind: "COMPLETED", pattern: /all (?:tasks|work) (?:are )?finished/i, confidence: 0.8, negative: STRUCTURED_ENVELOPE },
  { kind: "COMPLETED", pattern: /\btask (?:is )?(?:done|finished|complete[d]?)\b/i, confidence: 0.8, negative: STRUCTURED_ENVELOPE },
];

const SHARED_LIMIT_RULES: TextRule[] = [
  // A — subscription quota exhausted
  { kind: "QUOTA_EXHAUSTED", pattern: /usage limit (?:has been )?reached/i, confidence: 0.9, wallClockLocal: true },
  { kind: "QUOTA_EXHAUSTED", pattern: /you(?:'ve| have)? (?:hit|used up|exhausted) your (?:usage|subscription|weekly|daily) (?:limit|quota)/i, confidence: 0.9, wallClockLocal: true },
  { kind: "QUOTA_EXHAUSTED", pattern: /subscription (?:limit|quota) (?:reached|exceeded)/i, confidence: 0.85, wallClockLocal: true },
  { kind: "QUOTA_EXHAUSTED", pattern: /quota (?:exhausted|reached|exceeded)/i, confidence: 0.85, wallClockLocal: true },
  { kind: "QUOTA_EXHAUSTED", pattern: /limit will reset at/i, confidence: 0.9, wallClockLocal: true },
  { kind: "QUOTA_EXHAUSTED", pattern: /resets? (?:at|in)\b/i, confidence: 0.85, wallClockLocal: true },
  // "try again …" is inherently vague: automatic recovery ONLY when a reset
  // time is resolvable from the same message.
  { kind: "QUOTA_EXHAUSTED", pattern: /try again (?:at|after|in)\b/i, confidence: 0.8, wallClockLocal: true, requiresReset: true },
  { kind: "QUOTA_EXHAUSTED", pattern: /upstream request failed.{0,120}429/i, confidence: 0.75, wallClockLocal: true },
  { kind: "QUOTA_EXHAUSTED", pattern: /\bhttp status 429\b/i, confidence: 0.75, wallClockLocal: true },
  // B — transient rate limit
  { kind: "RATE_LIMIT_TRANSIENT", pattern: /rate limit exceeded/i, confidence: 0.8 },
  { kind: "RATE_LIMIT_TRANSIENT", pattern: /too many requests/i, confidence: 0.8 },
  { kind: "RATE_LIMIT_TRANSIENT", pattern: /resource.{0,4}exhausted/i, confidence: 0.8 },
  { kind: "RATE_LIMIT_TRANSIENT", pattern: /backoff|backing off/i, confidence: 0.6 },
  // C — network
  { kind: "NETWORK", pattern: /\bECONNRESET\b|\bENOTFOUND\b|\bECONNREFUSED\b|network error|connection (?:reset|refused|timed out)/i, confidence: 0.8 },
  { kind: "NETWORK", pattern: /fetch failed|socket hang up|ETIMEDOUT/i, confidence: 0.8 },
  // D — auth (MCP/tooling auth noise is not a provider-session expiry)
  { kind: "AUTH_EXPIRED", pattern: /not logged in|please (?:log ?in|sign ?in)|authentication (?:required|failed|expired)|unauthorized|invalid api key|invalid token|credentials? (?:expired|required)/i, confidence: 0.9, negative: AUTH_FALSE_POSITIVE },
  // E — billing
  { kind: "BILLING", pattern: /insufficient (?:credits?|funds?|balance)|credit limit|payment (?:method|failed)|billing/i, confidence: 0.85 },
  // F — context window
  { kind: "CONTEXT_EXHAUSTED", pattern: /context (?:window|length) (?:exceeded|full|limit|reached)|maximum context length/i, confidence: 0.9 },
  // G — workspace/folder trust prompt (never bypassed automatically; parks for the user)
  { kind: "APPROVAL_REQUIRED", pattern: /trust (?:the )?(?:current )?(?:folder|directory|files|files in this folder)|folder trust/i, confidence: 0.9 },
  // I — catch-all unknown error marker (low confidence alone)
  { kind: "UNKNOWN_ERROR", pattern: /^\s*error\b:?/im, confidence: 0.4 },
];

export function rulesFor(provider: ProviderId): TextRule[] {
  const providerSpecific: TextRule[] =
    provider === "codex" ? [
      { kind: "QUOTA_EXHAUSTED", pattern: /you've hit your usage limit/i, confidence: 0.95, wallClockLocal: true },
      { kind: "QUOTA_EXHAUSTED", pattern: /usage limit reached/i, confidence: 0.95, wallClockLocal: true },
      { kind: "QUOTA_EXHAUSTED", pattern: /limit reached ∙/i, confidence: 0.9, wallClockLocal: true },
      { kind: "QUOTA_EXHAUSTED", pattern: /up interrupted/i, confidence: 0.55 },
    ] : provider === "claude" ? [
      { kind: "QUOTA_EXHAUSTED", pattern: /claude usage limit reached/i, confidence: 0.95, wallClockLocal: true },
      { kind: "QUOTA_EXHAUSTED", pattern: /limit reached ∙/i, confidence: 0.9, wallClockLocal: true },
      { kind: "QUOTA_EXHAUSTED", pattern: /to continue,? shall/i, confidence: 0.5 },
      { kind: "APPROVAL_REQUIRED", pattern: /do you want to (?:proceed|allow|make this edit|create|run)|need your (?:permission|approval)|allow\? \[[yn]\]/i, confidence: 0.95 },
      { kind: "APPROVAL_REQUIRED", pattern: /\[y\/n\]/i, confidence: 0.9 },
    ] : provider === "gemini" ? [
      { kind: "QUOTA_EXHAUSTED", pattern: /429\s+RESOURCE_EXHAUSTED/i, confidence: 0.9, wallClockLocal: true },
      { kind: "QUOTA_EXHAUSTED", pattern: /retr(?:y|ying) after (\d+)s|request failed. retry/i, confidence: 0.7, wallClockLocal: true },
      { kind: "QUOTA_EXHAUSTED", pattern: /quota exceeded for quota metric/i, confidence: 0.95, wallClockLocal: true },
      { kind: "APPROVAL_REQUIRED", pattern: /do you (?:want|approve|allow)|approve (?:the|this) (?:action|command)\?/i, confidence: 0.9 },
    ] : provider === "opencode" ? [
      // Shared rules already cover 429/usage-limit wording; these are the
      // provider-specific API error envelopes seen in OpenCode streams.
      { kind: "QUOTA_EXHAUSTED", pattern: /AI_APICallError|APIError[^\n]{0,80}(?:quota|usage limit)/i, confidence: 0.8, wallClockLocal: true },
      { kind: "RATE_LIMIT_TRANSIENT", pattern: /rate limit|too many requests/i, confidence: 0.8 },
      { kind: "AUTH_EXPIRED", pattern: /ProviderAuthError|authentication (?:failed|required)/i, confidence: 0.9 },
      { kind: "APPROVAL_REQUIRED", pattern: /permission (?:asked|required)|approve (?:the|this) (?:tool|command)|waiting for approval/i, confidence: 0.9 },
    ] : provider === "cursor" ? [
      { kind: "QUOTA_EXHAUSTED", pattern: /usage limit (?:reached|exceeded)|you(?:'ve| have) (?:hit|reached) your (?:usage|plan) limit/i, confidence: 0.9, wallClockLocal: true },
      { kind: "RATE_LIMIT_TRANSIENT", pattern: /rate limit|too many requests/i, confidence: 0.8 },
      { kind: "APPROVAL_REQUIRED", pattern: /requires approval|approve (?:this|the) (?:command|action)|command approval/i, confidence: 0.9 },
    ] : provider === "copilot" ? [
      { kind: "QUOTA_EXHAUSTED", pattern: /usage limit (?:reached|exceeded)|you(?:'ve| have) (?:hit|reached) your (?:usage|plan) limit|premium request/i, confidence: 0.9, wallClockLocal: true },
      { kind: "RATE_LIMIT_TRANSIENT", pattern: /rate limit|too many requests/i, confidence: 0.8 },
      { kind: "AUTH_EXPIRED", pattern: /not (?:logged|signed) in|please (?:log ?in|sign ?in)|authentication (?:required|failed|expired)/i, confidence: 0.9 },
    ] : provider === "freebuff" ? [
      // Freebuff ends the free hourly session but keeps the chat: sending a
      // message starts a new session and continues the same conversation.
      { kind: "QUOTA_EXHAUSTED", pattern: /your free session ended|free session ended before this message|this freebuff session has ended/i, confidence: 0.95 },
      { kind: "QUOTA_EXHAUSTED", pattern: /turn reached its model usage limit|session is still available.{0,80}send a new message/i, confidence: 0.9 },
      { kind: "QUOTA_EXHAUSTED", pattern: /out of free sessions|used all (?:of )?your free sessions|free sessions? (?:reset|refill|renew)/i, confidence: 0.9, wallClockLocal: true },
      { kind: "RATE_LIMIT_TRANSIENT", pattern: /freebuff is temporarily busy|model is at capacity/i, confidence: 0.85 },
      { kind: "APPROVAL_REQUIRED", pattern: /concurrent-session limit|take over to stop/i, confidence: 0.95 },
      { kind: "AUTH_EXPIRED", pattern: /freebuff (?:log ?in|sign ?in)|run `?freebuff login`?|not (?:logged|signed) in/i, confidence: 0.9 },
    ] : [];
  return [...providerSpecific, ...COMPLETION_RULES, ...SHARED_LIMIT_RULES];
}
