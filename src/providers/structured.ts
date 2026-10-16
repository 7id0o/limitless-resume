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

function fromObj(obj: Record<string, unknown>): { kind: EventKind; c?: StructuredCandidate; ref?: string } {
  const t = String(obj.type ?? obj.event ?? "");
  const subtype = String((obj as { subtype?: unknown }).subtype ?? "");
  const msg = typeof obj.message === "string" ? obj.message : typeof (obj.error as { message?: unknown } | undefined)?.message === "string" ? (obj.error as { message: string }).message : "";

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
      return { kind: "QUOTA_EXHAUSTED", c: { kind: "QUOTA_EXHAUSTED", summary: `limit reported in result: ${msg.slice(0, 80)}` } };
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
  if (t === "turn.failed" || t === "error") {
    const err = obj.error as Record<string, unknown> | undefined;
    const em = (typeof obj.message === "string" ? obj.message : String(err?.message ?? ""));
    const q = quotaFromEpoch((err as { resets_at?: unknown; resets_in_seconds?: unknown })?.resets_at ?? (obj as Record<string, unknown>).resets_at, "turn.failed");
    if (/usage|limit|quota|429|rate/i.test(em) || q) {
      const retry = retryFromSeconds((obj as Record<string, unknown>).resets_in_seconds ?? (err as { resets_in_seconds?: unknown } | undefined)?.resets_in_seconds, "turn.failed");
      return { kind: "QUOTA_EXHAUSTED", c: q ?? retry ?? { kind: "QUOTA_EXHAUSTED", summary: em.slice(0, 100) || "limit reported in structured error" } };
    }
    if (err || em) {
      const auth = /auth|login|api key|widget/i.test(em);
      return { kind: auth ? "AUTH_EXPIRED" : "UNKNOWN_ERROR", c: { kind: auth ? "AUTH_EXPIRED" : "UNKNOWN_ERROR", summary: em.slice(0, 100) || "structured error" } };
    }
  }
  // rate_limits / token_count events
  const rl = (obj.rate_limits ?? obj.rate_limit) as Record<string, unknown> | undefined;
  if (rl && typeof rl === "object") {
    const reset = quotaFromEpoch(rl.primary_window_reset_at ?? rl.secondary_window_reset_at ?? rl.resets_at_seconds ?? rl.resets_at, "rate_limits");
    if (reset) return { kind: "QUOTA_EXHAUSTED", c: reset };
  }

  return { kind: "INFO", c: { kind: "INFO", summary: `structured event ${t || "unknown"}` } };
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
  return out;
}
