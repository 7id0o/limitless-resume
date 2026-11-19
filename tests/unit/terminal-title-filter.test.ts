/**
 * The agent TUI repaints its own OSC 0/1/2 window title continuously. If those
 * bytes reach the real terminal they overwrite the supervisor's reset clock.
 * The filter must strip exactly those sequences — chunk-safely — and preserve
 * every other ANSI byte (colors, hyperlinks, clipboard).
 */
import { describe, it, expect } from "vitest";
import { TerminalTitleFilter } from "../../src/supervisor/terminal.ts";

const ESC = "\x1b";
const BEL = "\x07";

describe("TerminalTitleFilter", () => {
  it("strips a BEL-terminated title", () => {
    const f = new TerminalTitleFilter();
    expect(f.push(`a${ESC}]0;Codex — working${BEL}b`)).toBe("ab");
  });

  it("strips a string-terminated title", () => {
    const f = new TerminalTitleFilter();
    expect(f.push(`a${ESC}]2;Codex${ESC}\\b`)).toBe("ab");
  });

  it("strips OSC 1 icon titles too", () => {
    const f = new TerminalTitleFilter();
    expect(f.push(`${ESC}]1;icon${BEL}x`)).toBe("x");
  });

  it("preserves OSC 8 hyperlinks and OSC 52 clipboard data", () => {
    const f = new TerminalTitleFilter();
    const link = `${ESC}]8;;https://example.com${BEL}label${ESC}]8;;${BEL}`;
    expect(f.push(link)).toBe(link);
    const clip = `${ESC}]52;c;YWJj${BEL}`;
    expect(f.push(clip)).toBe(clip);
  });

  it("preserves CSI colors and plain text", () => {
    const f = new TerminalTitleFilter();
    const sgr = `${ESC}[31mred${ESC}[0m`;
    expect(f.push(sgr)).toBe(sgr);
    expect(f.push("plain")).toBe("plain");
  });

  it("reassembles a title split across chunk boundaries", () => {
    const f = new TerminalTitleFilter();
    expect(f.push(`a${ESC}]0;Co`)).toBe("a");
    expect(f.push("dex — running")).toBe("");
    expect(f.push(`${BEL}b`)).toBe("b");
  });

  it("keeps an incomplete prefix pending instead of emitting it early", () => {
    const f = new TerminalTitleFilter();
    expect(f.push(`x${ESC}`)).toBe("x");
    expect(f.push("]")).toBe("");
    expect(f.push(`2;done${BEL}y`)).toBe("y");
  });

  it("does not touch a split non-title OSC", () => {
    const f = new TerminalTitleFilter();
    expect(f.push(`${ESC}]5`)).toBe(`${ESC}]5`);
    expect(f.push(`2;c;YWJj${BEL}`)).toBe(`2;c;YWJj${BEL}`);
  });

  it("emits flush-held plain bytes but drops an unfinished title", () => {
    const f = new TerminalTitleFilter();
    f.push(`ok${ESC}]0;never finis`);
    expect(f.flush()).toBe("");
    const g = new TerminalTitleFilter();
    expect(g.push(`tail${ESC}`)).toBe("tail");
    expect(g.flush()).toBe(ESC);
  });

  it("handles a string terminator split across chunks", () => {
    const f = new TerminalTitleFilter();
    expect(f.push(`a${ESC}]2;done${ESC}`)).toBe("a");
    expect(f.push("\\b")).toBe("b");
  });
});
