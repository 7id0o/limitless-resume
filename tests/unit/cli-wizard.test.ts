/**
 * Guided launcher helpers. The interactive prompts ride the shared `run`
 * path; these pure functions pin the answer parsing so Enter, numbers, ids
 * and typo fallbacks all behave predictably.
 */
import { describe, it, expect } from "vitest";
import { fileURLToPath } from "node:url";
import { parseProviderChoice, parseYesNo, providerBypassFlag, isUsableWorkspace } from "../../src/cli/wizard.ts";
import type { ProviderId } from "../../src/detect/rules.ts";

const providers = [
  { id: "codex" as ProviderId, displayName: "Codex", available: true, version: "0.163.0" },
  { id: "claude" as ProviderId, displayName: "Claude Code", available: false },
  { id: "gemini" as ProviderId, displayName: "Gemini CLI", available: true, version: "0.30.0" },
];

describe("parseProviderChoice", () => {
  it("defaults to the fallback on an empty answer", () => {
    expect(parseProviderChoice("", providers, "gemini")).toBe("gemini");
    expect(parseProviderChoice("   ", providers, "codex")).toBe("codex");
  });

  it("accepts a 1-based list number", () => {
    expect(parseProviderChoice("1", providers, "gemini")).toBe("codex");
    expect(parseProviderChoice("2", providers, "codex")).toBe("claude");
    expect(parseProviderChoice("3", providers, "codex")).toBe("gemini");
  });

  it("accepts ids and display names", () => {
    expect(parseProviderChoice("claude", providers, "codex")).toBe("claude");
    expect(parseProviderChoice("CLAUDE", providers, "codex")).toBe("claude");
    expect(parseProviderChoice("Gemini CLI", providers, "codex")).toBe("gemini");
  });

  it("falls back on an out-of-range number or unknown name", () => {
    expect(parseProviderChoice("9", providers, "codex")).toBe("codex");
    expect(parseProviderChoice("nope", providers, "gemini")).toBe("gemini");
  });
});

describe("parseYesNo", () => {
  it("keeps the shown default on an empty answer", () => {
    expect(parseYesNo("", true)).toBe(true);
    expect(parseYesNo("", false)).toBe(false);
  });

  it("accepts yes/no in either case", () => {
    expect(parseYesNo("y", false)).toBe(true);
    expect(parseYesNo("YES", false)).toBe(true);
    expect(parseYesNo("n", true)).toBe(false);
    expect(parseYesNo("No", true)).toBe(false);
  });

  it("keeps the default on an unrecognised answer", () => {
    expect(parseYesNo("maybe", true)).toBe(true);
    expect(parseYesNo("maybe", false)).toBe(false);
  });
});

describe("providerBypassFlag", () => {
  it("maps each provider to its approvals/sandbox bypass flag", () => {
    expect(providerBypassFlag("codex")).toBe("--yolo");
    expect(providerBypassFlag("gemini")).toBe("--yolo");
    expect(providerBypassFlag("claude")).toBe("--dangerously-skip-permissions");
    expect(providerBypassFlag("opencode")).toBe("--auto");
    expect(providerBypassFlag("cursor")).toBe("--force");
    expect(providerBypassFlag("copilot")).toBe("--allow-all");
  });
});

describe("isUsableWorkspace", () => {
  it("accepts an existing directory and rejects files or missing paths", () => {
    expect(isUsableWorkspace(process.cwd())).toBe(true);
    expect(isUsableWorkspace(fileURLToPath(new URL("../..", import.meta.url)))).toBe(true);
    expect(isUsableWorkspace(fileURLToPath(import.meta.url))).toBe(false);
    expect(isUsableWorkspace(`${process.cwd()}\\definitely-not-a-real-dir-xyz`)).toBe(false);
  });
});
