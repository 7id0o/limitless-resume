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

/**
 * Live terminal-resize propagation (spec Part 1.2): the parent's ACTUAL
 * dimensions — never hardcoded ones — are pushed into the child PTY whenever
 * the controlling terminal window changes (node TTY streams emit "resize";
 * a defensive `unset`-triggered repaint is not needed by any provider TUI).
 * Returns the disconnect function for cleanup.
 */
export function forwardResizes(
  resize: ((cols: number, rows: number) => void) | undefined,
  stdoutLike: { columns?: number; rows?: number; on(event: string, cb: () => void): unknown; off(event: string, cb: () => void): unknown }
): () => void {
  if (!resize) return () => {};
  const apply = (): void => {
    // Only push real, current measurements (0/undefined = no TTY attached).
    const cols = stdoutLike.columns;
    const rows = stdoutLike.rows;
    if (cols && rows) resize(cols, rows);
  };
  stdoutLike.on("resize", apply);
  return () => { stdoutLike.off("resize", apply); };
}

export async function attachInteractiveAsync(spec: LaunchSpec, log: Logger): Promise<AttachResult> {
  if (!process.stdin.isTTY) {
    log.warn("stdin is not a TTY; running without interactive input forwarding");
  }
  const factory = new AgentProcessFactory(log);
  const { proc, write, onData, onErr } = await factory.spawn(spec);
  // Live resizing: propagate every parent-terminal dimension change into the
  // child ConPTY (menus/wrapping keep matching the real window).
  const detachResize = forwardResizes(proc.resize, process.stdout as unknown as Parameters<typeof forwardResizes>[1]);

  // Forward child output to our stdout (colors and ANSI preserved via PTY).
  // Pipe-fallback stderr goes to our stderr, never into the supervised stdout
  // stream (stderr must not confirm delivery or masquerade as agent output).
  const forward = (chunk: string | Buffer) => process.stdout.write(String(chunk));
  onData(forward);
  onErr(chunk => process.stderr.write(String(chunk) + "\n"));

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
      detachResize();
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
