import type { AsyncHandle, Clock, Logger } from "../core/types.ts";

/**
 * Retry scheduler (spec §6/§7): exactly one pending timer per session. While a
 * session waits for a quota reset, the scheduler performs no network or model
 * requests — zero quota consumption.
 */
export class Scheduler {
  private timers = new Map<string, { handle: AsyncHandle; at: number; reason: string }>();

  constructor(private clock: Clock, private log: Logger) {}

  schedule(sessionId: string, atMs: number, reason: string, fn: (sessionId: string, reason: string) => void): void {
    this.cancel(sessionId);
    const delay = Math.max(0, atMs - this.clock.nowMs());
    const handle = this.clock.setTimeoutCancellable(() => {
      this.timers.delete(sessionId);
      fn(sessionId, reason);
    }, delay);
    this.timers.set(sessionId, { handle, at: atMs, reason });
    this.log.debug("scheduled wake", { sessionId, atMs: new Date(atMs).toISOString(), delay, reason });
  }

  cancel(sessionId: string): void {
    const t = this.timers.get(sessionId);
    if (t) {
      t.handle.cancel();
      this.timers.delete(sessionId);
    }
  }

  pending(sessionId: string): { at: number; reason: string } | undefined {
    const t = this.timers.get(sessionId);
    return t ? { at: t.at, reason: t.reason } : undefined;
  }

  dispose(): void {
    for (const [, t] of this.timers) t.handle.cancel();
    this.timers.clear();
  }
}
