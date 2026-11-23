import { describe, it, expect } from "vitest";
import { MAX_TIMER_DELAY_MS, Scheduler } from "../../src/scheduler/scheduler.ts";
import { FakeClock } from "../../src/core/clock.ts";
import { StructuredLogger } from "../../src/logging/logger.ts";

describe("scheduler", () => {
  it("single wake is delivered once at the right virtual time", async () => {
    const clock = new FakeClock();
    const log = new StructuredLogger({ level: "error", quiet: true, timestamps: false });
    const sched = new Scheduler(clock, log);
    const fired: number[] = [];
    const t0 = clock.nowMs();
    sched.schedule("s1", t0 + 5000, "quota-reset", (id) => { fired.push(clock.nowMs()); void id; });
    await clock.advance(3000);
    expect(fired).toEqual([]);
    await clock.advance(2000);
    expect(fired).toEqual([t0 + 5000]);
    await clock.advance(60000);
    expect(fired.length).toBe(1);
  });

  it("cancel prevents firing", async () => {
    const clock = new FakeClock();
    const log = new StructuredLogger({ level: "error", quiet: true, timestamps: false });
    const sched = new Scheduler(clock, log);
    const fired: number[] = [];
    sched.schedule("s1", clock.nowMs() + 1000, "quota-reset", () => fired.push(clock.nowMs()));
    sched.cancel("s1");
    await clock.advance(10_000);
    expect(fired).toEqual([]);
  });

  it("arms a 30-day wake without overflowing Node's 32-bit timer limit", async () => {
    const clock = new FakeClock();
    const log = new StructuredLogger({ level: "error", quiet: true, timestamps: false });
    const sched = new Scheduler(clock, log);
    const fired: number[] = [];
    const t0 = clock.nowMs();
    const target = t0 + 30 * 24 * 60 * 60_000;
    expect(target - t0).toBeGreaterThan(MAX_TIMER_DELAY_MS);
    sched.schedule("long", target, "quota-reset", () => fired.push(clock.nowMs()));

    await clock.advance(MAX_TIMER_DELAY_MS);
    expect(fired).toEqual([]); // first chunk boundary is not the deadline
    await clock.advance(30 * 24 * 60 * 60_000 - MAX_TIMER_DELAY_MS);
    expect(fired).toEqual([target]);
    await clock.advance(24 * 60 * 60_000);
    expect(fired.length).toBe(1);
  });

  it("cancelling a chunked long wait removes the pending timer", async () => {
    const clock = new FakeClock();
    const log = new StructuredLogger({ level: "error", quiet: true, timestamps: false });
    const sched = new Scheduler(clock, log);
    const fired: number[] = [];
    sched.schedule("long", clock.nowMs() + MAX_TIMER_DELAY_MS + 60_000, "quota-reset", () => fired.push(1));
    sched.cancel("long");
    await clock.advance(MAX_TIMER_DELAY_MS + 60_000);
    expect(fired).toEqual([]);
    expect(sched.pending("long")).toBeUndefined();
  });

  it("timers are keyed by reason: a heartbeat never replaces a pending wake (§1.8)", async () => {
    const clock = new FakeClock();
    const log = new StructuredLogger({ level: "error", quiet: true, timestamps: false });
    const sched = new Scheduler(clock, log);
    const fired: string[] = [];
    sched.schedule("s1", clock.nowMs() + 1000, "quota-reset", () => fired.push("quota-reset"), );
    sched.schedule("s1", clock.nowMs() + 3000, "heartbeat", () => fired.push("heartbeat"));
    await clock.advance(5000);
    expect(fired.sort()).toEqual(["heartbeat", "quota-reset"]); // both fire, independently
    // Re-scheduling the SAME reason replaces only that reason's timer.
    const fired2: number[] = [];
    sched.schedule("s2", clock.nowMs() + 1000, "heartbeat", () => fired2.push(1));
    sched.schedule("s2", clock.nowMs() + 1000, "heartbeat", () => fired2.push(2));
    await clock.advance(5000);
    expect(fired2).toEqual([2]);
  });
});
