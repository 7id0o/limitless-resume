/**
 * Prompt enhancer: turns a rough instruction into a work brief.
 *
 * It is deterministic on purpose. It never calls a model, so it costs no quota,
 * needs no credentials and always returns the same text for the same input.
 * The user's own words stay verbatim at the top — the enhancer adds real facts
 * from the workspace (stack, commands, files, git state), a start rule, a done
 * check and the safety limits this project already follows.
 */
import { contextFacts, likelyFiles, type ProjectContext, type ProjectRule } from "./projectContext.ts";
import { EMPTY_TRANSCRIPT, filesInText, type TranscriptFacts } from "./transcript.ts";

export type PromptMode = "task" | "continuation" | "short";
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
  /** Last lines of the session log, when the user asked to read the chat. */
  transcript?: TranscriptFacts;
  now?: number;
}

export interface EnhancedPrompt {
  prompt: string;
  kind: DraftKind;
  findings: DraftFinding[];
  /** Human lines for the preview panel. */
  facts: string[];
  /** Real project paths whose name matches the draft. */
  files: string[];
  /** Lines read from the project's own instruction files. */
  rules: ProjectRule[];
  transcript: TranscriptFacts;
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
  return ["", "## Project facts (read from folder names, file names and your rule files)", ...facts.map(f => `- ${f}`)];
}

function likelyBlock(files: string[]): string[] {
  if (files.length === 0) return [];
  return ["", "## Files that match your words", ...files.map(f => `- \`${f}\``)];
}

function rulesBlock(rules: ProjectRule[]): string[] {
  if (rules.length === 0) return [];
  const lines: string[] = [];
  for (const rule of rules) {
    lines.push("", `## Project rules (${rule.file})`, ...rule.lines.map(line => `- ${line}`));
  }
  return lines;
}

function short(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

/** The chat tail, kept to a few lines: the agent already has the transcript. */
function chatBlock(transcript: TranscriptFacts, chatFiles: string[], maxLines: number): string[] {
  if (!transcript.read) return [];
  const lines: string[] = [];
  for (const line of transcript.lines.slice(-maxLines)) lines.push(`- The chat stopped at: “${short(line, 160)}”`);
  if (transcript.notices.length) lines.push(`- Last notice: ${short(transcript.notices[transcript.notices.length - 1]!, 160)}`);
  if (chatFiles.length) lines.push(`- Files in play in the chat: ${chatFiles.map(f => `\`${f}\``).join(", ")}`);
  if (lines.length === 0) return [];
  return ["", "## Where the chat stopped", ...lines];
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

interface BriefData {
  ctx?: ProjectContext;
  files: string[];
  rules: ProjectRule[];
  transcript: TranscriptFacts;
  chatFiles: string[];
}

function taskBrief(draft: string, kind: DraftKind, data: BriefData): string {
  const plan = KIND_PLANS[kind];
  const check = commandsLine(data.ctx);
  const lines: string[] = [
    "## Goal",
    draft,
    ...contextBlock(data.ctx),
    ...likelyBlock(data.files),
    ...rulesBlock(data.rules),
    ...chatBlock(data.transcript, data.chatFiles, 2),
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

function structuredDraft(draft: string, data: BriefData): string {
  return [
    draft,
    ...contextBlock(data.ctx),
    ...likelyBlock(data.files),
    ...rulesBlock(data.rules),
    ...chatBlock(data.transcript, data.chatFiles, 2),
    ...limitsBlock(),
  ].join("\n");
}

function continuationBrief(draft: string, data: BriefData, session: SessionFacts | undefined, now: number): string {
  const notes: string[] = [];
  if (session?.state === "WAITING_FOR_RESET") notes.push("The last run stopped at a usage limit.");
  else if (session?.state) notes.push(`Session state: ${session.state.toLowerCase().replace(/_/g, " ")}.`);
  if (session?.resumeCount && session.resumeCount > 0) notes.push(`This is continuation ${session.resumeCount + 1}.`);
  if (session?.taskRef) notes.push(`Original task: ${session.taskRef.replace(/\.$/, "")}.`);
  if (session?.resetAtMs && session.resetAtMs > now) notes.push(`The quota reset was at ${new Date(session.resetAtMs).toLocaleString()}.`);
  const stopped = data.transcript.read && data.transcript.lines.length
    ? `The chat stopped at: “${short(data.transcript.lines[data.transcript.lines.length - 1]!, 140)}”.`
    : "";
  const inPlay = data.chatFiles.length ? `Files in play: ${data.chatFiles.slice(0, 4).map(f => f.replace(/\\/g, "/")).join(", ")}.` : "";
  const check = commandsLine(data.ctx);
  const lines = [
    draft,
    notes.length ? notes.join(" ") : "",
    stopped,
    inPlay,
    "Continue the same conversation; do not start over or repeat finished work.",
    check ? `Run ${check}, then report the result.` : "Report what changed, why, and what you could not check.",
  ].filter(Boolean);
  // The message is typed into an open agent window: keep it short.
  const text = lines.join("\n");
  return text.length > 900 ? text.slice(0, 900).trimEnd() : text;
}

/** A compact brief for a small box or a cramped prompt field. */
function shortBrief(draft: string, kind: DraftKind, data: BriefData): string {
  const firstLine = draft.split("\n")[0]!.trim();
  const target = data.files.length > 0
    ? data.files.slice(0, 3).map(f => `\`${f}\``).join(", ")
    : (data.ctx?.entryFiles ?? []).slice(0, 2).map(f => `\`${f}\``).join(", ");
  const check = commandsLine(data.ctx);
  const lines = [`Goal: ${short(firstLine, 220)}`];
  if (target) lines.push(`Files: ${target}`);
  if (data.rules.length > 0) lines.push(`Rules: follow ${data.rules.map(r => r.file).join(", ")}.`);
  if (data.transcript.read && data.transcript.lines.length) {
    lines.push(`The chat stopped at: “${short(data.transcript.lines[data.transcript.lines.length - 1]!, 120)}”.`);
  }
  if (check) lines.push(`Check: ${check}.`);
  lines.push(`Done: ${KIND_PLANS[kind].done[0]}`);
  lines.push("Limits: no commit, push or deploy; ask before deletes; never print secrets.");
  return lines.join("\n");
}

