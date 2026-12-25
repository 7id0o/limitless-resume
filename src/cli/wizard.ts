import { createInterface } from "node:readline";
import { existsSync, statSync } from "node:fs";
import type { ProviderId } from "../detect/rules.ts";

/** Provider snapshot shown by the guided launcher. */
export interface WizardProvider {
  id: ProviderId;
  displayName: string;
  available: boolean;
  version?: string;
}

export interface LaunchAnswers {
  provider: ProviderId;
  workspace: string;
  prompt?: string;
  autoResume: boolean;
  reopenTui: boolean;
  agentArgs: string[];
}

export interface WizardDefaults {
  provider: ProviderId;
  workspace: string;
  autoResume?: boolean;
  reopenTui?: boolean;
}

const YES = /^(y|yes)$/i;
const NO = /^(n|no)$/i;

/** Accepts an empty answer (→ fallback), a 1-based list number, an id or a display name. */
export function parseProviderChoice(input: string, providers: WizardProvider[], fallback: ProviderId): ProviderId {
  const raw = input.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 1 && n <= providers.length) return providers[n - 1]!.id;
  const lower = raw.toLowerCase();
  const byId = providers.find(p => p.id === lower);
  if (byId) return byId.id;
  const byName = providers.find(p => p.displayName.toLowerCase() === lower);
  return byName?.id ?? fallback;
}

/** Empty answer keeps the shown default; anything unrecognised also keeps it. */
export function parseYesNo(input: string, fallback: boolean): boolean {
  const raw = input.trim();
  if (!raw) return fallback;
  if (YES.test(raw)) return true;
  if (NO.test(raw)) return false;
  return fallback;
}

/** The provider flag that bypasses approvals/sandboxing, if that provider has one. */
export function providerBypassFlag(id: ProviderId): string | undefined {
  if (id === "claude") return "--dangerously-skip-permissions";
  if (id === "opencode") return "--auto";          // auto-approve tools not explicitly denied
  if (id === "cursor") return "--force";           // force allow commands unless denied
  if (id === "copilot") return "--allow-all";      // all tools/paths/urls
  if (id === "freebuff") return undefined;          // no approvals/sandbox flag
  return "--yolo";
}

export function isUsableWorkspace(dir: string): boolean {
  try {
    return existsSync(dir) && statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Guided launch (`limitless` with no arguments / `limitless start`): pick a
 * provider and workspace, optionally a task, and choose whether a reset should
 * resume automatically. Returns undefined when the user cancels (Ctrl+C, EOF).
 */
export async function runLaunchWizard(
  providers: WizardProvider[],
  defaults: WizardDefaults,
): Promise<LaunchAnswers | undefined> {
  const preferred =
    providers.find(p => p.id === defaults.provider && p.available) ??
    providers.find(p => p.available) ??
    providers[0];
  if (!preferred) throw new Error("no providers are configured");

  console.log("");
  console.log("Provider:");
  providers.forEach((p, i) => {
    const status = p.available ? (p.version ? `installed (${p.version})` : "installed") : "not found";
    const mark = p.id === preferred.id ? "*" : " ";
    console.log(`  ${mark} [${i + 1}] ${p.displayName.padEnd(16)} ${status}`);
  });

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let closed = false;
  let pending: ((answer: string | null) => void) | undefined;
  rl.on("close", () => {
    closed = true;
    pending?.(null);
    pending = undefined;
  });
  rl.on("SIGINT", () => rl.close());
  const ask = (query: string): Promise<string | null> => {
    if (closed) return Promise.resolve(null);
    return new Promise(resolve => {
      pending = resolve;
      rl.question(query, answer => {
        pending = undefined;
        resolve(answer);
      });
    });
  };

  try {
    const providerAnswer = await ask(`Choose provider [${providers.indexOf(preferred) + 1}]: `);
    if (providerAnswer === null) return undefined;
    const provider = parseProviderChoice(providerAnswer, providers, preferred.id);
    const chosen = providers.find(p => p.id === provider)!;

    let workspace = "";
    while (!workspace) {
      const answer = await ask(`Workspace [${defaults.workspace}]: `);
      if (answer === null) return undefined;
      const candidate = answer.trim() || defaults.workspace;
      if (isUsableWorkspace(candidate)) workspace = candidate;
      else console.log(`  not a directory: ${candidate}`);
    }

    const taskAnswer = await ask("Task (blank = open the TUI and type it there): ");
    if (taskAnswer === null) return undefined;
    const prompt = taskAnswer.trim() || undefined;

    const autoDefault = defaults.autoResume ?? true;
    const autoAnswer = await ask(
      `Automatically resume when the ${chosen.displayName} limit resets? [${autoDefault ? "Y/n" : "y/N"}] `,
    );
    if (autoAnswer === null) return undefined;
    const autoResume = parseYesNo(autoAnswer, autoDefault);

    let reopenTui = false;
    if (autoResume) {
      const reopenDefault = defaults.reopenTui ?? true;
      const reopenAnswer = await ask(
        `Re-open the ${chosen.displayName} TUI automatically at the reset? [${reopenDefault ? "Y/n" : "y/N"}] `,
      );
      if (reopenAnswer === null) return undefined;
      reopenTui = parseYesNo(reopenAnswer, reopenDefault);
    }

    const flag = providerBypassFlag(provider);
    let agentArgs: string[] = [];
    if (flag) {
      const bypassAnswer = await ask(`Bypass approvals/sandbox (${flag})? [y/N] `);
      if (bypassAnswer === null) return undefined;
      agentArgs = parseYesNo(bypassAnswer, false) ? [flag] : [];
    }

    console.log("");
    console.log(`  provider:    ${chosen.displayName}${chosen.available ? "" : " (NOT INSTALLED)"}`);
    console.log(`  workspace:   ${workspace}`);
    console.log(`  task:        ${prompt ?? "(type it in the TUI)"}`);
    console.log(`  auto-resume: ${autoResume ? "on" : "off"}`);
    if (autoResume) console.log(`  reopen TUI:  ${reopenTui ? "on" : "off"}`);
    console.log(`  agent args:  ${agentArgs.length > 0 ? agentArgs.join(" ") : "(none)"}`);
    console.log("");
    return { provider, workspace, prompt, autoResume, reopenTui, agentArgs };
  } finally {
    rl.close();
  }
}
