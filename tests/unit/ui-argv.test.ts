import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { displayArgs, splitArgs } from "../../ui/src/argv.ts";
import { loadConfig } from "../../src/config/config.ts";
import { applySettings } from "../../src/ui/controlPlane.ts";

describe("provider argument parser", () => {
  it("keeps quoted values together and preserves argv boundaries", () => {
    expect(splitArgs('--model "gpt 5.2" --yolo')).toEqual(["--model", "gpt 5.2", "--yolo"]);
    expect(splitArgs("--prompt 'fix the failing test'")).toEqual(["--prompt", "fix the failing test"]);
  });

  it("does not treat shell metacharacters as syntax", () => {
    expect(splitArgs("--note a;b && c | d")).toEqual(["--note", "a;b", "&&", "c", "|", "d"]);
    expect(splitArgs("--path 'C:\\Projects\\with space'")).toEqual(["--path", "C:\\Projects\\with space"]);
  });

  it("rejects an unclosed quote instead of guessing", () => {
    expect(() => splitArgs('--model "unfinished')).toThrow(/Unclosed double quote/);
    expect(() => splitArgs("--model 'unfinished")).toThrow(/Unclosed single quote/);
  });

  it("round-trips display quoting", () => {
    const args = ["--model", "gpt 5.2", "--note", 'say "hi"'];
    expect(splitArgs(displayArgs(args))).toEqual(args);
  });
});

describe("desktop launch defaults", () => {
  it("fills native defaults without changing the existing configuration shape", () => {
    const root = mkdtempSync(join(tmpdir(), "limitless-defaults-"));
    try {
      const cfg = loadConfig(join(root, "missing.json")).config;
      expect(cfg.defaults).toEqual({ provider: "codex", workspace: "", mode: "native" });

      const merged = applySettings(cfg, { defaults: { workspace: "C:/Projects/app" } });
      expect(merged.defaults).toEqual({ provider: "codex", workspace: "C:/Projects/app", mode: "native" });
      expect(cfg.defaults.workspace).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
