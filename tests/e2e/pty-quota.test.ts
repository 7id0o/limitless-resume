import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { AgentProcessFactory, isPtyAvailable } from "../../src/supervisor/process.ts";
import { InteractiveEventAccumulator } from "../../src/detect/interactiveAccumulator.ts";
import type { ProviderId } from "../../src/detect/rules.ts";
import { StructuredLogger } from "../../src/logging/logger.ts";
import { waitFor } from "./helpers.ts";
import { acquireConsoleLease, releaseConsoleLease } from "./console-lease.ts";

const log = new StructuredLogger({ level: "error", quiet: true });

function ordinal(n: number): string {
  if (n % 100 >= 11 && n % 100 <= 13) return `${n}th`;
  if (n % 10 === 1) return `${n}st`;
  if (n % 10 === 2) return `${n}nd`;
  if (n % 10 === 3) return `${n}rd`;
  return `${n}th`;
}

function nextResetLabel(now: number): { label: string; atMs: number } {
  const target = new Date(now + 2 * 60 * 60 * 1000);
  target.setSeconds(0, 0);
  if (target.getTime() <= now + 60_000) target.setMinutes(target.getMinutes() + 1);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const hour12 = target.getHours() % 12 || 12;
  const ampm = target.getHours() < 12 ? "AM" : "PM";
  const label = `${months[target.getMonth()]} ${ordinal(target.getDate())}, ${target.getFullYear()} ${hour12}:${String(target.getMinutes()).padStart(2, "0")} ${ampm}`;
  return { label, atMs: target.getTime() };
}

describe("authentic ConPTY quota output", () => {
  beforeAll(async () => { await acquireConsoleLease("pty-quota"); }, 20 * 60_000);
  afterAll(() => { releaseConsoleLease(); });

  it.skipIf(!isPtyAvailable())("chunked ANSI quota text through a real PTY yields one reset-aware event", async () => {
    const { label, atMs } = nextResetLabel(Date.now());
    const esc = "\\x1b";
    const childCode = [
      `const label = ${JSON.stringify(label)};`,
      `setTimeout(() => process.stdout.write("${esc}[31mYou've hit your usage limit. ${esc}[0m"), 20);`,
      `setTimeout(() => process.stdout.write("Try again at " + label + ".\\r\\n"), 80);`,
      `setTimeout(() => process.stdout.write("${esc}[31mYou've hit your usage limit. Try again at " + label + ".${esc}[0m\\r\\n"), 200);`,
      `setInterval(() => {}, 1e9);`,
    ].join("\n");

    const factory = new AgentProcessFactory(log);
    const { proc, onData } = await factory.spawn({
      argv: [process.execPath, "-e", childCode],
      cwd: process.cwd(),
      usePty: true,
      streamFormat: "text",
    });

    const acc = new InteractiveEventAccumulator(() => "codex" as ProviderId);
    const events: Array<{ kind: string; resetAtMs?: number; resetBasis?: string; raw?: string }> = [];
    let lineBuf = "";
    onData(chunk => {
      const pending = (lineBuf + chunk).slice(-8000);
      const lines = pending.split(/\r?\n/);
      lineBuf = lines.pop()!;
      for (const line of lines) {
        if (line.trim().length === 0) continue;
        const ev = acc.push(line);
        if (ev) events.push(ev as (typeof events)[number]);
      }
    });

    try {
      await waitFor(() => events.length > 0, 15_000);
      expect(events).toHaveLength(1);
      const ev = events[0]!;
      expect(ev.kind).toBe("QUOTA_EXHAUSTED");
      expect(ev.resetAtMs).toBe(atMs);
      expect(ev.resetBasis).toBe("provider-local-clock");
      expect(ev.raw).toContain("You've hit your usage limit");
      expect(ev.raw).toContain(label);
      await new Promise(r => setTimeout(r, 400));
      expect(events).toHaveLength(1);
      expect(acc.flush()).toBeNull();
    } finally {
      proc.kill("SIGKILL");
    }
  });
});
