import { describe, it, expect } from "vitest";
import { Scheduler } from "../../src/scheduler/scheduler.ts";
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

  it("rescheduling replaces the earlier timer (one per session)", async () => {
    const clock = new FakeClock();
    const log = new StructuredLogger({ level: "error", quiet: true, timestamps: false });
    const sched = new Scheduler(clock, log);
    const fired: number[] = [];
    sched.schedule("s1", clock.nowMs() + 1000, "old", () => fired.push(clock.nowMs()));
    sched.schedule("s1", clock.nowMs() + 3000, "new", () => fired.push(clock.nowMs()));
    await clock.advance(5000);
    expect(fired).toEqual([clock.nowMs() - 2000]); // only the later, once
  });
});
