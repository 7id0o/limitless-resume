import { describe, it, expect } from "vitest";
import { hoistGlobals } from "../../src/cli/index.ts";

describe("CLI global flag hoisting", () => {
  it("keeps path globals before the command and hoists Limitless booleans", () => {
    expect(hoistGlobals(["node", "limitless", "--config", "c.json", "codex", "--yolo", "--auto-resume"]))
      .toEqual(["node", "limitless", "--config", "c.json", "--auto-resume", "codex", "--yolo"]);
  });

  it("forwards provider --config and --state-file flags verbatim after the provider name", () => {
    const argv = ["node", "limitless", "codex", "--yolo", "--config", "key=value", "--state-file", "x"];
    expect(hoistGlobals(argv)).toEqual(argv);
  });

  it("still hoists the daemon's internal --config and --state-file flags", () => {
    expect(hoistGlobals(["node", "limitless", "daemon", "run-internal", "--config", "c.json", "--state-file", "s.db"]))
      .toEqual(["node", "limitless", "--config", "c.json", "--state-file", "s.db", "daemon", "run-internal"]);
  });

  it("never hoists globals that follow the -- separator", () => {
    const argv = ["node", "limitless", "codex", "--headless", "--", "--config", "key=value"];
    expect(hoistGlobals(argv)).toEqual(["node", "limitless", "codex", "--headless", "--", "--config", "key=value"]);
  });
});
