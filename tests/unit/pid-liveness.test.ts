import { describe, it, expect } from "vitest";
import { spawn } from "node:child_process";
import { isPidAlive, isZombieProcStat } from "../../src/persist/store.ts";

describe("isZombieProcStat", () => {
  it("treats a zombie and a dead proc entry as not running", () => {
    expect(isZombieProcStat("481 (node) Z 474 481 474 0 -1 4194560")).toBe(true);
    expect(isZombieProcStat("481 (node) X 474 481 474 0 -1 4194560")).toBe(true);
  });

  it("keeps a sleeping or running process alive", () => {
    expect(isZombieProcStat("481 (node) S 474 481 474 0 -1 4194560")).toBe(false);
    expect(isZombieProcStat("481 (node) R 474 481 474 0 -1 4194560")).toBe(false);
  });

  it("reads the state after the last ')' so a comm with spaces stays correct", () => {
    expect(isZombieProcStat("481 (node worker) Z 474 481")).toBe(true);
    expect(isZombieProcStat("481 (a) (b) S 474 481")).toBe(false);
    expect(isZombieProcStat("garbage without parens")).toBe(false);
  });
});

describe("isPidAlive", () => {
  it("rejects impossible pids", () => {
    expect(isPidAlive(0)).toBe(false);
    expect(isPidAlive(-5)).toBe(false);
    expect(isPidAlive(1.5)).toBe(false);
  });

  it("sees this process, and stops seeing a child once it exits and is reaped", async () => {
    expect(isPidAlive(process.pid)).toBe(true);
    const child = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
    const pid = child.pid!;
    await new Promise<void>(resolve => child.once("exit", () => resolve()));
    expect(isPidAlive(pid)).toBe(false);
  });

  it("never reports a zombie as alive on Linux", async () => {
    if (process.platform !== "linux") return;
    // A child that exits while its parent is still busy is a zombie for a
    // moment; the supervisor used to read that as a live agent.
    const child = spawn("sh", ["-c", "exit 0"], { stdio: "ignore" });
    const pid = child.pid!;
    await new Promise<void>(resolve => child.once("exit", () => resolve()));
    expect(isPidAlive(pid)).toBe(false);
  });
});
