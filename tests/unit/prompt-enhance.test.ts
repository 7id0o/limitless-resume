/**
 * The enhancer must keep the user's own words and add only things that are true:
 * real project facts, a start rule for the kind of work, a done check and the
 * limits this project already follows. It never invents files or commands.
 */
import { describe, it, expect } from "vitest";
import { analyzeDraft, classifyDraft, enhancePrompt, DRAFT_KIND_LABEL } from "../../src/prompt/enhance.ts";
import type { ProjectContext } from "../../src/prompt/projectContext.ts";

const context: ProjectContext = {
  workspace: "C:/work/billing",
  exists: true,
  stack: ["Node.js (22)", "TypeScript", "vitest tests"],
  packageManager: "npm",
  commands: [
    { name: "test", command: "npm run test" },
    { name: "typecheck", command: "npm run typecheck" },
    { name: "build", command: "npm run build" },
  ],
  conventions: ["AGENTS.md", "README.md"],
  rules: [{ file: "AGENTS.md", lines: ["Use plain English in every message.", "Run the focused test before the full suite."] }],
  entryFiles: ["src/index.ts"],
  git: { branch: "main", dirtyFiles: 2, recentCommits: ["Add invoice totals", "Fix rounding"] },
  topFolders: [{ name: "src", files: 12 }],
  files: ["src/index.ts", "src/lib/money.ts", "src/pages/InvoiceCreate.tsx"],
  fileCount: 12,
  truncated: false,
};

describe("classifyDraft", () => {
  it("names the kind of work from real verbs", () => {
    expect(classifyDraft("The invoice total comes out wrong when I add a discount")).toBe("bug");
    expect(classifyDraft("Add a CSV export button to the invoices page")).toBe("feature");
    expect(classifyDraft("Add unit tests for the rounding helper")).toBe("tests");
    expect(classifyDraft("Update the README with the new flags")).toBe("docs");
    expect(classifyDraft("Refactor the money helper into one module")).toBe("refactor");
    expect(classifyDraft("Review the auth changes, give me a second opinion")).toBe("review");
    expect(classifyDraft("Ship it")).toBe("task");
    expect(DRAFT_KIND_LABEL[classifyDraft("fix the crash")]).toBe("bug fix");
  });
});

describe("analyzeDraft", () => {
  it("flags a draft that says nothing testable", () => {
    const findings = analyzeDraft("fix it somehow");
    const text = findings.map(f => f.text).join(" ");
    expect(text).toContain("short");
    expect(text).toContain("Vague wording");
  });

  it("flags secrets instead of copying them", () => {
    const findings = analyzeDraft("use api_key: sk-live-123 to call the billing endpoint");
    expect(findings.some(f => f.level === "warn" && f.text.includes("secret"))).toBe(true);
  });

  it("stays quiet on a complete draft", () => {
    const findings = analyzeDraft("Fix the invoice rounding in src/lib/money.ts. The total must match the sum of the line items, and npm run test must pass.");
    expect(findings.filter(f => f.level === "warn")).toEqual([]);
  });

  it("notes a question that asks for an answer, not code", () => {
    const findings = analyzeDraft("How does the invoice rounding work?");
    expect(findings.some(f => f.text.includes("question"))).toBe(true);
  });
});

