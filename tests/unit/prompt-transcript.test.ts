/**
 * The chat reader must give the brief the last real lines of a session log and
 * nothing else: no supervisor JSON, no ANSI escapes, no secrets, no duplicate
 * lines. A missing or empty log is a normal state, not an error.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EMPTY_TRANSCRIPT, filesInText, readTranscriptFacts, TRANSCRIPT_LIMITS } from "../../src/prompt/transcript.ts";

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "limitless-transcript-"));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function log(name: string, body: string): string {
  const path = join(root, name);
  writeFileSync(path, body);
  return path;
}

describe("readTranscriptFacts", () => {
  it("keeps the chat lines and drops supervisor and node noise", () => {
    const path = log("mixed.log", [
      "2026-12-28T10:00:00.001Z INFO launching agent {\"sessionId\":\"abc\"}",
      "I changed src/lib/money.ts and the invoice total is now correct.",
      "(node:63504) ExperimentalWarning: SQLite is an experimental feature",
      "Usage limit reached — supervision maintained — next attempt at 07:29PM local",
      "🔔 [LIMITLESS RESUME] Usage limit reached — supervision maintained",
      "2026-12-28T10:01:00.000Z WARN waiting for user {\"reason\":\"quota\"}",
      "",
    ].join("\n"));
    const facts = readTranscriptFacts(path);
    expect(facts.read).toBe(true);
    expect(facts.lines).toContain("I changed src/lib/money.ts and the invoice total is now correct.");
    expect(facts.lines.some(l => l.includes("INFO launching agent"))).toBe(false);
    expect(facts.lines.some(l => l.includes("ExperimentalWarning"))).toBe(false);
    expect(facts.notices[0]).toContain("[LIMITLESS RESUME]");
  });

  it("strips ANSI escapes and repeats, and caps the number of lines", () => {
    const body = Array.from({ length: 20 }, (_, i) => `\u001b[32mline ${i}\u001b[0m`).join("\r\n") + "\r\nline 19\r\n";
    const facts = readTranscriptFacts(log("ansi.log", body));
    expect(facts.lines.every(l => !l.includes("\u001b"))).toBe(true);
    expect(facts.lines).toEqual(facts.lines.filter((l, i, all) => all.indexOf(l) === i));
    expect(facts.lines.length).toBe(TRANSCRIPT_LIMITS.MAX_KEPT_LINES);
    expect(facts.lines[facts.lines.length - 1]).toBe("line 19");
  });

  it("redacts a secret shape instead of copying it", () => {
    const facts = readTranscriptFacts(log("secret.log", "export API_KEY=sk-live-abcdef123456 and retry\n"));
    expect(facts.read).toBe(true);
    expect(facts.lines.join(" ")).not.toContain("sk-live-abcdef123456");
  });

  it("returns an empty result for a missing, empty or unknown log", () => {
    expect(readTranscriptFacts(undefined)).toEqual(EMPTY_TRANSCRIPT);
    expect(readTranscriptFacts(join(root, "nope.log"))).toEqual(EMPTY_TRANSCRIPT);
    expect(readTranscriptFacts(log("empty.log", ""))).toEqual(EMPTY_TRANSCRIPT);
  });
});

describe("filesInText", () => {
  const files = ["src/lib/money.ts", "src/pages/InvoiceCreate.tsx", "README.md", "index.ts"];

  it("finds the real paths the chat named", () => {
    const found = filesInText(["I changed src/lib/money.ts and src/pages/InvoiceCreate.tsx"], files);
    expect(found).toContain("src/lib/money.ts");
    expect(found).toContain("src/pages/InvoiceCreate.tsx");
    expect(found).not.toContain("README.md");
  });

  it("does not match a short bare name that appears everywhere", () => {
    const found = filesInText(["open index.ts and README.md"], files);
    expect(found).not.toContain("index.ts");
    expect(found).toContain("README.md");
  });

  it("returns nothing without text or files", () => {
    expect(filesInText([], files)).toEqual([]);
    expect(filesInText(["src/lib/money.ts"], [])).toEqual([]);
  });
});
