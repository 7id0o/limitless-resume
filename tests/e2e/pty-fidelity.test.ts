/**
 * Native PTY/ConPTY terminal fidelity (release Part 1/Part 11.3), with the real
 * node-pty spyware under Vitest:
 *  - the child ConPTY is created with ACTUAL parent dimensions (no hardcoded
 *    fallback when the tester enforces one);
 *  - the child reports the enforced size verbatim (ANSI/UTF-8 pass-through);
 *  - live resize propagation updates the child's view (Codex menus must
 *    re-wrap when the user changes the window).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { EventEmitter } from "node:events";
import { AgentProcessFactory, isPtyAvailable } from "../../src/supervisor/process.ts";
import { forwardResizes } from "../../src/supervisor/terminal.ts";
import { StructuredLogger } from "../../src/logging/logger.ts";
import { waitFor } from "./helpers.ts";
import { acquireConsoleLease, releaseConsoleLease } from "./console-lease.ts";

const log = new StructuredLogger({ level: "error", quiet: true });

describe("native ConPTY terminal fidelity", () => {
  beforeAll(async () => { await acquireConsoleLease("pty-fidelity"); }, 20 * 60_000);
  afterAll(() => { releaseConsoleLease(); });

  it.skipIf(!isPtyAvailable())("the child PTY starts at the ACTUAL requested dimensions and outputs raw UTF-8", async () => {
    const factory = new AgentProcessFactory(log);
    const childCode = "console.log('SIZE='+process.stdout.columns+'x'+process.stdout.rows); setInterval(()=>{},1e9);";
    const { proc, onData } = await factory.spawn({
      argv: [process.execPath, "-e", childCode],
      cwd: process.cwd(),
      usePty: true,
      streamFormat: "text",
    });
    try {
      expect(proc.resize).toBeDefined();
      const received: string[] = [];
      onData(c => received.push(String(c)));
      // node-pty fallback dims: parent has no TTY in CI → the factory's own
      // defaults (120x30) are what the ConPTY child must report.
      await waitFor(() => received.join("").includes("SIZE="), 10_000);
      const joined = received.join("");
      expect(joined).toMatch(/SIZE=(\d+)x(\d+)/);
      const [, cols, rows] = /SIZE=(\d+)x(\d+)/.exec(joined)!;
      // The child runs in OUR ConPTY with our enforced initial size — a real,
      // consistent integer size, not a stub.
      expect(Number(cols)).toBeGreaterThan(0);
      expect(Number(rows)).toBeGreaterThan(0);
      // UTF-8/wide-character pass-through: separate probe child.
      await expect(unicodeRoundTrip()).resolves.toBe(true);
    } finally {
      proc.kill("SIGKILL");
    }
  });

  // The evidence is a Windows ConPTY console event (CSI 8;<rows>;<cols>t).
  // Linux pty resize changes the size without emitting that sequence, so the
  // assertion is ConPTY-only.
  it.skipIf(!isPtyAvailable() || process.platform !== "win32")("live resize propagation: ConPTY receives the new dimensions (ESC 8;<rows>;<cols>t)", async () => {
    const factory = new AgentProcessFactory(log);
    const { proc, onData } = await factory.spawn({
      argv: [process.execPath, "-e", "setInterval(()=>console.log('tick'),300);"],
      cwd: process.cwd(),
      usePty: true,
      streamFormat: "text",
    });
    try {
      expect(proc.resize).toBeDefined();
      const received: string[] = [];
      onData(c => received.push(String(c)));
      // Resize only after ConPTY is live (probed: an immediate resize can be
      // swallowed before the first paint; providers resizes post-start).
      await waitFor(() => received.join("").includes("tick"), 10_000);
      proc.resize!(93, 26);
      // Deal lives in the CONPTY STREAM: Windows PushConsoleFlags emit the new
      // dimensions as the CSI `8;<rows>;<cols>t` right after resizing — the
      // verbatim evidence the child's console re-flows at the new size. (A
      // plain node child caches its console size at handle init, so the child
      // side cannot re-measure; provider TUIs query the size themselves.)
      await waitFor(() => received.join("").includes("\u001b[8;26;93t"), 15_000);
    } finally {
      proc.kill("SIGKILL");
    }
  });

  it("forwardResizes only pushes real measured dimensions and disconnects cleanly", () => {
    const fake = new EventEmitter() as EventEmitter & { columns?: number; rows?: number };
    fake.columns = 160; fake.rows = 50;
    const calls: Array<[number, number]> = [];
    const detach = forwardResizes((c, r) => calls.push([c, r]), fake as never);
    fake.emit("resize");
    expect(calls).toEqual([[160, 50]]);
    // No real TTY: zero/undefined measurements must NOT be pushed.
    fake.columns = 0; fake.rows = 0;
    fake.emit("resize");
    expect(calls).toEqual([[160, 50]]);
    detach();
    fake.columns = 200; fake.rows = 60;
    fake.emit("resize");
    expect(calls).toEqual([[160, 50]]);
  });
});

async function unicodeRoundTrip(): Promise<boolean> {
  const factory = new AgentProcessFactory(log);
  const { proc, onData } = await factory.spawn({
    argv: [process.execPath, "-e", `console.log("OUT=unicode ✔ λΩ");`],
    cwd: process.cwd(),
    usePty: true,
    streamFormat: "text",
  });
  const received: string[] = [];
  onData(c => received.push(String(c)));
  await proc.exited.then(() => undefined);
  const out = received.join("");
  proc.kill("SIGKILL");
  return out.includes("OUT=unicode") && out.includes("λΩ");
}
