import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { VERSION } from "../../src/core/version.ts";

// Windows checkouts use autocrlf, so compare line endings as LF.
const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8").replace(/\r\n/g, "\n");

describe("release version consistency", () => {
  it("keeps the built marker, npm package and lockfile in sync", () => {
    const pkg = JSON.parse(read("../../package.json")) as { version: string };
    const lock = JSON.parse(read("../../package-lock.json")) as { version: string; packages: Record<string, { version?: string }> };
    expect(pkg.version).toBe(VERSION);
    expect(lock.version).toBe(VERSION);
    expect(lock.packages[""]?.version).toBe(VERSION);
  });

  it("keeps the Tauri shell and its lockfile entry in sync", () => {
    const conf = JSON.parse(read("../../desktop/tauri/src-tauri/tauri.conf.json")) as { version: string };
    const manifest = read("../../desktop/tauri/src-tauri/Cargo.toml");
    const lock = read("../../desktop/tauri/src-tauri/Cargo.lock");
    expect(conf.version).toBe(VERSION);
    expect(manifest).toMatch(new RegExp(`^version = "${VERSION.replace(/\./g, "\\.")}"$`, "m"));
    expect(lock).toMatch(new RegExp(`name = "limitless-resume-ui"\\nversion = "${VERSION.replace(/\./g, "\\.")}"`));
  });
});
