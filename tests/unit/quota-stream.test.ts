/**
 * Phase-7 unit regressions (spec Test G/H/I, Phases 1.5/1.7).
 * Pure functions: no provider, no network, no quota.
 */
import { describe, it, expect } from "vitest";
import { classify } from "../../src/detect/classifier.ts";
import { extractStructured, splitStructuredSegments, stripStructuredSegments } from "../../src/providers/structured.ts";
import { drainStreamBuffer, Utf8ChunkDecoder } from "../../src/supervisor/streamBuffer.ts";
import { parseResetTime } from "../../src/time/resetTime.ts";

describe("quota classification", () => {
  // Real-world regression (live codex 0.163.0 on Windows): pipe redirection
  // strips every newline, so `exec --json` output arrives as one glued blob
  // with stderr text in front. The thread.started object inside it MUST still
  // be recovered (resume needs the exact thread id).
  it("newline-stripped JSONL: splitStructuredSegments recovers glued objects incl. thread id", () => {
    const blob =
      "Reading additional input from stdin..." +
      '{"type":"thread.started","thread_id":"01a14f08-a6ef-7431-a342-c40d34d909cd"}' +
      "2026-10-18T12:42:11.705794Z ERROR rmcp::transport::worker: worker quit with fatal: Transport channel closed" +
      '{"type":"turn.started"}' +
      '{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Exceeded skills context budget."}' +
      '{"type":"error","message":"You\'ve hit your usage limit. ... or try again at 7:27 PM."}';
    const segs = splitStructuredSegments(blob);
    const joined = segs.join("|");
    expect(joined).toContain("01a14f08");
    expect(joined).toContain("thread.started");
    expect(joined).toContain("usage limit");

    const thread = segs.map(s => extractStructured("codex", s)).flatMap(e => e.sessionRefs);
    expect(thread).toContain("01a14f08-a6ef-7431-a342-c40d34d909cd");

    // Recoverable objects are recovered even with prose glued at the front;
    // unknown schema types yield no session refs (INFO-only in the classifier).
    expect(splitStructuredSegments(`x{"a":1}`)).toEqual([`{"a":1}`]);
    const clean = JSON.stringify({ type: "turn.completed" });
    expect(extractStructured("codex", clean).sessionRefs).toEqual([]); // still parses cleanly
  });

  // Real-world regression (live codex 0.163.0, 2026-10-31): `item.completed`
  // is an envelope for ANY item, including error items. Its literal text used
  // to satisfy the `completed` rule and persisted a spurious COMPLETED event.
  it("structured item.completed error is not a completion", () => {
    const line = '{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Exceeded skills context budget."}}';
    const ext = extractStructured("codex", line);
    expect(ext.candidates.map(c => c.kind)).not.toContain("COMPLETED");
    const ev = classify("codex", line, ext.candidates.filter(c => c.kind !== "INFO"));
    expect(ev?.kind).not.toBe("COMPLETED");
    expect(ev).toBeNull(); // ordinary item errors stay INFO, not UNKNOWN_ERROR noise
  });

  // Live codex 0.163.0 regression (2026-11-03): a command_execution item printed
  // the classifier's own event JSON, whose summary contains the literal
  // `/backoff|backing off/i` rule. The text fallback then matched command output
  // and persisted a spurious RATE_LIMIT_TRANSIENT event.
  it("structured command output is never scanned by textual rules", () => {
    const line = JSON.stringify({
      type: "item.completed",
      item: {
        id: "item_1",
        type: "command_execution",
        command: 'git grep -n "backoff|backing off" src',
        aggregated_output: '{"kind":"RATE_LIMIT_TRANSIENT","summary":"rate limit transient (rule: /backoff|backing off/i)"}',
        exit_code: 0,
        status: "completed",
      },
    });
    const ext = extractStructured("codex", line);
    const ev = classify("codex", line, ext.candidates.filter(c => c.kind !== "INFO"));
    expect(ev).toBeNull();
  });

  it("glued command output is stripped before text rules run", () => {
    const blob =
      "Reading additional input from stdin..." +
      JSON.stringify({
        type: "item.completed",
        item: { type: "command_execution", aggregated_output: "backoff|backing off", status: "completed" },
      }) +
      "plain prose after the payload";
    expect(stripStructuredSegments(blob)).toBe("Reading additional input from stdin... plain prose after the payload");
  });

  it("item.completed error with quota wording maps to exhaustion and keeps reset text", () => {
    const line = JSON.stringify({
      type: "item.completed",
      item: { type: "error", message: "You've hit your usage limit. Try again at 7:27 PM." },
    });
    const ext = extractStructured("codex", line);
    const ev = classify("codex", line, ext.candidates.filter(c => c.kind !== "INFO"));
    expect(ev?.kind).toBe("QUOTA_EXHAUSTED");
    expect(ev?.requiresReset).toBe(true);
    expect(ev?.raw).toContain("7:27 PM");
  });

  it("item.completed error with context wording maps to context exhaustion", () => {
    const line = JSON.stringify({
      type: "item.completed",
      item: { type: "error", message: "context window exceeded" },
    });
    const ext = extractStructured("codex", line);
    const ev = classify("codex", line, ext.candidates.filter(c => c.kind !== "INFO"));
    expect(ev?.kind).toBe("CONTEXT_EXHAUSTED");
  });

  it("structured turn.completed still completes", () => {
    const line = JSON.stringify({ type: "turn.completed" });
    const ext = extractStructured("codex", line);
    const ev = classify("codex", line, ext.candidates.filter(c => c.kind !== "INFO"));
    expect(ev?.kind).toBe("COMPLETED");
  });

  // Test G — rate-limit telemetry is NOT exhaustion.
  it("rate_limits telemetry with remaining allowance stays INFO and keeps the reset metadata", () => {
    const line = JSON.stringify({
      type: "rate_limits",
      rate_limits: { primary_window_used_percent: 40, primary_window_reset_at: Math.floor(Date.now() / 1000) + 300 },
    });
    const ext = extractStructured("codex", line);
    const ev = classify("codex", line, ext.candidates);
    expect(ev?.kind).toBe("INFO");
    expect(ev?.summary).toMatch(/no exhaustion/);
  });

  it("a truly full window (used 100%) is exhaustion with the provider reset epoch", () => {
    const resetAt = Math.floor(Date.now() / 1000) + 600;
    const line = JSON.stringify({
      type: "rate_limits",
      rate_limits: { primary_window_used_percent: 100, primary_window_reset_at: resetAt },
    });
    const ev = classify("codex", line, extractStructured("codex", line).candidates);
    expect(ev?.kind).toBe("QUOTA_EXHAUSTED");
    expect(ev?.resetAtMs).toBe(resetAt * 1000);
  });

  // Live codex 0.180.0 shape: windows are nested objects with
  // { used_percent, window_minutes, resets_at }.
  it("codex 0.180 nested rate_limits: a full secondary window wins with its own reset", () => {
    const primaryReset = Math.floor(Date.now() / 1000) + 3600;
    const secondaryReset = Math.floor(Date.now() / 1000) + 10080 * 60;
    const line = JSON.stringify({
      type: "rate_limits",
      rate_limits: {
        limit_id: "codex",
        primary: { used_percent: 94, window_minutes: 300, resets_at: primaryReset },
        secondary: { used_percent: 100, window_minutes: 10080, resets_at: secondaryReset },
        plan_type: "plus",
      },
    });
    const ev = classify("codex", line, extractStructured("codex", line).candidates);
    expect(ev?.kind).toBe("QUOTA_EXHAUSTED");
    expect(ev?.resetAtMs).toBe(secondaryReset * 1000);
  });

  it("codex 0.180 nested rate_limits with no full window stays INFO", () => {
    const line = JSON.stringify({
      type: "rate_limits",
      rate_limits: {
        primary: { used_percent: 40, window_minutes: 300, resets_at: Math.floor(Date.now() / 1000) + 300 },
        secondary: { used_percent: 55, window_minutes: 10080, resets_at: Math.floor(Date.now() / 1000) + 10080 * 60 },
      },
    });
    const ev = classify("codex", line, extractStructured("codex", line).candidates);
    expect(ev?.kind).toBe("INFO");
    expect(ev?.summary).toMatch(/no exhaustion/);
  });

  it("live codex 0.180 limit line: bare error type is classified, dated reset parses, label is not opencode", () => {
    const now = new Date();
    const reset = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 2, 9, 12, 0);
    const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][reset.getMonth()];
    const message = `You\u2019ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at ${month} ${reset.getDate()}th, ${reset.getFullYear()} 9:12 AM.`;
    const line = JSON.stringify({ type: "error", message });
    const ev = classify("codex", line, extractStructured("codex", line).candidates);
    expect(ev?.kind).toBe("QUOTA_EXHAUSTED");
    expect(ev?.requiresReset).toBe(true);
    expect(ev?.summary).not.toMatch(/opencode/i);
    const parsed = ev?.raw ? parseResetTime(ev.raw, Date.now(), { wallClockAssumesLocal: true }) : undefined;
    expect(parsed?.atMs).toBe(reset.getTime());
  });

  it("HTTP 429 with retry-after is transient, not subscription exhaustion", () => {
    const line = JSON.stringify({
      type: "turn.failed",
      message: "429 too many requests",
      resets_in_seconds: 30,
    });
    const ev = classify("codex", line, extractStructured("codex", line).candidates);
    expect(ev?.kind).toBe("RATE_LIMIT_TRANSIENT");
    expect(ev?.retryAfterMs).toBe(30_000);
  });

  it("explicit usage-limit wording IS subscription exhaustion", () => {
    const line = JSON.stringify({ type: "turn.failed", message: "You've hit your usage limit." });
    const ev = classify("codex", line, extractStructured("codex", line).candidates);
    expect(ev?.kind).toBe("QUOTA_EXHAUSTED");
  });

  // Vague wording cannot schedule recovery without a resolvable reset time.
  it("'try again in …' without a resolvable time is gated (requiresReset)", () => {
    const line = "Error: usage limit reached. Please try again in a few minutes.";
    const ev = classify("codex", line);
    expect(ev?.kind).toBe("QUOTA_EXHAUSTED");
    expect(ev?.requiresReset).toBe(true);
    // The gate protocol: no resolvable time → supervisor must NOT auto-recover.
    const parsed = ev?.raw ? parseResetTime(ev.raw, Date.now(), { wallClockAssumesLocal: true }) : undefined;
    expect(parsed?.atMs).toBeUndefined();
  });

  // Test H — the complete reset-time message is preserved, not just the phrase.
  it("text reset times survive: full message preserved and parsed", () => {
    const line = "You've hit your usage limit. Usage will reset at 4:30 PM today.";
    const ev = classify("codex", line);
    expect(ev?.kind).toBe("QUOTA_EXHAUSTED");
    expect(ev?.raw).toContain("4:30 PM");       // complete message retained
    // Fixed morning time: with Date.now() this test failed for the rest of
    // the day once the local clock passed 4:30 PM.
    const now = new Date(2026, 0, 15, 9, 0, 0).getTime();
    const parsed = parseResetTime(ev!.raw!, now, { wallClockAssumesLocal: true });
    expect(parsed?.atMs).toBeDefined();
    expect(parsed?.atMs!).toBeGreaterThan(now);
  });

  it("relative 'in 45 minutes' reset wording parses", () => {
    const parsed = parseResetTime("quota exceeded; resets in 45 minutes", Date.now(), { wallClockAssumesLocal: true });
    expect(parsed?.atMs).toBeGreaterThan(Date.now());
    expect(parsed?.atMs! - Date.now()).toBeGreaterThan(40 * 60_000);
  });
});

