/**
 * Prompt enhancer: turns a rough instruction into a work brief.
 *
 * It is deterministic on purpose. It never calls a model, so it costs no quota,
 * needs no credentials and always returns the same text for the same input.
 * The user's own words stay verbatim at the top — the enhancer adds real facts
 * from the workspace (stack, commands, files, git state), a start rule, a done
 * check and the safety limits this project already follows.
 */
import { contextFacts, type ProjectContext } from "./projectContext.ts";

export type PromptMode = "task" | "continuation";
export type DraftKind = "bug" | "feature" | "refactor" | "tests" | "docs" | "review" | "task";

export interface DraftFinding {
  level: "info" | "warn";
  text: string;
}

export interface SessionFacts {
  provider?: string;
  state?: string;
  taskRef?: string;
  lastError?: string;
  resumeCount?: number;
  resetAtMs?: number;
}

export interface EnhanceInput {
  draft: string;
  mode?: PromptMode;
  session?: SessionFacts;
  context?: ProjectContext;
  now?: number;
}

export interface EnhancedPrompt {
  prompt: string;
  kind: DraftKind;
  findings: DraftFinding[];
  facts: string[];
}

const KIND_RULES: Array<{ kind: DraftKind; re: RegExp }> = [
  { kind: "review", re: /\b(review|audit|look over|second opinion|inspect|assess|sanity check)\b/i },
  { kind: "bug", re: /\b(bug|broken|breaks?|crash|error|exception|fail(s|ed|ing)?|regression|wrong|flaky|does ?n[o']t work|not working|fix)\b/i },
  { kind: "tests", re: /\b(test|tests|testing|coverage|spec|specs)\b/i },
  { kind: "docs", re: /\b(doc|docs|documentation|readme|changelog|guide)\b/i },
  { kind: "refactor", re: /\b(refactor|clean ?up|simplify|rename|move|split|extract|dedupe|tidy)\b/i },
  { kind: "feature", re: /\b(add|implement|support|create|build|introduce|new|feature|button|page|screen|route|endpoint|command|option|flag)\b/i },
];

const KIND_LABEL: Record<DraftKind, string> = {
  bug: "bug fix",
  feature: "feature",
  refactor: "refactor",
  tests: "tests",
  docs: "docs",
  review: "review",
  task: "task",
};

export const DRAFT_KIND_LABEL = KIND_LABEL;

const ACTION_VERBS = /\b(add|fix|remove|delete|rename|move|change|update|make|build|create|implement|support|refactor|simplify|split|extract|test|cover|document|write|check|review|audit|investigate|explain|verify|ensure|replace|migrate|optimi[sz]e|improve|tune|reduce|speed up|continue|resume|finish|carry on|wrap up)\b/i;
const DONE_WORDS = /\b(should|must|expect|expected|done|acceptance|verify|verified|test|tests|pass|passes|works|working|returns|shows|result|criteria)\b/i;
const TARGET_WORDS = /(\.[a-z]{1,4}\b|[\\/]|\b(page|screen|component|route|endpoint|button|command|function|class|file|module|tab|form|api|cli|ui|config|test|hook|provider|session)\b)/i;
const VAGUE_WORDS = /(fix it|make it better|make it work|improve it|clean it up|something like|whatever|et cetera|etc\.?|and so on|somehow|the usual)/i;
const SECRET_WORDS = /\b(api[_-]?key|access[_-]?token|password|passwd|secret|bearer)\s*[:=]/i;
const QUESTION_START = /^\s*(what|why|how|when|where|which|who|can|could|should|is|are|does|do|did|explain)\b/i;

export function classifyDraft(draft: string): DraftKind {
  for (const rule of KIND_RULES) if (rule.re.test(draft)) return rule.kind;
  return "task";
}

export function analyzeDraft(draft: string): DraftFinding[] {
  const text = draft.trim();
  const findings: DraftFinding[] = [];
  if (!text) return findings;
  if (text.length < 30) {
    findings.push({ level: "warn", text: "The draft is short. Name the area and the result you want, then improve it again." });
  }
  const vague = VAGUE_WORDS.exec(text);
  if (vague) {
    findings.push({ level: "warn", text: `Vague wording: “${vague[0]}”. Say what should be different.` });
  }
  if (!ACTION_VERBS.test(text)) {
    findings.push({ level: "info", text: "No clear action verb. A brief starts with one: add, fix, remove, rename, test, document." });
  }
  if (!DONE_WORDS.test(text)) {
    findings.push({ level: "info", text: "No definition of done. The brief adds a check so the agent stops at the right place." });
  }
  if (!TARGET_WORDS.test(text)) {
    findings.push({ level: "info", text: "No file or area named. The brief points at the project files it found." });
  }
  if (SECRET_WORDS.test(text)) {
    findings.push({ level: "warn", text: "This looks like a secret. Remove keys and passwords: the agent never needs them in a prompt." });
  }
  if (text.length > 4_000) {
    findings.push({ level: "warn", text: "Long draft. Long prompts bury the task; your words stay at the top of the brief, unchanged." });
  }
  if (QUESTION_START.test(text) && text.endsWith("?")) {
    findings.push({ level: "info", text: "This reads as a question. Add the change you want if you expect code, not only an answer." });
  }
  return findings;
}

interface KindPlan {
  before: string[];
  done: string[];
}

const KIND_PLANS: Record<DraftKind, KindPlan> = {
  bug: {
    before: [
      "Reproduce the problem first, and say what you saw before you change code.",
      "Find the cause. Do not hide the error, skip a test or widen a check to make it pass.",
    ],
    done: ["The reproduction no longer fails, and the cause is explained.", "A test fails before the fix and passes after it."],
  },
  feature: {
    before: [
      "Reuse the existing helpers and match the current architecture before you add anything new.",
      "Update the tests and the docs that cover this area.",
    ],
    done: ["The new behaviour is covered by a test, and the existing tests still pass.", "The docs describe what the code does now."],
  },
  refactor: {
    before: ["Keep the behaviour identical. Do not mix the refactor with a new feature or a fix.", "Run the tests before and after the change."],
    done: ["Same behaviour, clearer or smaller code, tests unchanged and passing."],
  },
  tests: {
    before: ["Cover the changed logic and the failure path, not only the happy path.", "Make each new test fail when the code it covers is broken."],
    done: ["The new tests fail without the code they cover, and pass with it."],
  },
  docs: {
    before: ["Change documentation only. Do not change code in this step.", "Keep the existing structure and tone, and correct only what is wrong."],
    done: ["The docs match the code as it is now, with real paths and real commands."],
  },
  review: {
    before: ["Read only. Do not change code in this step.", "Report findings worst first, each with the file, the line and the risk."],
    done: ["A short list of findings with file and line, and a clear statement of what you could not check."],
  },
  task: {
    before: ["Ask one short question if the task is ambiguous. Do not guess a requirement.", "Open every file you plan to change before you edit it."],
    done: ["The task is complete and the checks pass."],
  },
};

function contextBlock(ctx: ProjectContext | undefined): string[] {
  const facts = ctx ? contextFacts(ctx) : [];
  if (facts.length === 0) return [];
  return ["", "## Project facts (read from the folder, no file contents)", ...facts.map(f => `- ${f}`)];
}

function limitsBlock(): string[] {
  return [
    "",
    "## Limits",
    "- Do not commit, push, deploy or release unless I ask.",
    "- Ask before you delete data or change system settings.",
    "- Never ask for or print credentials or tokens.",
  ];
}

function commandsLine(ctx: ProjectContext | undefined): string | undefined {
  if (!ctx || ctx.commands.length === 0) return undefined;
  const tests = ctx.commands.find(c => /test|check|typecheck/i.test(c.name));
  const build = ctx.commands.find(c => /build/i.test(c.name));
  const picked = [tests, build].filter((c): c is { name: string; command: string } => Boolean(c));
  const unique = [...new Map(picked.map(c => [c.command, c])).values()];
  if (unique.length === 0) return undefined;
  return unique.map(c => `\`${c.command}\``).join(" and ");
}

function taskBrief(draft: string, kind: DraftKind, ctx: ProjectContext | undefined): string {
  const plan = KIND_PLANS[kind];
  const check = commandsLine(ctx);
  const lines: string[] = [
    "## Goal",
    draft,
    ...contextBlock(ctx),
    "",
    "## Before you start",
    "- Open every file you change and cite real paths. Do not invent files, APIs or commands.",
    "- Match the existing structure, naming and style. Do not touch unrelated files.",
    ...plan.before.map(line => `- ${line}`),
    "",
    "## Done means",
    ...plan.done.map(line => `- ${line}`),
    ...(check ? [`- Run ${check}, then report the result.`] : []),
    "- Report what changed, why, and what you could not check.",
    ...limitsBlock(),
  ];
  return lines.join("\n");
}

function structuredDraft(draft: string, ctx: ProjectContext | undefined): string {
  return [draft, ...contextBlock(ctx), ...limitsBlock()].join("\n");
}

function continuationBrief(draft: string, ctx: ProjectContext | undefined, session: SessionFacts | undefined, now: number): string {
  const notes: string[] = [];
  if (session?.state === "WAITING_FOR_RESET") notes.push("The last run stopped at a usage limit.");
  else if (session?.state) notes.push(`Session state: ${session.state.toLowerCase().replace(/_/g, " ")}.`);
  if (session?.resumeCount && session.resumeCount > 0) notes.push(`This is continuation ${session.resumeCount + 1}.`);
  if (session?.taskRef) notes.push(`Original task: ${session.taskRef.replace(/\.$/, "")}.`);
  if (session?.resetAtMs && session.resetAtMs > now) notes.push(`The quota reset was at ${new Date(session.resetAtMs).toLocaleString()}.`);
  const check = commandsLine(ctx);
  const lines = [
    draft,
    notes.length ? notes.join(" ") : "",
    "Continue the same conversation; do not start over or repeat finished work.",
    check ? `Run ${check}, then report the result.` : "Report what changed, why, and what you could not check.",
  ].filter(Boolean);
  // The message is typed into an open agent window: keep it short.
  const text = lines.join("\n");
  return text.length > 900 ? text.slice(0, 900).trimEnd() : text;
}

export function enhancePrompt(input: EnhanceInput): EnhancedPrompt {
  const draft = input.draft.replace(/\r\n/g, "\n").trim();
  const kind = classifyDraft(draft);
  const findings = analyzeDraft(draft);
  const facts = input.context ? contextFacts(input.context) : [];
  if (!draft) {
    return { prompt: "", kind, findings: [{ level: "warn", text: "Write a few words first, then improve them." }], facts };
  }
  const now = input.now ?? Date.now();
  if (input.mode === "continuation") {
    // A typed follow-up only needs real warnings (a secret, a vague line);
    // "no definition of done" advice does not fit a short window message.
    return { prompt: continuationBrief(draft, input.context, input.session, now), kind, findings: findings.filter(f => f.level === "warn"), facts };
  }
  const hasStructure = /^#{1,3}\s/m.test(draft) || /\b(acceptance criteria|definition of done|done when)\b/i.test(draft);
  const prompt = hasStructure ? structuredDraft(draft, input.context) : taskBrief(draft, kind, input.context);
  if (hasStructure) findings.push({ level: "info", text: "Your draft already has sections. Only the project facts and the limits were added." });
  return { prompt, kind, findings, facts };
}
