import type { EventKind } from "../core/types.ts";
import type { StructuredCandidate } from "../detect/classifier.ts";
import type { ProviderId } from "../detect/rules.ts";

/**
 * Maps provider structured output (Codex `exec --json` JSONL, Claude Code
 * stream-json) into classifier candidates + session-id refs. Unknown schemas are
 * ignored, never guessed; textual rules act as the fallback detection layer.
 */

export interface StructuredExtraction {
  candidates: StructuredCandidate[];
  sessionRefs: string[];
}

function quotaFromEpoch(resetsAtUnixSec: unknown, source: string): StructuredCandidate | undefined {
  if (typeof resetsAtUnixSec === "number" && resetsAtUnixSec > 0) {
    return {
      kind: "QUOTA_EXHAUSTED",
      resetAtMs: resetsAtUnixSec * 1000,
      summary: `quota exhausted; provider reported reset epoch (${source})`,
    };
  }
  if (typeof resetsAtUnixSec === "string" && /^\d{9,13}$/.test(resetsAtUnixSec)) {
    const sec = resetsAtUnixSec.length > 10 ? +resetsAtUnixSec / 1000 : +resetsAtUnixSec;
    return {
      kind: "QUOTA_EXHAUSTED",
      resetAtMs: sec * 1000,
      summary: `quota exhausted; provider reported reset epoch (${source})`,
    };
  }
  return undefined;
}

/**
 * Find the highest used-percent in rate-limit metadata (schema-tolerant).
 * Codex 0.170+ nests the windows: primary/secondary each carry
 * { used_percent, window_minutes, resets_at }. Older/flat shapes are kept.
 */
function rlWindowUsedPercent(rl: Record<string, unknown>): number | undefined {
  const primary = rl.primary as Record<string, unknown> | undefined;
  const secondary = rl.secondary as Record<string, unknown> | undefined;
  const raw = [
    rl.primary_window_used_percent, rl.used_percent, rl.percent_used,
    (rl.primary_window as Record<string, unknown> | undefined)?.used_percent,
    primary?.used_percent, secondary?.used_percent,
  ];
  const nums = raw.map(v => (typeof v === "number" ? v : Number(v))).filter(n => Number.isFinite(n));
  return nums.length > 0 ? Math.max(...nums) : undefined;
}

function retryFromSeconds(v: unknown, source: string): StructuredCandidate | undefined {
  if (typeof v === "number" && v > 0 && v < 60 * 60) {
    return {
      kind: "RATE_LIMIT_TRANSIENT",
      retryAfterMs: v * 1000,
      summary: `transient rate limit; retry-after ${v}s (${source})`,
    };
  }
  return undefined;
}

/**
 * Map a provider error message to a known interruption class. Only classes the
 * supervisor can act on are promoted; ordinary item errors (for example
 * "Exceeded skills context budget") stay INFO noise instead of parking a
 * healthy session.
 */
function errorTextCandidate(em: string, source: string): StructuredCandidate | undefined {
  if (!em) return undefined;
  const summary = `${source}: ${em.slice(0, 100)}`;
  if (/usage limit|limit reached|you'?ve hit|quota exceeded|usage_limit/i.test(em)) {
    return {
      kind: "QUOTA_EXHAUSTED",
      summary,
      raw: em,
      requiresReset: /\btry again (?:at|after|in)\b/i.test(em),
    };
  }
  if (/429|too many requests|rate limit|RESOURCE_EXHAUSTED/i.test(em)) {
    return { kind: "RATE_LIMIT_TRANSIENT", summary, raw: em };
  }
  if (/context (?:window|length) (?:exceeded|full|limit|reached)|maximum context length/i.test(em)) {
    return { kind: "CONTEXT_EXHAUSTED", summary, raw: em };
  }
  if (/auth|login|api key|widget/i.test(em)) {
    return { kind: "AUTH_EXPIRED", summary, raw: em };
  }
  return undefined;
}

