/**
 * The interactive chat tail must keep the last text of a session without
 * blocking the terminal, without growing without a limit, and without ever
 * throwing. The enhancer then reads that side file instead of the supervisor
 * log.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatTail, CHAT_TAIL_LIMITS, chatLogPath } from "../../src/supervisor/chatTail.ts";
import { readTranscriptFacts } from "../../src/prompt/transcript.ts";

let root: string;

beforeAll(() => { root = mkdtempSync(join(tmpdir(), "limitless-chat-tail-")); });
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

describe("ChatTail", () => {
  it("writes the chat text of the session to a side file", () => {
    const base = join(root, "codex-1.log");
    const tail = new ChatTail(base);
    tail.push("First line of the chat\n");
    tail.push("The invoice total is wrong\n");
    tail.close();
    const file = chatLogPath(base);
    expect(file).toBe(`${base}.chat`);
    expect(readFileSync(file, "utf8")).toContain("The invoice total is wrong");
  });

  it("flushes once when asked and keeps writing after that", () => {
    const base = join(root, "codex-2.log");
    const tail = new ChatTail(base);
    tail.push("one\n");
    tail.flush();
    tail.push("two\n");
    tail.close();
    const text = readFileSync(chatLogPath(base), "utf8");
    expect(text).toBe("one\ntwo\n");
    // A closed tail accepts nothing more.
    tail.push("three\n");
    expect(readFileSync(chatLogPath(base), "utf8")).toBe("one\ntwo\n");
  });

  it("keeps the file bounded", () => {
    const base = join(root, "codex-3.log");
    const tail = new ChatTail(base);
    const block = "x".repeat(CHAT_TAIL_LIMITS.MAX_FILE_BYTES);
    for (let i = 0; i < 4; i++) { tail.push(block); tail.flush(); }
    tail.close();
    const size = readFileSync(chatLogPath(base), "utf8").length;
    expect(size).toBeLessThanOrEqual(CHAT_TAIL_LIMITS.MAX_FILE_BYTES * 2);
  });

  it("does nothing harmful for an unwritable path", () => {
    const tail = new ChatTail(join(root, "missing", "deep", "file.log.chat"));
    expect(() => { tail.push("hello\n"); tail.close(); }).not.toThrow();
  });
});

describe("readTranscriptFacts with a chat side file", () => {
  it("prefers the real chat over the supervisor log", () => {
    const base = join(root, "codex-4.log");
    writeFileSync(base, "2026-12-28T10:00:00.000Z INFO state {\"to\":\"RUNNING\"}\n");
    const tail = new ChatTail(base);
    tail.push("I moved the rounding into src/lib/money.ts.\n");
    tail.close();
    expect(existsSync(chatLogPath(base))).toBe(true);
    const facts = readTranscriptFacts(base);
    expect(facts.read).toBe(true);
    expect(facts.lines).toEqual(["I moved the rounding into src/lib/money.ts."]);
  });
});
