/**
 * Bounded chat tail of an interactive session.
 *
 * An interactive run paints the agent TUI on the user's terminal and keeps no
 * copy of it, so the session log holds supervisor lines only. This class keeps
 * the last screenful of text in a small side file (`<log>.chat`) so the prompt
 * enhancer can say what the chat is about.
 *
 * Rules: never blocks the terminal, never grows without a limit, never throws.
 * The text is the agent's own output, so it is written as it arrived.
 */
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const CHAT_TAIL_LIMITS = {
  /** Keep the file readable in a brief: 64 KB is plenty of chat. */
  MAX_FILE_BYTES: 64_000,
  /** Write at most once a second: a busy TUI must not hammer the disk. */
  FLUSH_MS: 1_000,
};

/** Side file that holds the chat text of one session log. */
export function chatLogPath(logPath: string): string {
  return `${logPath}.chat`;
}

export class ChatTail {
  private pending = "";
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private readonly file: string;

  /** `logPath` is the session log: the tail writes next to it. */
  constructor(logPath: string, private readonly flushMs = CHAT_TAIL_LIMITS.FLUSH_MS) {
    this.file = chatLogPath(logPath);
  }

  push(chunk: string): void {
    if (this.closed || !chunk) return;
    this.pending += chunk;
    if (this.pending.length > CHAT_TAIL_LIMITS.MAX_FILE_BYTES) {
      this.pending = this.pending.slice(-CHAT_TAIL_LIMITS.MAX_FILE_BYTES);
    }
    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), this.flushMs);
      // The tail must never keep the process alive on its own.
      this.timer.unref?.();
    }
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!this.pending) return;
    const text = this.pending;
    this.pending = "";
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      appendFileSync(this.file, text, "utf8");
      if (statSync(this.file).size > CHAT_TAIL_LIMITS.MAX_FILE_BYTES * 2) this.trim();
    } catch {
      /* a chat tail is best effort: never break the agent over it */
    }
  }

  close(): void {
    this.flush();
    this.closed = true;
  }

  private trim(): void {
    try {
      writeFileSync(this.file, readFileSync(this.file, "utf8").slice(-CHAT_TAIL_LIMITS.MAX_FILE_BYTES), "utf8");
    } catch {
      /* keep the untrimmed file rather than lose the chat */
    }
  }
}
