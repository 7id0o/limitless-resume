import { describe, it, expect } from "vitest";
import { classify, classifyInteractive, isAutoResumeGrade, kindRequiresUserAttention, AUTO_RESUME_THRESHOLD } from "../../src/detect/classifier.ts";
import { parseResetTime } from "../../src/time/resetTime.ts";

describe("classifier", () => {
  it("A: quota exhaustion text with reset time (codex wording)", () => {
    const ev = classify("codex", "You've hit your usage limit. Limit resets at 4:30 PM.")!;
    expect(ev.kind).toBe("QUOTA_EXHAUSTED");
    expect(ev.confidence).toBeGreaterThanOrEqual(AUTO_RESUME_THRESHOLD);
    expect(isAutoResumeGrade(ev)).toBe(true);
  });

  // Real Codex 0.163.0 prints a typographic apostrophe ("You’ve"), so ASCII
  // rule wording used to miss both the provider-specific rule (headless) and
  // every TUI rule — the quota event was detected late or not at all.
  it("F-curly: typographic apostrophe still matches the codex-specific quota rule", () => {
    const line = "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 10:42 PM.";
    const ev = classify("codex", line)!;
    expect(ev.kind).toBe("QUOTA_EXHAUSTED");
    expect(ev.confidence).toBe(0.95);
    const tui = classifyInteractive("codex", "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro),")!;
    expect(tui.kind).toBe("QUOTA_EXHAUSTED");
    expect(tui.confidence).toBe(0.95);
  });

  // Real-world regression (live codex 0.163.0): Windows strips newlines from the
  // pipe stream, the whole turn arrives as one glued blob, and the reset time
  // ("... or try again at 7:27 PM.") sits at the TAIL — past every head-only
  // bound. The stored raw must preserve the tail so the parser can resolve it.
  it("C-tail: glued blob keeps the reset-time tail; parseResetTime resolves from stored raw", () => {
    const blob =
      "Reading additional input from stdin..." +
      '{"type":"thread.started","thread_id":"01a14f08-a6ef-7431-a342-c40d34d909cd"}' +
      "2026-10-18T12:42:11.705794Z ERROR rmcp::transport::worker: worker quit with fatal: Transport channel closed, when AuthRequired" +
      '{"type":"turn.started"}' +
      '{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Exceeded skills context budget. All skill descriptions were removed and 1097 additional skills were not included."}' +
      '{"type":"error","message":"You\'ve hit your usage limit. Upgrade to Pro, visit https://chatgpt.com/settings/usage to purchase more credits or try again at 7:27 PM."}';
    const ev = classify("codex", blob)!;
    expect(ev.kind).toBe("QUOTA_EXHAUSTED");
    expect(ev.requiresReset).toBe(true);
    expect(ev.raw).toContain("7:27 PM");
    const parsed = parseResetTime(ev.raw!, Date.now(), { wallClockAssumesLocal: true });
    expect(parsed.atMs).toBeDefined();
    expect(parsed.basis).toBe("provider-local-clock");
  });

  it("structured quota events outrank text rules", () => {
    const ev = classify("codex", "You've hit your usage limit.", [
      { kind: "QUOTA_EXHAUSTED", resetAtMs: Date.now() + 3000, summary: "structured" },
    ])!;
    expect(ev.source).toBe("structured");
    expect(ev.resetAtMs).toBeDefined();
  });

  it("B: transient rate limit distinct from subscription quota", () => {
    const ev = classify("gemini", "Rate limit exceeded. Too many requests.")!;
    expect(ev.kind).toBe("RATE_LIMIT_TRANSIENT");
  });

  it("gemini 429 RESOURCE_EXHAUSTED maps to quota", () => {
    const ev = classify("gemini", "429 RESOURCE_EXHAUSTED: quota exceeded for quota metric.")!;
    expect(ev.kind).toBe("QUOTA_EXHAUSTED");
  });

  it("G: approval prompt is detected and flagged for user", () => {
    const ev = classify("claude", "Do you want to proceed? [y/n]")!;
    expect(ev.kind).toBe("APPROVAL_REQUIRED");
    expect(kindRequiresUserAttention(ev.kind)).toBe(true);
  });

  it("D: authentication failure", () => {
    const ev = classify("codex", "Not logged in. Please run `codex login`.")!;
    expect(ev.kind).toBe("AUTH_EXPIRED");
  });

  it("D-negative: MCP/rmcp transport auth noise is not a provider session expiry", () => {
    const blob = "2026-10-18T12:42:11.705794Z ERROR rmcp::transport::worker: worker quit with fatal: Transport channel closed, when AuthRequired";
    expect(classify("codex", blob)).toBeNull();
    expect(classifyInteractive("codex", blob)).toBeNull();
  });

  it("D-negative: PowerShell NativeCommandError wrapper does not park the session", () => {
    const line = "NativeCommandError: authentication required";
    expect(classify("claude", line)).toBeNull();
    expect(classifyInteractive("claude", line)).toBeNull();
  });

  it("D: real provider auth expiry still classifies after the negative guard", () => {
    expect(classify("codex", "Not logged in. Please run `codex login`.")?.kind).toBe("AUTH_EXPIRED");
    expect(classifyInteractive("claude", "Please log in to continue")?.kind).toBe("AUTH_EXPIRED");
  });

  it("F: context window exhaustion is not treated as a subscription reset", () => {
    const ev = classify("claude", "Request failed: maximum context length exceeded")!;
    expect(ev.kind).toBe("CONTEXT_EXHAUSTED");
  });

  it("I: unknown error stays unclassifiable", () => {
    const ev = classify("codex", "some unstructured gibberish happened") === null;
    expect(ev).toBe(true);
    const ev2 = classify("codex", "error: something unexpected")!;
    expect(ev2.kind).toBe("UNKNOWN_ERROR");
    expect(isAutoResumeGrade(ev2)).toBe(false);
  });

  it("network failures classify as C", () => {
    const ev = classify("claude", "fetch failed: ECONNRESET")!;
    expect(ev.kind).toBe("NETWORK");
  });

  it("weak/garbled text does not auto-resume", () => {
    const ev = classify("codex", "the limit wasn't reached today, no worries at all.");
    // should not match any strong pattern
    if (ev) expect(isAutoResumeGrade(ev)).toBe(false);
  });

  it("Retry-After headers produce transient classification with delay", () => {
    const ev = classify("codex", "upstream 429", undefined, 25)!;
    expect(ev.kind).toBe("RATE_LIMIT_TRANSIENT");
    expect(ev.retryAfterMs).toBe(25_000);
  });

  it("completion detection", () => {
    const ev = classify("gemini", "Task completed successfully.")!;
    expect(ev.kind).toBe("COMPLETED");
  });
});
