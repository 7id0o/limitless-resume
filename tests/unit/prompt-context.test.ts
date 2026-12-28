/**
 * Project context is the real difference between a generic prompt template and
 * a brief: it must report the true stack, commands, conventions and folders of
 * the workspaces the user picks, skip build noise, and never throw on a folder
 * that is missing or broken.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectProjectContext, contextFacts, likelyFiles, PROJECT_CONTEXT_LIMITS } from "../../src/prompt/projectContext.ts";

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "limitless-prompt-ctx-"));
  mkdirSync(join(root, "src", "lib"), { recursive: true });
  mkdirSync(join(root, "tests"), { recursive: true });
  mkdirSync(join(root, "node_modules", "left-pad"), { recursive: true });
  mkdirSync(join(root, "dist"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({
    name: "sample-app",
    main: "src/index.ts",
    packageManager: "npm@10.8.0",
    scripts: { build: "tsc", test: "vitest run", typecheck: "tsc --noEmit", lint: "eslint .", deploy: "echo no" },
    dependencies: { commander: "^14.0.0" },
    devDependencies: { typescript: "^5.6.0", vitest: "^2.0.0" },
    engines: { node: ">=22" },
  }));
  writeFileSync(join(root, "package-lock.json"), "{}");
  writeFileSync(join(root, "tsconfig.json"), "{}");
  writeFileSync(join(root, "AGENTS.md"), [
    "# agent rules",
    "Use plain English in every message.",
    "```sh",
    "npm run test",
    "```",
    "Never print an API key.",
    "API_KEY=sk-live-123",
    "Run the focused test before the full suite.",
    "",
  ].join("\n"));
  writeFileSync(join(root, "README.md"), "# sample\n");
  writeFileSync(join(root, "src", "index.ts"), "export {};\n");
  writeFileSync(join(root, "src", "lib", "money.ts"), "export const cents = (n: number) => Math.round(n * 100);\n");
  writeFileSync(join(root, "tests", "money.test.ts"), "export {};\n");
  writeFileSync(join(root, "node_modules", "left-pad", "index.js"), "");
  writeFileSync(join(root, "dist", "index.js"), "");
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("collectProjectContext", () => {
  it("reports the real stack, commands, conventions and entry files", () => {
    const ctx = collectProjectContext(root);
    expect(ctx.exists).toBe(true);
    expect(ctx.stack).toContain("Node.js (22)");
    expect(ctx.stack).toContain("TypeScript");
    expect(ctx.stack).toContain("vitest tests");
    expect(ctx.packageManager).toBe("npm");
    const commands = ctx.commands.map(c => c.command);
    expect(commands[0]).toBe("npm run test");
    expect(commands).toContain("npm run build");
    expect(commands).toContain("npm run typecheck");
    // Scripts outside the useful set are not listed.
    expect(commands).not.toContain("npm run deploy");
    // Agent instructions come first.
    expect(ctx.conventions[0]).toBe("AGENTS.md");
    expect(ctx.conventions).toContain("tsconfig.json");
    expect(ctx.entryFiles).toContain("src/index.ts");
    expect(ctx.topFolders[0]?.name).toBe("src");
    expect(ctx.topFolders[0]?.files).toBe(2);
    expect(ctx.files).toContain("src/lib/money.ts");
  });

  it("skips build and dependency folders and counts the real files", () => {
    const ctx = collectProjectContext(root);
    expect(ctx.files.some(f => f.startsWith("node_modules/"))).toBe(false);
    expect(ctx.files.some(f => f.startsWith("dist/"))).toBe(false);
    // package.json, lock, tsconfig, AGENTS, README, src x2, tests x1
    expect(ctx.fileCount).toBe(8);
    expect(ctx.files.length).toBeLessThanOrEqual(PROJECT_CONTEXT_LIMITS.MAX_FILES);
  });

  it("returns exists=false for a missing folder instead of throwing", () => {
    const ctx = collectProjectContext(join(root, "does-not-exist"));
    expect(ctx.exists).toBe(false);
    expect(contextFacts(ctx)).toEqual([]);
  });

  it("turns the context into short human facts", () => {
    const facts = contextFacts(collectProjectContext(root));
    expect(facts.some(f => f.startsWith("Stack: Node.js (22), TypeScript"))).toBe(true);
    expect(facts.some(f => f.includes("npm run test"))).toBe(true);
    expect(facts.some(f => f.startsWith("Conventions: AGENTS.md"))).toBe(true);
    expect(facts.some(f => f.includes("Start here:"))).toBe(true);
  });

  it("reads the first real lines of the project's own instruction file", () => {
    const ctx = collectProjectContext(root);
    expect(ctx.rules?.[0]?.file).toBe("AGENTS.md");
    const lines = ctx.rules?.[0]?.lines ?? [];
    expect(lines[0]).toBe("# agent rules");
    expect(lines).toContain("Use plain English in every message.");
    expect(lines).toContain("Run the focused test before the full suite.");
    // A fenced example is not a rule, and a secret line is never copied.
    expect(lines).not.toContain("npm run test");
    expect(lines.some(l => l.includes("sk-live-123"))).toBe(false);
    expect(lines.length).toBeLessThanOrEqual(PROJECT_CONTEXT_LIMITS.MAX_RULE_LINES);
    expect(contextFacts(ctx).some(f => f.startsWith("Rules: AGENTS.md"))).toBe(true);
  });

  it("points at real files whose name matches the draft", () => {
    const ctx = collectProjectContext(root);
    expect(likelyFiles("the money helper rounds wrong", ctx.files)).toContain("src/lib/money.ts");
    expect(likelyFiles("money tests are missing", ctx.files)).toContain("tests/money.test.ts");
    // Nothing in the folder matches, so nothing is invented.
    expect(likelyFiles("add a login screen", ctx.files)).toEqual([]);
    expect(likelyFiles("", ctx.files)).toEqual([]);
  });

  it("reads git branch and recent commits when the folder is a repository", (ctx) => {
    let gitOk = true;
    try {
      execFileSync("git", ["init", "-q"], { cwd: root, stdio: "ignore" });
      execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "add", "package.json", "README.md"], { cwd: root, stdio: "ignore" });
      execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "seed sample app"], { cwd: root, stdio: "ignore" });
    } catch {
      gitOk = false;
    }
    if (!gitOk) { ctx.skip("git is not available on this machine"); return; }
    const facts = collectProjectContext(root);
    expect(facts.git?.recentCommits).toContain("seed sample app");
    expect(facts.git?.branch?.length ?? 0).toBeGreaterThan(0);
    expect(facts.git?.dirtyFiles ?? 0).toBeGreaterThan(0);
  });
});