describe("stream reconstruction", () => {
  it("handles CRLF line endings", () => {
    expect(drainStreamBuffer("a\r\nb\r\n")).toEqual({ lines: ["a", "b"], rest: "" });
  });

  it("reassembles a JSON object fragmented across chunks (no newline at all)", () => {
    let buf = "";
    const feed = (s: string) => {
      buf += s;
      const r = drainStreamBuffer(buf);
      buf = r.rest;
      return r.lines;
    };
    const all: string[] = [];
    all.push(...feed('{"type":"thr'));
    all.push(...feed('ead.started","thread'));
    all.push(...feed('_id":"x1"}'));
    expect(JSON.parse(all.find(l => l.startsWith("{"))!)).toEqual({ type: "thread.started", thread_id: "x1" });
    expect(buf).toBe("");
  });

  it("keeps a partial line buffered until complete; flush emits it", () => {
    let buf = drainStreamBuffer("partial text without newline").rest;
    expect(buf).toBe("partial text without newline");
    const final = drainStreamBuffer(buf);
    expect(final.lines).toEqual([]);
    expect(final.rest).toBe("partial text without newline");
  });

  it("multiple JSON records in one chunk are all emitted", () => {
    const r = drainStreamBuffer('{"a":1}{"b":2}\n{"c":3}');
    expect(r.lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
    expect(r.rest).toBe("");
  });

  it("UTF-8 multi-byte characters split across chunks survive", () => {
    const dec = new Utf8ChunkDecoder();
    const bytes = Buffer.from("héllo ✓ 完成", "utf8");
    const cut1 = bytes.subarray(0, 5);   // inside the é / ✓ boundary zone
    const cut2 = bytes.subarray(5, 12);  // inside ✓ or 完
    const out = dec.feed(cut1) + dec.feed(cut2) + dec.feed(bytes.subarray(12)) + dec.final();
    expect(out).toBe("héllo ✓ 完成");
  });

  it("UTF-8 decoder flushes exactly once", () => {
    const dec = new Utf8ChunkDecoder();
    const a = dec.feed(Buffer.from([0xf0, 0x9f]));            // partial emoji
    const b = dec.feed(Buffer.from([0x91, 0x8d]));            // completes it (👍 U+1F44D)
    const c = dec.final();
    expect(a + b + c).toBe("👍");
  });
});
