import { createInterface, type Interface } from "node:readline";

/**
 * Interactive CLI prompts must never outlive stdin.
 *
 * Node's `readline.question()` callback is not invoked when the input stream
 * closes first. A top-level `await` on that promise then produces the opaque
 * "Detected unsettled top-level await" warning and exits without reporting the
 * action's outcome. That is especially dangerous for authorization prompts:
 * the user cannot tell whether the command was declined or crashed.
 *
 * This helper represents EOF explicitly so callers can say "nothing changed"
 * and use the non-interactive flag (for example, `--yes`) when appropriate.
 */
export type PromptAnswer = { text: string; eof: boolean };

export interface Prompter {
  ask(question: string): Promise<PromptAnswer>;
  close(): void;
}

export interface PromptStreams {
  /** Defaults to process.stdin. Injected by tests. */
  input?: NodeJS.ReadableStream;
  /** Defaults to process.stdout. Injected by tests. */
  output?: NodeJS.WritableStream;
}

export function createPrompter(streams: PromptStreams = {}): Prompter {
  const input = streams.input ?? process.stdin;
  const output = streams.output ?? process.stdout;
  let rl: Interface | undefined;
  let closed = false;
  let pending: ((answer: PromptAnswer) => void) | undefined;

  const settle = (answer: PromptAnswer): void => {
    const resolve = pending;
    pending = undefined;
    resolve?.(answer);
  };

  try {
    rl = createInterface({ input, output });
  } catch {
    closed = true;
  }

  if (rl) {
    rl.once("close", () => {
      closed = true;
      settle({ text: "", eof: true });
    });
    rl.once("error", () => {
      closed = true;
      settle({ text: "", eof: true });
    });
  }

  return {
    ask(question: string): Promise<PromptAnswer> {
      if (closed || !rl) return Promise.resolve({ text: "", eof: true });
      return new Promise<PromptAnswer>(resolve => {
        let settled = false;
        const finish = (answer: PromptAnswer): void => {
          if (settled) return;
          settled = true;
          pending = undefined;
          resolve(answer);
        };
        pending = finish;
        try {
          rl!.question(question, answer => finish({ text: answer.trim(), eof: false }));
        } catch {
          closed = true;
          finish({ text: "", eof: true });
        }
      });
    },
    close(): void {
      closed = true;
      try { rl?.close(); } catch { /* already closed */ }
    },
  };
}

export type Confirmation = "yes" | "no" | "eof";

export async function confirmWithEof(prompter: Prompter, question: string): Promise<Confirmation> {
  const answer = await prompter.ask(question);
  if (answer.eof) return "eof";
  return /^y(es)?$/i.test(answer.text) ? "yes" : "no";
}

export async function confirmYesNo(question: string, streams: PromptStreams = {}): Promise<Confirmation> {
  const prompter = createPrompter(streams);
  try {
    return await confirmWithEof(prompter, question);
  } finally {
    prompter.close();
  }
}
