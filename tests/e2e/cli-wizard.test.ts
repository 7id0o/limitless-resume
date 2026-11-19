/**
 * Bare `limitless` is the one-command guided launch. Without a TTY it must
 * never hang waiting for answers; it prints the equivalent `run` guidance and
 * exits cleanly. `start` is the explicit alias.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureDistBuilt } from "./helpers.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const BIN = join(ROOT, "bin", "limitless.mjs");

function runCLI(args: string[]) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
  });
  return { status: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

beforeAll(async () => {
  await ensureDistBuilt();
}, 180_000);

describe("guided launcher", () => {
  it("bare `limitless` without a TTY prints guidance instead of hanging", () => {
    const r = runCLI([]);
    expect(r.status).toBe(0);
    expect(r.err).toContain("guided launcher needs an interactive terminal");
    expect(r.err).toContain("limitless run --provider");
  });

  it("`limitless start` behaves the same way", () => {
    const r = runCLI(["start"]);
    expect(r.status).toBe(0);
    expect(r.err).toContain("guided launcher needs an interactive terminal");
  });

  it("help lists the explicit guided-launch command", () => {
    const r = runCLI(["--help"]);
    expect(r.status).toBe(0);
    expect(r.out).toContain("start");
    expect(r.out).toContain("guided launch");
  });
});
