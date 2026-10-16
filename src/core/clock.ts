import type { Clock, AsyncHandle } from "./types.ts";

export class RealClock implements Clock {
  nowMs(): number { return Date.now(); }
  setTimeoutCancellable(fn: () => void, ms: number): AsyncHandle {
    const id = setTimeout(fn, Math.max(0, ms));
    return { cancel: () => clearTimeout(id) };
  }
  setIntervalCancellable(fn: () => void, ms: number): AsyncHandle {
    const id = setInterval(fn, Math.max(1, ms));
    return { cancel: () => clearInterval(id) };
  }
}

/**
 * Controllable fake clock for tests (spec §16 Test 15): jump multi-hour waits in
 * microseconds without sleeping. Timers fire in scheduled order at the virtual instant.
 */
export class FakeClock implements Clock {
  private t = 0;
  private seq = 0;
  private timers: Array<{ id: number; at: number; fn: () => void; intervalMs?: number }> = [];
  private fired: Array<{ id: number; at: number }> = [];

  nowMs(): number { return this.t; }

  setTimeoutCancellable(fn: () => void, ms: number): AsyncHandle {
    const id = ++this.seq;
    this.timers.push({ id, at: this.t + Math.max(0, ms), fn });
    return { cancel: () => { this.timers = this.timers.filter(x => x.id !== id); } };
  }

  setIntervalCancellable(fn: () => void, ms: number): AsyncHandle {
    const id = ++this.seq;
    const mk = () => {
      this.timers.push({ id, at: this.t + Math.max(1, ms), fn, });
    };
    mk();
    const timer = this.timers[this.timers.length - 1]!;
    timer.intervalMs = ms;
    return { cancel: () => { this.timers = this.timers.filter(x => x.id !== id); } };
  }

  /** Advance virtual time, firing each due timer in order. */
  async advance(ms: number): Promise<void> {
    const target = this.t + ms;
    for (;;) {
      const due = this.timers.filter(t => t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.t = due.at;
      this.fired.push({ id: due.id, at: due.at });
      if (due.intervalMs !== undefined) {
        // reschedule relative (drop if cancelled meanwhile)
        const still = this.timers.find(x => x.id === due.id);
        if (still) still.at = due.at + due.intervalMs;
      } else {
        this.timers = this.timers.filter(x => x.id !== due.id);
      }
      await Promise.resolve(); // microtask flush so chained async handlers progress
      await new Promise(r => process.nextTick(r as (v?: unknown) => void));
      due.fn();
      await new Promise(r => process.nextTick(r as (v?: unknown) => void));
    }
    this.t = target;
  }

  pendingCount(): number { return this.timers.length; }
  firedLog(): Array<{ id: number; at: number }> { return [...this.fired]; }

  /** Align the virtual epoch with the real clock (useful when mixing virtual waits with real child processes). */
  setEpoch(ms: number): void { this.t = ms; }
}