describe("enhancePrompt", () => {
  const draft = "Fix the invoice total when a discount is applied";

  it("keeps the user's words and adds real project facts and a done check", () => {
    const result = enhancePrompt({ draft, context });
    expect(result.kind).toBe("bug");
    expect(result.prompt).toContain(`## Goal\n${draft}`);
    expect(result.prompt).toContain("## Project facts");
    expect(result.prompt).toContain("Stack: Node.js (22), TypeScript, vitest tests");
    expect(result.prompt).toContain("`npm run test`");
    expect(result.prompt).toContain("## Before you start");
    expect(result.prompt).toContain("Reproduce the problem first");
    expect(result.prompt).toContain("## Done means");
    expect(result.prompt).toContain("## Limits");
    expect(result.prompt).toContain("Do not commit, push, deploy or release unless I ask.");
    expect(result.facts.length).toBeGreaterThan(0);
  });

  it("does not invent a project facts section without a folder", () => {
    const result = enhancePrompt({ draft, mode: "task" });
    expect(result.prompt).not.toContain("## Project facts");
    expect(result.prompt).toContain(`## Goal\n${draft}`);
    expect(result.facts).toEqual([]);
  });

  it("uses the run command the project really has", () => {
    const noCommands = { ...context, commands: [] };
    const result = enhancePrompt({ draft, context: noCommands });
    expect(result.prompt).toContain("- Report what changed, why, and what you could not check.");
    expect(result.prompt).not.toContain("npm run");
  });

  it("respects a draft that already has sections and only adds the missing blocks", () => {
    const structured = "## Goal\nAdd a CSV export\n\n## Acceptance criteria\n- rows match the table";
    const result = enhancePrompt({ draft: structured, context });
    expect(result.prompt.startsWith(structured)).toBe(true);
    expect(result.prompt).toContain("## Project facts");
    expect(result.prompt).toContain("## Limits");
    expect(result.prompt).not.toContain("## Before you start");
    expect(result.findings.some(f => f.text.includes("already has sections"))).toBe(true);
  });

  it("keeps a continuation message short and tied to the session", () => {
    const result = enhancePrompt({
      draft: "Continue with the invoice tests",
      mode: "continuation",
      context,
      session: { provider: "codex", state: "WAITING_FOR_RESET", taskRef: "invoice work", resumeCount: 1 },
      now: Date.parse("2026-12-28T10:00:00Z"),
    });
    expect(result.prompt).toContain("Continue with the invoice tests");
    expect(result.prompt).toContain("The last run stopped at a usage limit.");
    expect(result.prompt).toContain("This is continuation 2.");
    expect(result.prompt).toContain("Continue the same conversation");
    expect(result.prompt).not.toContain("## Goal");
    expect(result.prompt.length).toBeLessThanOrEqual(900);
  });

  it("adds the project's own rules and the files that match the draft", () => {
    const result = enhancePrompt({ draft: "Fix the invoice rounding in money.ts", context });
    expect(result.prompt).toContain("## Project rules (AGENTS.md)");
    expect(result.prompt).toContain("- Use plain English in every message.");
    expect(result.files).toContain("src/lib/money.ts");
    expect(result.prompt).toContain("## Files that match your words");
    expect(result.prompt).toContain("`src/lib/money.ts`");
    expect(result.facts.some(f => f.startsWith("Likely files:"))).toBe(true);
  });

  it("names no file when the draft matches none", () => {
    const result = enhancePrompt({ draft: "Explain the deployment story", context });
    expect(result.files).toEqual([]);
    expect(result.prompt).not.toContain("## Files that match your words");
  });

  it("gives a short brief that still holds the real facts", () => {
    const result = enhancePrompt({ draft: "Fix the invoice rounding in money.ts", context, mode: "short" });
    expect(result.prompt.startsWith("Goal: Fix the invoice rounding in money.ts")).toBe(true);
    expect(result.prompt).toContain("Files: `src/lib/money.ts`");
    expect(result.prompt).toContain("Rules: follow AGENTS.md.");
    expect(result.prompt).toContain("Check: `npm run test`");
    expect(result.prompt).toContain("Done:");
    expect(result.prompt).toContain("Limits: no commit, push or deploy");
    expect(result.prompt).not.toContain("## Goal");
    expect(result.prompt.length).toBeLessThanOrEqual(600);
  });

  it("reads the chat when asked and keeps only the stop line", () => {
    const result = enhancePrompt({
      draft: "Continue with the invoice tests",
      mode: "continuation",
      context,
      transcript: {
        read: true,
        lines: ["I split the rounding helper into src/lib/money.ts.", "The invoice tests still fail on discounts."],
        notices: ["[LIMITLESS RESUME] Usage limit reached — supervision maintained"],
      },
      session: { provider: "codex", state: "WAITING_FOR_RESET" },
    });
    expect(result.prompt).toContain("The chat stopped at: “The invoice tests still fail on discounts.”");
    expect(result.prompt).toContain("Files in play: src/lib/money.ts");
    expect(result.prompt).not.toContain("I split the rounding helper");
    expect(result.transcript.read).toBe(true);
    expect(result.facts.some(f => f.startsWith("Chat:"))).toBe(true);
    expect(result.prompt.length).toBeLessThanOrEqual(900);
  });

  it("says nothing about the chat when the log was not read", () => {
    const result = enhancePrompt({ draft: "Continue with the invoice tests", mode: "continuation", context });
    expect(result.prompt).not.toContain("The chat stopped at");
    expect(result.transcript.read).toBe(false);
  });

  it("refuses an empty draft with a warning instead of inventing a task", () => {
    const result = enhancePrompt({ draft: "   ", context });
    expect(result.prompt).toBe("");
    expect(result.findings[0]?.level).toBe("warn");
  });
});