function fromObj(obj: Record<string, unknown>): { kind: EventKind; c?: StructuredCandidate; ref?: string } {
  const t = String(obj.type ?? obj.event ?? "");
  const subtype = String((obj as { subtype?: unknown }).subtype ?? "");
  const msg = typeof obj.message === "string" ? obj.message : typeof (obj.error as { message?: unknown } | undefined)?.message === "string" ? (obj.error as { message: string }).message : "";

  // OpenCode `run --format json` (opencode 1.19.6): each envelope carries the
  // exact sessionID; step/tool/text events are activity, NOT whole-run
  // completion (a run can emit several step_finish events, and a clean process
  // exit remains the authoritative completion signal). Error payloads are
  // provider errors and are classified with the same evidence rules.
  if (t === "step_start" || t === "step_finish" || t === "text" || t === "reasoning" || t === "tool_use") {
    const ref = typeof obj.sessionID === "string" ? obj.sessionID : undefined;
    return { kind: "INFO", c: { kind: "INFO", summary: t === "step_finish" ? "opencode step finished" : "opencode activity" }, ref };
  }
  if (t === "error") {
    const err = obj.error as Record<string, unknown> | string | undefined;
    const data = (typeof err === "object" && err ? (err.data as Record<string, unknown> | undefined) : undefined) ?? undefined;
    const em = typeof err === "string"
      ? err
      : String((data?.message as string | undefined) ?? (err as Record<string, unknown> | undefined)?.message ?? (err as Record<string, unknown> | undefined)?.name ?? msg ?? "");
    const ref = typeof obj.sessionID === "string" ? obj.sessionID : undefined;
    // Opencode wraps the error in `error` (and names the session). Codex emits
    // a bare `{"type":"error","message":"..."}`; do not label that as opencode.
    const source = err !== undefined || ref !== undefined ? "opencode error" : "provider error";
    const known = errorTextCandidate(em, source);
    return known
      ? { kind: known.kind, c: known, ref }
      : { kind: "UNKNOWN_ERROR", c: { kind: "UNKNOWN_ERROR", summary: em.slice(0, 100) || "opencode error", raw: em }, ref };
  }

  // Claude Code stream-json
  if (t === "system" && subtype === "init") {
    const ref = typeof obj.session_id === "string" ? obj.session_id : undefined;
    return { kind: "INFO", c: ref ? { kind: "INFO", summary: `session started ${ref}` } : { kind: "INFO", summary: "session started" }, ref };
  }
  if (t === "result") {
    if (subtype === "success" || (typeof obj.is_error === "boolean" && obj.is_error === false)) {
      return { kind: "COMPLETED", c: { kind: "COMPLETED", summary: "provider reported result completion" } };
    }
    const usageLimit = /usage limit|limit reached|quota/i.test(msg + " " + String(obj.result ?? ""));
    if (obj.is_error === true && usageLimit) {
      const text = `${msg} ${String(obj.result ?? "")}`.trim();
      return { kind: "QUOTA_EXHAUSTED", c: { kind: "QUOTA_EXHAUSTED", summary: `limit reported in result: ${msg.slice(0, 80)}`, raw: text, requiresReset: /\btry again (?:at|after|in)\b/i.test(text) } };
    }
    if (obj.is_error === true) {
      const auth = /auth|login|api key/i.test(msg);
      return { kind: auth ? "AUTH_EXPIRED" : "UNKNOWN_ERROR", c: { kind: auth ? "AUTH_EXPIRED" : "UNKNOWN_ERROR", summary: msg.slice(0, 100) || "result error" } };
    }
  }
  if (t === "assistant") {
    return { kind: "INFO", c: { kind: "INFO", summary: "agent activity" } };
  }
  if (subtype.includes("usage_limit") || subtype === "error_max_usage_limits") {
    return { kind: "QUOTA_EXHAUSTED", c: { kind: "QUOTA_EXHAUSTED", summary: "usage limit subtype reported" } };
  }

  // Codex JSONL
  if (t === "thread.started" || t === "session_configured") {
    const ref = typeof obj.thread_id === "string" ? obj.thread_id : typeof obj.session_id === "string" ? obj.session_id : undefined;
    return { kind: "INFO", c: { kind: "INFO", summary: `thread started ${ref ?? ""}`.trim() }, ref };
  }
  if (t === "turn.completed" || t === "task_complete") {
    return { kind: "COMPLETED", c: { kind: "COMPLETED", summary: "codex turn completed" } };
  }
  if (t === "item.completed") {
    const item = obj.item as Record<string, unknown> | undefined;
    if (item?.type === "error") {
      const em = typeof item.message === "string" ? item.message : "";
      const known = errorTextCandidate(em, "item error");
      return known
        ? { kind: known.kind, c: known }
        : { kind: "INFO", c: { kind: "INFO", summary: `item error: ${em.slice(0, 100) || "unspecified"}` } };
    }
    return { kind: "INFO", c: { kind: "INFO", summary: "agent activity" } };
  }
  if (t === "turn.failed" || t === "error") {
    const err = obj.error as Record<string, unknown> | undefined;
    const em = (typeof obj.message === "string" ? obj.message : String(err?.message ?? ""));
    const q = quotaFromEpoch((err as { resets_at?: unknown; resets_in_seconds?: unknown })?.resets_at ?? (obj as Record<string, unknown>).resets_at, "turn.failed");
    // Spec §1.7: HTTP 429 / transient rate limits are NOT subscription-window
    // exhaustion. Only explicit usage-limit wording (or a provider reset epoch
    // attached to a usage-limit message) suspends the session.
    if (/usage limit|limit reached|you'?ve hit|quota exceeded|usage_limit/i.test(em)) {
      const retry = retryFromSeconds((obj as Record<string, unknown>).resets_in_seconds ?? (err as { resets_in_seconds?: unknown } | undefined)?.resets_in_seconds, "turn.failed");
      return { kind: "QUOTA_EXHAUSTED", c: q ?? retry ?? { kind: "QUOTA_EXHAUSTED", summary: em.slice(0, 100) || "usage limit reported in structured error", raw: em, requiresReset: /\btry again (?:at|after|in)\b/i.test(em) } };
    }
    if (/429|too many requests|rate limit|RESOURCE_EXHAUSTED/i.test(em)) {
      const retry = retryFromSeconds((obj as Record<string, unknown>).resets_in_seconds ?? (err as { resets_in_seconds?: unknown } | undefined)?.resets_in_seconds, "turn.failed 429");
      if (retry) return { kind: "RATE_LIMIT_TRANSIENT", c: retry };
      return { kind: "RATE_LIMIT_TRANSIENT", c: { kind: "RATE_LIMIT_TRANSIENT", summary: em.slice(0, 100) || "transient rate limit in structured error" } };
    }
    if (err || em) {
      const auth = /auth|login|api key|widget/i.test(em);
      return { kind: auth ? "AUTH_EXPIRED" : "UNKNOWN_ERROR", c: { kind: auth ? "AUTH_EXPIRED" : "UNKNOWN_ERROR", summary: em.slice(0, 100) || "structured error" } };
    }
  }
  // rate_limits / token_count telemetry (spec §1.7):
  // This event type carries reset metadata EVEN WHEN usage is still available.
  // Only treat it as exhaustion when a used/full indicator confirms it; reset
  // times are still surfaced as INFO so the supervisor knows the window shape.
  const rl = (obj.rate_limits ?? obj.rate_limit) as Record<string, unknown> | undefined;
  if (rl && typeof rl === "object") {
    const primary = rl.primary as Record<string, unknown> | undefined;
    const secondary = rl.secondary as Record<string, unknown> | undefined;
    const used = rlWindowUsedPercent(rl);
    // A full nested window keeps the session blocked for its own window: the
    // weekly (secondary) window outlives the 5h one, so its reset wins.
    const fullNested = [primary, secondary].find(w => {
      const n = Number(w?.used_percent);
      return Number.isFinite(n) && n >= 100;
    });
    const resetRaw = fullNested?.resets_at
      ?? rl.primary_window_reset_at ?? rl.secondary_window_reset_at ?? rl.resets_at_seconds ?? rl.resets_at
      ?? primary?.resets_at ?? secondary?.resets_at;
    const reset = quotaFromEpoch(resetRaw, "rate_limits");
    const fullWindow = rl.is_window_full === true || rl.limited === true || used !== undefined && used >= 100;
    if (fullWindow && reset) return { kind: "QUOTA_EXHAUSTED", c: reset };
    if (fullWindow) return { kind: "QUOTA_EXHAUSTED", c: { kind: "QUOTA_EXHAUSTED", summary: `provider window full (used ${used ?? "?"}%)` } };
    return {
      kind: "INFO",
      c: { kind: "INFO", summary: reset ? `rate-limit telemetry (no exhaustion); window resets ${new Date(reset.resetAtMs ?? 0).toISOString()}` : "rate-limit telemetry (no exhaustion)" },
    };
  }

  return { kind: "INFO", c: { kind: "INFO", summary: `structured event ${t || "unknown"}` } };
}

