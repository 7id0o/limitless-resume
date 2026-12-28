/**
 * Read-only project facts used to build a work brief for an agent.
 *
 * Rules this module keeps:
 *  - it never writes, never runs a shell and never reads credential files;
 *  - it is bounded (entry count, depth, per-command timeout), so a huge folder
 *    cannot stall the control plane;
 *  - every failure degrades to fewer facts instead of an error: a missing
 *    folder, a broken manifest or an absent git binary is normal.
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";

export interface ProjectCommand {
  name: string;
  command: string;
}

export interface ProjectRule {
  file: string;
  lines: string[];
}

export interface ProjectContext {
  workspace: string;
  exists: boolean;
  stack: string[];
  packageManager?: string;
  commands: ProjectCommand[];
  conventions: string[];
  /** Lines read from the project's own instruction files. */
  rules?: ProjectRule[];
  entryFiles: string[];
  git?: { branch?: string; dirtyFiles: number; recentCommits: string[] };
  topFolders: Array<{ name: string; files: number }>;
  files: string[];
  fileCount: number;
  truncated: boolean;
}

const SKIP_DIRS = new Set([
  "node_modules", ".git", ".hg", ".svn", "dist", "build", "out", "coverage",
  "target", ".next", ".nuxt", ".turbo", ".cache", ".parcel-cache", ".venv",
  "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache",
  ".idea", ".vs", ".gradle", "vendor", "Pods", "tmp", "temp", "obj",
]);

const MAX_SCAN_ENTRIES = 4_000;
const MAX_DEPTH = 5;
const MAX_FILES = 250;
const GIT_TIMEOUT_MS = 2_000;

const CONVENTION_FILES = [
  "AGENTS.md", "CLAUDE.md", ".cursorrules", ".github/copilot-instructions.md",
  "CONTRIBUTING.md", "README.md", ".editorconfig",
  ".prettierrc", ".prettierrc.json", ".eslintrc", ".eslintrc.json", "eslint.config.js", "eslint.config.mjs",
  "tsconfig.json", "ruff.toml", "rustfmt.toml",
];

// Instruction files that the agent already follows. Only the first lines are
// read, and only to repeat the rules the project wrote for itself.
const RULE_FILES = ["AGENTS.md", "CLAUDE.md", ".cursorrules", ".github/copilot-instructions.md"];
const MAX_RULE_FILES = 2;
const MAX_RULE_LINES = 6;
const MAX_RULE_LINE_CHARS = 160;
const MAX_RULE_BYTES = 4_096;
const SECRET_LINE = /\b(api[_-]?key|access[_-]?token|password|passwd|secret|bearer|token)\s*[:=]/i;

const ENTRY_CANDIDATES = [
  "src/index.ts", "src/main.ts", "src/app.ts", "src/index.tsx", "src/main.tsx", "src/app.tsx",
  "index.js", "src/index.js", "main.py", "src/main.py", "app.py", "main.rs", "src/main.rs",
  "src/lib.rs", "cmd/main.go", "main.go", "src/main.jsx",
];

function readJson(file: string): Record<string, unknown> | undefined {
  try { return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>; } catch { return undefined; }
}

