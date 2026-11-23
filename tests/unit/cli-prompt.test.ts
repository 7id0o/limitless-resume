import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { confirmYesNo, confirmWithEof, createPrompter } from "../../src/cli/prompt.ts";

describe("CLI prompt EOF handling", () => {
  it("resolves a pending question as EOF when stdin closes", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const prompter = createPrompter({ input, output });

    const pending = prompter.ask("Extend? [y/N] ");
    input.end();

    await expect(pending).resolves.toEqual({ text: "", eof: true });
    prompter.close();
  });

  it("returns an explicit EOF result instead of an unsettled promise", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const pending = confirmYesNo("Extend? [y/N] ", { input, output });
    input.end();
    await expect(pending).resolves.toBe("eof");
  });

  it("accepts only an explicit yes", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const prompter = createPrompter({ input, output });

    const pending = confirmWithEof(prompter, "Extend? [y/N] ");
    input.write("\n");
    await expect(pending).resolves.toBe("no");
    prompter.close();
  });

  it("treats y or yes as authorization and anything else as no", async () => {
    const cases: Array<[string, "yes" | "no"]> = [["y\n", "yes"], ["yes\n", "yes"], ["n\n", "no"], ["maybe\n", "no"]];
    for (const [line, expected] of cases) {
      const input = new PassThrough();
      const output = new PassThrough();
      const pending = confirmYesNo("Extend? [y/N] ", { input, output });
      input.write(line);
      await expect(pending).resolves.toBe(expected);
    }
  });
});
