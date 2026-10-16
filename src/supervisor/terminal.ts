import type { Logger } from "../core/types.ts";
import { AgentProcessFactory, isPtyAvailable } from "./process.ts";
import type { LaunchSpec } from "../providers/types.ts";

/**
 * Interactive terminal handling (spec §4): forwards the child's stream to our
 * stdout, pipes user stdin into the child PTY, forwards signals, and
 * distinguishes crashes from intentional termination upstream (exit handling).
 */
export interface AttachResult {
  pid?: number;
  write(data: string): void;
  /** Raw notify handler for tests. */
  onRaw(cb: (chunk: Buffer | string) => void): void;
  onExit(cb: (info: { code: number | null; signal: string | null }) => void): void;
  cleanup(): void;
}

export async function attachInteractiveAsync(spec: LaunchSpec, log: Logger): Promise<AttachResult> {
  if (!process.stdin.isTTY) {
    log.warn("stdin is not a TTY; running without interactive input forwarding");
  }
  const factory = new AgentProcessFactory(log);
  const { proc, write, onData } = await factory.spawn(spec);

  // Forward child output to our stdout (colors and ANSI preserved via PTY).
  const forward = (chunk: string | Buffer) => process.stdout.write(String(chunk));
  onData(forward);

  // Forward user input (raw TTY mode so Ctrl+C reaches the child, not us).
  const onStdin = (buf: Buffer) => write(buf.toString("utf8"));
  if (process.stdin.isTTY) {
    try { process.stdin.setRawMode?.(true); } catch { /* non-TTY stdin */ }
    process.stdin.resume();
    process.stdin.on("data", onStdin);
  }

  const exitHandlers: Array<(info: { code: number | null; signal: string | null }) => void> = [];
  void proc.exited.then(info => { for (const cb of exitHandlers) cb(info); });

  const onSig = (sig: NodeJS.Signals) => {
    log.info(`received ${sig}; forwarding to child`);
    proc.kill("SIGTERM");
  };
  const onSighup = () => {
    log.info("SIGHUP: terminal detached; forwarding termination to child");
    proc.kill("SIGTERM");
  };
  process.on("SIGINT", onSig);
  process.on("SIGTERM", onSig);
  process.on("SIGHUP", onSighup);

  return {
    pid: proc.pid,
    write,
    onRaw: cb => { onData(cb); },
    onExit: cb => exitHandlers.push(cb),
    cleanup() {
      process.removeListener("SIGINT", onSig);
      process.removeListener("SIGTERM", onSig);
      process.removeListener("SIGHUP", onSighup);
      if (process.stdin.isTTY) {
        process.stdin.off("data", onStdin);
        try { process.stdin.setRawMode?.(false); } catch { /* not a TTY */ }
      }
      void isPtyAvailable;
    },
  };
}