function git(workspace: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", ["-C", workspace, ...args], {
      timeout: GIT_TIMEOUT_MS,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

function detectPackageManager(workspace: string, pkg: Record<string, unknown> | undefined): string | undefined {
  const declared = typeof pkg?.packageManager === "string" ? pkg.packageManager.split("@")[0] : undefined;
  if (declared) return declared;
  if (existsSync(join(workspace, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(workspace, "bun.lockb")) || existsSync(join(workspace, "bun.lock"))) return "bun";
  if (existsSync(join(workspace, "yarn.lock"))) return "yarn";
  if (existsSync(join(workspace, "package-lock.json"))) return "npm";
  return undefined;
}

function packageCommands(workspace: string, pkg: Record<string, unknown> | undefined, pm: string | undefined): ProjectCommand[] {
  const scripts = pkg?.scripts;
  if (!scripts || typeof scripts !== "object" || Array.isArray(scripts)) return [];
  const names = Object.keys(scripts as Record<string, unknown>);
  const preferred = ["test", "typecheck", "lint", "build", "check", "format", "ui:build", "dev", "start"];
  const picked = preferred.filter(n => names.includes(n)).slice(0, 5);
  if (picked.length === 0) picked.push(...names.slice(0, 3));
  const runner = pm === "pnpm" ? "pnpm" : pm === "yarn" ? "yarn" : pm === "bun" ? "bun run" : "npm run";
  return picked.map(name => ({ name, command: `${runner} ${name}` }));
}

function stackFor(workspace: string, files: Set<string>, pkg: Record<string, unknown> | undefined): string[] {
  const stack: string[] = [];
  const deps = { ...(pkg?.dependencies as Record<string, unknown> | undefined), ...(pkg?.devDependencies as Record<string, unknown> | undefined) };
  const has = (name: string): boolean => Object.prototype.hasOwnProperty.call(deps, name);
  if (pkg) {
    const engines = pkg.engines as Record<string, unknown> | undefined;
    const nodeVersion = typeof engines?.node === "string" ? engines.node.replace(/^[^\d]*/, "") : "";
    stack.push(nodeVersion ? `Node.js (${nodeVersion})` : "Node.js");
    if (files.has("tsconfig.json") || has("typescript")) stack.push("TypeScript");
    if (has("preact")) stack.push("Preact");
    else if (has("react")) stack.push("React");
    else if (has("vue")) stack.push("Vue");
    else if (has("svelte")) stack.push("Svelte");
    if (has("next")) stack.push("Next.js");
    else if (has("vite")) stack.push("Vite");
    else if (has("express")) stack.push("Express");
    else if (has("fastify")) stack.push("Fastify");
    else if (has("commander")) stack.push("CLI (commander)");
    if (has("vitest")) stack.push("vitest tests");
    else if (has("jest")) stack.push("jest tests");
    if (has("playwright") || has("@playwright/test")) stack.push("Playwright");
    if (has("electron")) stack.push("Electron");
    if (has("@tauri-apps/cli")) stack.push("Tauri");
  }
  if (files.has("pyproject.toml") || files.has("requirements.txt") || files.has("setup.py")) stack.push("Python");
  if (files.has("Cargo.toml")) stack.push("Rust");
  if (files.has("go.mod")) stack.push("Go");
  if (files.has("Gemfile")) stack.push("Ruby");
  if (files.has("pom.xml") || files.has("build.gradle")) stack.push("Java");
  if ([...files].some(f => f.endsWith(".csproj"))) stack.push(".NET");
  if (files.has("Dockerfile") || files.has("docker-compose.yml")) stack.push("Docker");
  return [...new Set(stack)];
}

/** Read the first lines of one instruction file. Bounded and secret-safe. */
function readRuleLines(file: string): string[] {
  let text: string;
  try {
    const fd = openSync(file, "r");
    try {
      const buf = Buffer.alloc(MAX_RULE_BYTES);
      const n = readSync(fd, buf, 0, MAX_RULE_BYTES, 0);
      text = buf.subarray(0, n).toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return [];
  }
  if (text.includes("\u0000")) return []; // binary file: not a rule list
  const lines: string[] = [];
  let inFence = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("```")) { inFence = !inFence; continue; }
    if (inFence) continue;                      // a code block is an example, not a rule
    if (!line) continue;
    if (SECRET_LINE.test(line)) continue;       // never copy a key into a prompt
    lines.push(line.length > MAX_RULE_LINE_CHARS ? `${line.slice(0, MAX_RULE_LINE_CHARS)}…` : line);
    if (lines.length >= MAX_RULE_LINES) break;
  }
  return lines;
}

function rulesFor(workspace: string): ProjectRule[] {
  const out: ProjectRule[] = [];
  for (const file of RULE_FILES) {
    if (out.length >= MAX_RULE_FILES) break;
    const path = join(workspace, file);
    if (!existsSync(path)) continue;
    const lines = readRuleLines(path);
    if (lines.length) out.push({ file, lines });
  }
  return out;
}

function conventionsFor(files: Set<string>): string[] {
  const found = CONVENTION_FILES.filter(f => files.has(f));
  // AGENTS.md / CLAUDE.md first: they are the agent's own instructions.
  const priority = ["AGENTS.md", "CLAUDE.md", ".cursorrules", ".github/copilot-instructions.md"];
  return found.sort((a, b) => {
    const ai = priority.indexOf(a), bi = priority.indexOf(b);
    return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi) || a.localeCompare(b);
  }).slice(0, 6);
}