/**
 * Newline-stripped JSONL repair (live codex 0.163.0 finding): Windows pipe
 * redirection coalesces `exec --json` events into ONE blob without separators
 * and glues stderr text (including brace-bearing Rust debug output) in front.
 * A string-aware brace-matching walk recovers each balanced `{...}` object;
 * JSON.parse gates every candidate, so garbage segments are simply dropped.
 */
export function splitStructuredSegments(line: string): string[] {
  const out: string[] = [];
  let i = line.indexOf("{");
  while (i !== -1 && i < line.length) {
    let depth = 0, inStr = false, esc = false, j = i, closed = false;
    for (; j < line.length; j++) {
      const c = line[j];
      if (inStr) {
        if (esc) esc = false;
        else if (c === "\\") esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') { inStr = true; continue; }
      if (c === "{") depth++;
      else if (c === "}") {
        depth--;
        if (depth === 0) { closed = true; j++; break; }
      }
    }
    if (closed) {
      const cand = line.slice(i, j);
      try { JSON.parse(cand); out.push(cand); i = j; continue; } catch { /* not an object; move on */ }
    }
    const next = line.indexOf("{", i + 1);
    if (next === -1) break;
    i = next;
  }
  return out;
}

/**
 * Text-only view of a glued line: removes every JSON object recovered by
 * splitStructuredSegments so textual rules never read command output or
 * provider envelopes. Live codex 0.163.0 matched its own backoff rule from a
 * command_execution item's aggregated_output.
 */
export function stripStructuredSegments(line: string): string {
  let out = "";
  let cursor = 0;
  for (const seg of splitStructuredSegments(line)) {
    const at = line.indexOf(seg, cursor);
    if (at < 0) continue;
    out += line.slice(cursor, at);
    out += " ";
    cursor = at + seg.length;
  }
  return (out + line.slice(cursor)).replace(/\s+/g, " ").trim();
}

/** Best-effort structured line parse; returns nothing for plain text. */
export function extractStructured(provider: ProviderId, line: string): StructuredExtraction {
  if (!line.startsWith("{")) return { candidates: [], sessionRefs: [] };
  let obj: Record<string, unknown>;
  try { obj = JSON.parse(line) as Record<string, unknown>; } catch { return { candidates: [], sessionRefs: [] }; }

  const r = fromObj(obj);
  const out: StructuredExtraction = { candidates: [], sessionRefs: [] };
  if (r.c) out.candidates.push(r.c);
  if (r.ref) out.sessionRefs.push(r.ref);
  // Cursor/OpenCode repeat the exact session id on every stream event, not
  // only on the initialization envelope. Extracting it from any event means
  // identity is persisted as soon as the provider announces it.
  if (provider === "opencode" || provider === "cursor" || provider === "copilot") {
    const ref = obj.sessionID ?? obj.session_id ?? obj.chat_id ?? obj.chatId;
    if (typeof ref === "string" && ref.length > 0 && !out.sessionRefs.includes(ref)) out.sessionRefs.push(ref);
  }
  return out;
}
