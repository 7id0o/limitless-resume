import { describe, it, expect } from "vitest";
import { classify, isAutoResumeGrade, kindRequiresUserAttention, AUTO_RESUME_THRESHOLD } from "../../src/detect/classifier.ts";

describe("classifier", () => {
  it("A: quota exhaustion text with reset time (codex wording)", () => {
    const ev = classify("codex", "You've hit your usage limit. Limit resets at 4:30 PM.")!;
    expect(ev.kind).toBe("QUOTA_EXHAUSTED");
    expect(ev.confidence).toBeGreaterThanOrEqual(AUTO_RESUME_THRESHOLD);
    expect(isAutoResumeGrade(ev)).toBe(true);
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