function entryFilesFor(files: Set<string>, pkg: Record<string, unknown> | undefined): string[] {
  const found = new Set<string>();
  const main = typeof pkg?.main === "string" ? pkg.main.replace(/^\.\//, "") : undefined;
  if (main && files.has(main)) found.add(main);
  const bin = pkg?.bin;
  const binPaths = typeof bin === "string" ? [bin] : bin && typeof bin === "object" ? Object.values(bin as Record<string, unknown>).filter((v): v is string => typeof v === "string") : [];
  for (const b of binPaths.slice(0, 2)) {
    const rel = b.replace(/^\.\//, "");
    if (files.has(rel)) found.add(rel);
  }
  for (const candidate of ENTRY_CANDIDATES) {
    if (found.size >= 5) break;
    if (files.has(candidate)) found.add(candidate);
  }
  return [...found].slice(0, 5);
}

/**
 * Walk the workspace once. Returns the bounded file sample plus a real count so
 * the brief can say "124 files" instead of guessing.
 */
function scan(workspace: string): { files: string[]; fileCount: number; truncated: boolean; folderCounts: Map<string, number> } {
  const files: string[] = [];
  const folderCounts = new Map<string, number>();
  let fileCount = 0;
  let visited = 0;
  let truncated = false;
  const queue: Array<{ dir: string; rel: string; depth: number }> = [{ dir: workspace, rel: "", depth: 0 }];
  while (queue.length > 0) {
    const { dir, rel, depth } = queue.shift()!;
    let entries: import("node:fs").Dirent[];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (++visited > MAX_SCAN_ENTRIES) { truncated = true; break; }
      if (entry.name.startsWith(".") && entry.name !== ".github") continue;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      let isDir = entry.isDirectory();
      const isFile = entry.isFile();
      if (entry.isSymbolicLink()) isDir = false;
      if (isDir) {
        if (depth + 1 > MAX_DEPTH || SKIP_DIRS.has(entry.name)) continue;
        queue.push({ dir: join(dir, entry.name), rel: childRel, depth: depth + 1 });
        continue;
      }
      if (!isFile) continue;
      fileCount++;
      // Only real folders: files at the project root are counted, not ranked.
      if (childRel.includes("/")) {
        const top = childRel.slice(0, childRel.indexOf("/"));
        folderCounts.set(top, (folderCounts.get(top) ?? 0) + 1);
      }
      if (files.length < MAX_FILES) files.push(childRel);
    }
    if (truncated) break;
  }
  return { files, fileCount, truncated, folderCounts };
}

export function collectProjectContext(workspaceInput: string): ProjectContext {
  const workspace = resolve(workspaceInput);
  const empty: ProjectContext = {
    workspace, exists: false, stack: [], commands: [], conventions: [], rules: [], entryFiles: [],
    topFolders: [], files: [], fileCount: 0, truncated: false,
  };
  try {
    if (!statSync(workspace).isDirectory()) return empty;
  } catch { return empty; }

  const { files, fileCount, truncated, folderCounts } = scan(workspace);
  const fileSet = new Set(files);
  const pkg = readJson(join(workspace, "package.json"));
  const pm = detectPackageManager(workspace, pkg);
  const commands = packageCommands(workspace, pkg, pm);
  if (commands.length === 0 && fileSet.has("pyproject.toml")) commands.push({ name: "test", command: "pytest" });
  if (commands.length === 0 && fileSet.has("Cargo.toml")) commands.push({ name: "test", command: "cargo test" });
  if (commands.length === 0 && fileSet.has("go.mod")) commands.push({ name: "test", command: "go test ./..." });

  const branch = git(workspace, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const status = git(workspace, ["status", "--porcelain"]);
  const log = git(workspace, ["log", "-5", "--pretty=%s"]);
  const gitFacts = branch || status !== undefined || log !== undefined
    ? {
        branch: branch || undefined,
        dirtyFiles: status ? status.split(/\r?\n/).filter(Boolean).length : 0,
        recentCommits: log ? log.split(/\r?\n/).filter(Boolean).slice(0, 5) : [],
      }
    : undefined;

  const topFolders = [...folderCounts.entries()]
    .map(([name, count]) => ({ name, files: count }))
    .sort((a, b) => b.files - a.files || a.name.localeCompare(b.name))
    .slice(0, 6);

  return {
    workspace,
    exists: true,
    stack: stackFor(workspace, fileSet, pkg),
    packageManager: pm,
    commands,
    conventions: conventionsFor(fileSet),
    rules: rulesFor(workspace),
    entryFiles: entryFilesFor(fileSet, pkg),
    git: gitFacts,
    topFolders,
    files,
    fileCount,
    truncated,
  };
}

/** One human line per fact, for the prompt body and the UI preview. */
export function contextFacts(ctx: ProjectContext): string[] {
  if (!ctx.exists) return [];
  const lines: string[] = [];
  if (ctx.stack.length) lines.push(`Stack: ${ctx.stack.join(", ")}`);
  if (ctx.fileCount) {
    const folders = ctx.topFolders.slice(0, 4).map(f => `${f.name}/ (${f.files})`).join(", ");
    lines.push(`Files: ${ctx.fileCount}${ctx.truncated ? "+" : ""}${folders ? ` · main folders: ${folders}` : ""}`);
  }
  if (ctx.commands.length) lines.push(`Commands: ${ctx.commands.map(c => `\`${c.command}\``).join(", ")}`);
  const rules = ctx.rules ?? [];
  if (rules.length) {
    lines.push(`Rules: ${rules.map(r => `${r.file} (${r.lines.length} line${r.lines.length === 1 ? "" : "s"} read)`).join(", ")}`);
  }
  if (ctx.conventions.length) lines.push(`Conventions: ${ctx.conventions.join(", ")}`);  if (ctx.entryFiles.length) lines.push(`Start here: ${ctx.entryFiles.map(f => `\`${f}\``).join(", ")}`);
  if (ctx.git) {
    const parts: string[] = [];
    if (ctx.git.branch) parts.push(`branch ${ctx.git.branch}`);
    parts.push(ctx.git.dirtyFiles === 0 ? "clean tree" : `${ctx.git.dirtyFiles} uncommitted file(s)`);
    lines.push(`Git: ${parts.join(", ")}`);
    if (ctx.git.recentCommits.length) lines.push(`Recent commits: ${ctx.git.recentCommits.slice(0, 3).map(c => `"${c}"`).join(" · ")}`);
  }
  return lines;
}

export const PROJECT_CONTEXT_LIMITS = { MAX_DEPTH, MAX_FILES, MAX_SCAN_ENTRIES, GIT_TIMEOUT_MS, MAX_RULE_FILES, MAX_RULE_LINES, MAX_RULE_BYTES };

/** Words that carry no file meaning. Keeping them out avoids false matches. */
const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "when", "then", "than", "them",
  "their", "there", "these", "those", "make", "made", "add", "adds", "fix", "fixes", "use", "used",
  "all", "not", "but", "you", "your", "are", "was", "were", "has", "have", "had", "can", "could",
  "should", "must", "will", "would", "does", "did", "only", "also", "more", "less", "new", "old",
  "one", "two", "out", "via", "per", "any", "each", "every", "some", "just", "like", "want",
  "need", "after", "before", "while", "about", "over", "under", "same", "real", "good", "bad",
  "work", "works", "working", "thing", "things", "page", "button", "code", "test", "tests", "please",
]);

const FILE_EXT = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "md", "json", "py", "rs", "go", "rb", "java", "cs",
  "css", "scss", "html", "yml", "yaml", "toml", "sh", "ps1", "sql", "vue", "svelte", "lock",
]);

function draftTokens(draft: string): string[] {
  const found = draft.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? [];
  return [...new Set(found.filter(t => !STOP_WORDS.has(t)))].slice(0, 40);
}

/**
 * Real paths whose name matches the words of the draft. This is how the brief
 * can point at the files the work will touch without inventing anything.
 */
export function likelyFiles(draft: string, files: readonly string[], limit = 6): string[] {
  const tokens = draftTokens(draft);
  if (tokens.length === 0 || files.length === 0) return [];
  const scored: Array<{ file: string; score: number }> = [];
  for (const file of files) {
    const parts = file.toLowerCase().split(/[^a-z0-9_]+/).filter(Boolean);
    if (parts.length === 0) continue;
    // The name is the part before the extension: "money" in "src/lib/money.ts".
    const named = parts.length > 1 && FILE_EXT.has(parts[parts.length - 1]!) ? parts.slice(0, -1) : parts;
    const base = named[named.length - 1]!;
    let score = 0;
    for (const token of tokens) {
      if (base === token || base === `${token}s` || `${base}s` === token) score += 3;
      else if (parts.includes(token)) score += 2;
      else if (token.length >= 4 && base.includes(token)) score += 1;
    }
    if (score > 0) scored.push({ file, score });
  }
  return scored
    .sort((a, b) => b.score - a.score || a.file.length - b.file.length || a.file.localeCompare(b.file))
    .slice(0, limit)
    .map(s => s.file);
}
