import type { AsyncHandle, Clock, Logger } from "../core/types.ts";

/**
 * Retry scheduler (spec §6/§7): exactly one pending timer per session. While a
 * session waits for a quota reset, the scheduler performs no network or model
 * requests — zero quota consumption.
 */
/**
 * Node's setTimeout stores its delay in a signed 32-bit integer. Values above
 * 2^31-1 ms (~24.8 days) overflow and fire immediately. The product permits a
 * 30-day local supervision cap, so long waits are armed in safe chunks and
 * re-armed against the wall clock. This also makes sleep/clock changes
 * self-correcting: a chunk never delivers early, it only re-checks the target.
 */
export const MAX_TIMER_DELAY_MS = 2_147_000_000;

export class Scheduler {
  /** Keyed by `<session>:<reason>`: a heartbeat never replaces a pending
   * quota-reset wake and vice versa (spec §1.8). */
  private timers = new Map<string, { handle: AsyncHandle; at: number; reason: string; sessionId: string }>();

  constructor(private clock: Clock, private log: Logger) {}

  private key(sessionId: string, reason: string): string { return `${sessionId}\u0000${reason}`; }

  schedule(sessionId: string, atMs: number, reason: string, fn: (sessionId: string, reason: string) => void): void {
    this.cancelReason(sessionId, reason);
    const key = this.key(sessionId, reason);
    const invoke = (): void => {
      // Timer-callback exception safety (§2): a synchronous throw or a rejected
      // promise inside a wake callback must NEVER become an unhandled rejection
      // and terminate the whole supervisor process. The failure is logged; the
      // independently scheduled timers (heartbeats, other sessions' resets)
      // are untouched.
      try {
        const r = fn(sessionId, reason) as unknown;
        if (r instanceof Promise) {
          (r as Promise<void>).catch(e => this.log.error("scheduled wake rejected", { sessionId, reason, error: (e as Error).message }));
        }
      } catch (e) {
        this.log.error("scheduled wake callback failed", { sessionId, reason, error: (e as Error).message });
      }
    };
    const arm = (): void => {
      const remaining = Math.max(0, atMs - this.clock.nowMs());
      if (remaining === 0) {
        this.timers.delete(key);
        this.log.debug("scheduled wake fired", { sessionId, atMs: new Date(atMs).toISOString(), reason });
        invoke();
        return;
      }
      const delay = Math.min(remaining, MAX_TIMER_DELAY_MS);
      const handle = this.clock.setTimeoutCancellable(() => {
        // A chunk boundary is not the wake. Re-arm until the wall clock reaches
        // the exact target; never deliver early because a timer was truncated.
        if (this.clock.nowMs() < atMs) { arm(); return; }
        this.timers.delete(key);
        invoke();
      }, delay);
      this.timers.set(key, { handle, at: atMs, reason, sessionId });
      this.log.debug("scheduled wake armed", { sessionId, atMs: new Date(atMs).toISOString(), delay, reason });
    };
    arm();
  }

  cancelReason(sessionId: string, reason: string): void {
    const t = this.timers.get(this.key(sessionId, reason));
    if (t) {
      t.handle.cancel();
      this.timers.delete(this.key(sessionId, reason));
    }
  }

  /** Cancel every timer of a session (terminal/pause/cancel paths). */
  cancel(sessionId: string): void {
    for (const [k, t] of [...this.timers]) {
      if (t.sessionId === sessionId) {
        t.handle.cancel();
        this.timers.delete(k);
      }
    }
  }

  pending(sessionId: string, reason?: string): { at: number; reason: string } | undefined {
    if (reason) {
      const t = this.timers.get(this.key(sessionId, reason));
      return t ? { at: t.at, reason: t.reason } : undefined;
    }
    // Earliest pending timer of the session.
    let best: { at: number; reason: string } | undefined;
    for (const t of this.timers.values()) {
      if (t.sessionId !== sessionId) continue;
      if (!best || t.at < best.at) best = { at: t.at, reason: t.reason };
    }
    return best;
  }

  dispose(): void {
    for (const [, t] of this.timers) t.handle.cancel();
    this.timers.clear();
  }
}
