/**
 * On Windows, ConPTY reads 0x08 as Ctrl+Backspace (delete word) and 0x7f as
 * plain Backspace. Terminals that deliver a plain Backspace to Node as 0x08
 * (legacy console input) made Backspace erase a whole word inside agent TUIs.
 * The normalizer rewrites standalone 0x08 to 0x7f and leaves every escape
 * sequence — including win32-input-mode key records — untouched, also when
 * split across stdin reads.
 */
import { describe, it, expect } from "vitest";
import { WindowsTtyInputNormalizer } from "../../src/supervisor/terminal.ts";

const ESC = "\x1b";

describe("WindowsTtyInputNormalizer", () => {
  it("rewrites a lone Backspace byte to DEL", () => {
    const n = new WindowsTtyInputNormalizer();
    expect(n.push(Buffer.from([0x08]))).toBe("\x7f");
  });

  it("rewrites Backspace between typed characters and keeps the text", () => {
    const n = new WindowsTtyInputNormalizer();
    expect(n.push("ab\x08c")).toBe("ab\x7fc");
  });

  it("leaves DEL (plain Backspace from modern terminals) unchanged", () => {
    const n = new WindowsTtyInputNormalizer();
    expect(n.push("ab\x7f")).toBe("ab\x7f");
  });

  it("keeps Ctrl+C, Tab, Enter and arrow keys unchanged", () => {
    const n = new WindowsTtyInputNormalizer();
    const keys = "\x03\t\r" + `${ESC}[A${ESC}[B${ESC}OD`;
    expect(n.push(keys)).toBe(keys);
  });

  it("does not touch win32-input-mode key records", () => {
    const n = new WindowsTtyInputNormalizer();
    // Backspace down/up records sent by Windows Terminal when 9001 is on.
    const bs = `${ESC}[8;14;8;1;0;1_${ESC}[8;14;8;0;0;1_`;
    expect(n.push(bs)).toBe(bs);
    // A record carrying 0x08 as its codepoint must not be rewritten either.
    const ctrlH = `${ESC}[72;35;8;1;8;1_`;
    expect(n.push(ctrlH)).toBe(ctrlH);
  });

  it("recognises a win32 record split across reads", () => {
    const n = new WindowsTtyInputNormalizer();
    expect(n.push(`${ESC}[8;14`)).toBe(`${ESC}[8;14`);
    expect(n.push(";8;1;0;1_")).toBe(";8;1;0;1_");
    expect(n.push("\x08")).toBe("\x7f");
  });

  it("keeps bracketed paste markers and their payload", () => {
    const n = new WindowsTtyInputNormalizer();
    const paste = `${ESC}[200~line1\rline2${ESC}[201~`;
    expect(n.push(paste)).toBe(paste);
  });

  it("does not rewrite a control byte inside an OSC string", () => {
    const n = new WindowsTtyInputNormalizer();
    const osc = `${ESC}]0;ti\x08tle\x07`;
    expect(n.push(osc)).toBe(osc);
  });

  it("keeps SS3 sequences intact", () => {
    const n = new WindowsTtyInputNormalizer();
    expect(n.push(`${ESC}OA\x08`)).toBe(`${ESC}OA\x7f`);
  });
});
