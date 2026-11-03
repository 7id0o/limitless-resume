import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentProcessFactory, isPtyAvailable } from "../../src/supervisor/process.ts";
import { StructuredLogger } from "../../src/logging/logger.ts";

// Race: spawn() resolves, but the child can emit before the caller attaches
// onData/onErr. Listeners used to be an empty array at that point, so every
// early line was dropped — including a provider's very first error or a
// one-shot completion marker. Output emitted before attach must be replayed.

const CHILD = `
process.stdout.write("EARLY-STDOUT\\nTAIL-NO-NEWLINE");
process.stderr.write("EARLY-STDERR\\nTAIL-ERR-NO-NEWLINE");
`;

const log = new StructuredLogger({ level: "error", quiet: true, timestamps: false });

describe("early child output is not lost before listeners attach", () => {
  it("pipe: stdout/stderr emitted before (and even after) exit replay on attach", async () => {
    const dir = mkdtempSync(join(tmpdir(), "limitless-early-"));
    const child = join(dir, "early-child.mjs");
    writeFileSync(child, CHILD);

    const fac = new AgentProcessFactory(log);
    const { proc, onData, onErr } = await fac.spawn({
      argv: [process.execPath, child],
      cwd: dir,
      usePty: false,
    } as Parameters<AgentProcessFactory["spawn"]>[0]);

    // Deliberately wait until the child is gone: every byte is already buffered.
    await proc.exited;
    const out: string[] = [];
    const err: string[] = [];
    onData(l => out.push(String(l)));
    onErr(l => err.push(String(l)));

    expect(out).toEqual(["EARLY-STDOUT", "TAIL-NO-NEWLINE"]);
    expect(err).toEqual(["EARLY-STDERR", "TAIL-ERR-NO-NEWLINE"]);

    rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(!isPtyAvailable())("pty: chunks emitted before attach replay on attach", async () => {
    const fac = new AgentProcessFactory(log);
    const { proc, onData } = await fac.spawn({
      argv: [process.execPath, "-e", "process.stdout.write('EARLY-PTY\\n');"],
      cwd: process.cwd(),
      usePty: true,
      streamFormat: "text",
    } as Parameters<AgentProcessFactory["spawn"]>[0]);

    await proc.exited;
    const chunks: string[] = [];
    onData(c => chunks.push(String(c)));
    expect(chunks.join("")).toContain("EARLY-PTY");
  });
});
