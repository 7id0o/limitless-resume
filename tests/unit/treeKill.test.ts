import { describe, it, expect, afterAll } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killTreePid } from "../../src/supervisor/treeKill.ts";
import { isPidAlive } from "../../src/persist/store.ts";

const children: Array<ReturnType<typeof spawn>> = [];
const root = mkdtempSync(join(tmpdir(), "limitless-treekill-"));

afterAll(() => {
  for (const c of children) { try { c.kill("SIGKILL"); } catch { /* gone */ } }
});

async function waitAlive(pid: number, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isPidAlive(pid)) return true;
    await new Promise(r => setTimeout(r, 100));
  }
  return isPidAlive(pid);
}

describe("killTreePid (Bug 3/4 teardown primitive)", () => {
  it("terminates a long-running child and reports a VERIFIED outcome", async () => {
    const r = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { shell: false, stdio: "ignore" });
    children.push(r);
    const pid = r.pid!;
    expect(await waitAlive(pid)).toBe(true); // spawned and visible
    const res = await killTreePid(pid, 5_000);
    expect(res.killed).toBe(true);
    expect(isPidAlive(pid)).toBe(false);
  }, 30_000);

  it("terminates a child AND its grandchild (process tree, not just the shell)", async () => {
    // Parent spawns a grandchild that lives independently; only a TREE kill
    // removes both. The parent writes the grandchild pid for the test to read.
    const marker = join(root, "grandchild-pid.txt");
    const boot = `
      const { spawn } = require("node:child_process");
      const fs = require("node:fs");
      const g = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { shell: false, stdio: "ignore", detached: ${process.platform !== "win32"} });
      fs.writeFileSync(${JSON.stringify(marker)}, String(g.pid));
      setTimeout(() => {}, 60_000);
    `;
    const bootFile = join(root, "tree-parent.cjs");
    writeFileSync(bootFile, boot);
    const parent = spawn(process.execPath, [bootFile], { shell: false, stdio: "ignore" });
    children.push(parent);
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try { if (readFileSync(marker, "utf8").trim()) break; } catch { /* not yet */ }
      await new Promise(r => setTimeout(r, 100));
    }
    const gpid = Number(readFileSync(marker, "utf8").trim());
    expect(gpid).toBeGreaterThan(0);
    expect(await waitAlive(gpid)).toBe(true);

    const res = await killTreePid(parent.pid!, 5_000);
    expect(res.killed).toBe(true);
    // Give the tree teardown a moment to cascade; then verify BOTH are gone.
    await new Promise(r => setTimeout(r, 500));
    expect(isPidAlive(parent.pid!)).toBe(false);
    expect(isPidAlive(gpid)).toBe(false);
  }, 30_000);

  it("reports killed=true for an already-dead pid without erroring", async () => {
    const res = await killTreePid(999_999_999, 1_000);
    expect(res.killed).toBe(true);
    expect(res.detail).toMatch(/already gone|gone before taskkill/);
  }, 10_000);

  it("rejects invalid pids instead of guessing", async () => {
    const res = await killTreePid(0, 0);
    expect(res.killed).toBe(false);
    expect(res.detail).toMatch(/invalid pid/);
  }, 10_000);
});