export function enhancePrompt(input: EnhanceInput): EnhancedPrompt {
  const draft = input.draft.replace(/\r\n/g, "\n").trim();
  const kind = classifyDraft(draft);
  const findings = analyzeDraft(draft);
  const ctx = input.context?.exists ? input.context : undefined;
  const transcript = input.transcript ?? EMPTY_TRANSCRIPT;
  const files = ctx ? likelyFiles(draft, ctx.files) : [];
  const chatFiles = ctx && transcript.read ? filesInText([...transcript.lines, ...transcript.notices], ctx.files, 4) : [];
  const rules = ctx?.rules ?? [];

  // Panel lines: the situation first, then what the folder says.
  const facts: string[] = [];
  if (transcript.read && transcript.lines.length > 0) facts.push(`Chat: “${short(transcript.lines[transcript.lines.length - 1]!, 140)}”`);
  if (chatFiles.length > 0) facts.push(`Chat mentions: ${chatFiles.map(f => `\`${f}\``).join(", ")}`);
  if (files.length > 0) facts.push(`Likely files: ${files.map(f => `\`${f}\``).join(", ")}`);
  if (ctx) facts.push(...contextFacts(ctx));

  if (!draft) {
    return {
      prompt: "",
      kind,
      findings: [{ level: "warn", text: "Write a few words first, then improve them." }],
      facts,
      files,
      rules,
      transcript,
    };
  }

  const data: BriefData = { ctx, files, rules, transcript, chatFiles };
  const now = input.now ?? Date.now();
  if (input.mode === "continuation") {
    // A typed follow-up only needs real warnings (a secret, a vague line);
    // "no definition of done" advice does not fit a short window message.
    return {
      prompt: continuationBrief(draft, data, input.session, now),
      kind,
      findings: findings.filter(f => f.level === "warn"),
      facts, files, rules, transcript,
    };
  }
  if (input.mode === "short") {
    return { prompt: shortBrief(draft, kind, data), kind, findings, facts, files, rules, transcript };
  }
  const hasStructure = /^#{1,3}\s/m.test(draft) || /\b(acceptance criteria|definition of done|done when)\b/i.test(draft);
  const prompt = hasStructure ? structuredDraft(draft, data) : taskBrief(draft, kind, data);
  if (hasStructure) findings.push({ level: "info", text: "Your draft already has sections. Only the project facts and the limits were added." });
  return { prompt, kind, findings, facts, files, rules, transcript };
}
