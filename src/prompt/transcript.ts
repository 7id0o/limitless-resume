/**
 * What the chat is about: the last real lines of a session log.
 *
 * The log holds Limitless notices, structured supervisor lines and the text the
 * agent printed. Only the human part is useful in a brief: the structured lines
 * have their own fields and would just be noise inside a prompt.
 *
 * Bounded on purpose: one open, one read of the last 64 KB, no shell. A missing
 * or empty log returns `read: false`, never an error.
 */
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { redactSecretShapes } from "../logging/logger.ts";
import { chatLogPath } from "../supervisor/chatTail.ts";

export interface TranscriptFacts {
  /** True when a log existed and gave at least one usable line. */
  read: boolean;
  /** Last meaningful lines, oldest first, already cleaned. */
  lines: string[];
  /** Limitless notices ("usage limit reached", "recovery failed"). */
  notices: string[];
}

export const TRANSCRIPT_LIMITS = {
  MAX_BYTES: 64_000,
  MAX_LINES: 40,
  MAX_KEPT_LINES: 6,
  MAX_NOTICES: 3,
  MAX_CHARS_PER_LINE: 180,
};

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\u0007]*\u0007|\x1b[@-Z\\-_]/g;
const SUPERVISOR_LINE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\s+(INFO|WARN|ERROR|DEBUG|TRACE)\s/;
const NODE_NOISE = /^\((node|Use|ExperimentalWarning)|^ExperimentalWarning/;
const NOTICE = /\[LIMITLESS RESUME\]/;

export const EMPTY_TRANSCRIPT: TranscriptFacts = { read: false, lines: [], notices: [] };

function readTail(logPath: string): string | undefined {
  try {
    const fd = openSync(logPath, "r");
    try {
      const size = fstatSync(fd).size;
      const length = Math.min(size, TRANSCRIPT_LIMITS.MAX_BYTES);
      if (length === 0) return "";
      const buf = Buffer.alloc(length);
      readSync(fd, buf, 0, length, size - length);
      return buf.toString("utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/** The side file with the real chat text of an interactive session, if any. */
function existingChatFile(logPath: string): string | undefined {
  const chat = chatLogPath(logPath);
  try {
    return statSync(chat).size > 0 ? chat : undefined;
  } catch {
    return undefined;
  }
}

/** Clean the log tail into the lines a person would recognise as the chat. */
export function readTranscriptFacts(logPath: string | undefined, limit = TRANSCRIPT_LIMITS.MAX_KEPT_LINES): TranscriptFacts {
  if (!logPath) return EMPTY_TRANSCRIPT;
  // The chat side file is the real conversation; the session log has the
  // supervisor's own lines and is the fallback for headless runs.
  const text = readTail(existingChatFile(logPath) ?? logPath);
  if (!text) return EMPTY_TRANSCRIPT;

  const kept: string[] = [];
  const notices: string[] = [];
  const seen = new Set<string>();
  const raw = text.split(/\r?\n/).slice(-TRANSCRIPT_LIMITS.MAX_LINES * 4);
  // A tail that starts mid-line can hold half an escape sequence: drop the
  // first line unless the read covered the whole file.
  for (const line of raw) {
    const clean = redactSecretShapes(line.replace(ANSI, "")).replace(/\s+/g, " ").trim();
    if (!clean) continue;
    if (SUPERVISOR_LINE.test(clean)) continue;
    if (NODE_NOISE.test(clean)) continue;
    const isNotice = NOTICE.test(clean);
    if (isNotice) {
      const notice = clean.replace(/^[^\w[]*/, "");
      if (!seen.has(notice) && notices.length < TRANSCRIPT_LIMITS.MAX_NOTICES) {
        notices.push(notice.length > TRANSCRIPT_LIMITS.MAX_CHARS_PER_LINE ? `${notice.slice(0, TRANSCRIPT_LIMITS.MAX_CHARS_PER_LINE)}…` : notice);
        seen.add(notice);
      }
      continue;
    }
    if (seen.has(clean)) continue;
    seen.add(clean);
    kept.push(clean.length > TRANSCRIPT_LIMITS.MAX_CHARS_PER_LINE ? `${clean.slice(0, TRANSCRIPT_LIMITS.MAX_CHARS_PER_LINE)}…` : clean);
  }

  const lines = limit > 0 ? kept.slice(-limit) : [];
  return { read: lines.length > 0 || notices.length > 0, lines, notices };
}

// Names that exist in almost every project: a bare mention proves nothing.
const GENERIC_FILE = /^(index|main|app|mod|lib|utils?|types?|config|common|styles?|package|setup)\.[a-z]+$/i;

/** Real project paths named in the transcript, in the order they appear. */
export function filesInText(text: readonly string[], files: readonly string[], limit = 6): string[] {
  if (text.length === 0 || files.length === 0) return [];
  const haystack = text.join("\n").toLowerCase().replace(/\\/g, "/");
  const found: string[] = [];
  for (const file of files) {
    const posix = file.toLowerCase().replace(/\\/g, "/");
    const base = posix.slice(posix.lastIndexOf("/") + 1);
    if (!posix.includes("/") && GENERIC_FILE.test(base)) continue; // root index.ts says nothing
    // A bare file name is a weak signal for a nested file, so only a long,
    // distinctive name may match without its folder.
    const bare = base.length >= 8 && haystack.includes(base);
    if (haystack.includes(posix) || bare) found.push(file);
    if (found.length >= limit) break;
  }
  return found;
}
