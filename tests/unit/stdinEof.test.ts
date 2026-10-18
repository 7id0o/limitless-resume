import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentProcessFactory } from "../../src/supervisor/process.ts";
import { StructuredLogger } from "../../src/logging/logger.ts";

// Bug (found on the REAL provider): stdio ["pipe","pipe","pipe"] kept the child's
// stdin open forever. `codex exec` / `claude -p` read stdin to EOF when it is not
// a tty and hung silently before ever hitting the provider. Headless pipe spawns
// must present an already-EOF stdin ("ignore"). Interactive PTY mode is unaffected.

const CHILD = `
// EOF arrives either as 'end' or as a 'readable' that returns null (how NUL/
// character-device EOFs surface on Windows). The timeout fires only if stdin
// is still open AND flowing-capable — i.e. a genuinely hung headless child.
let done = false;
const fin = () => { if (!done) { done = true; console.log("STDIN-EOF-OK"); } };
process.stdin.on("readable", () => { if (process.stdin.read() === null) fin(); });
process.stdin.on("end", fin);
process.stdin.on("error", () => {});
// Keep the stream flowing; EOF regulars still surface.
process.stdin.resume();
setTimeout(() => { if (!done) { console.log("STDIN-HUNG"); process.exitCode = 7; } process.exitCode = done ? 0 : 7; }, 4000);
`;

describe("headless pipe spawn gives the child an EOF stdin", () => {
  it("a child that signals on stdin 'end' signals immediately and exits clean", async () => {
    const dir = mkdtempSync(join(tmpdir(), "limitless-stdin-"));
    const child = join(dir, "eof-child.mjs");
    writeFileSync(child, CHILD);

    const fac = new AgentProcessFactory(new StructuredLogger({ level: "error", quiet: true, timestamps: false }));
    const { proc, onData, write } = await fac.spawn({
      argv: [process.execPath, child],
      cwd: dir,
      usePty: false,
    } as Parameters<AgentProcessFactory["spawn"]>[0]);

    expect(write).toBeTypeOf("function"); // closure kept for interface compat

    const lines: string[] = [];
    onData(l => lines.push(String(l).trim()));

    const exit = await proc.exited;
    expect(exit.code).toBe(0); // not the 4s hung timeout (would be 7)
    expect(lines).toContain("STDIN-EOF-OK");
    expect(lines).not.toContain("STDIN-HUNG");

    rmSync(dir, { recursive: true, force: true });
  });
});
