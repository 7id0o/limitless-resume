import { createWriteStream, existsSync, mkdirSync, renameSync, statSync, chmodSync } from "node:fs";
import { resolve as rresolve } from "node:path";
import type { Logger } from "../core/types.ts";

type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const ROTATE_BYTES = 5 * 1024 * 1024;   // 5 MB per file (spec Phase 8)
const MAX_BACKUPS = 2;                   // file, .1, .2 then overwrite oldest

export interface LoggerOptions {
  level: Level;
  file?: string;
  quiet?: boolean;
  timestamps?: boolean;
}

/** Secret-shaped values, redacted wherever they appear (spec Phase 8). */
const SECRET_VALUE_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{12,}\b/g,
  /\bAIza[A-Za-z0-9_-]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /Bearer\s+[A-Za-z0-9._-]{16,}/gi,
  /\b(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|client[_-]?secret|password|passwd|authorization)\b\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi,
];

/**
 * Provider CLIs accept secrets as `--token VALUE` / `--api-key=VALUE`, which
 * the `key: value` pattern above does not cover. Keep the flag so the command
 * remains diagnosable, but never emit the following argv entry.
 */
const CLI_SECRET_FLAG = /(^|[\s"'=])(--?[A-Za-z0-9_-]*(?:api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|passwd|auth|authorization)(?![A-Za-z0-9]))(\s+|=)(?:"[^"]*"|'[^']*'|[^\s,}]+)/gi;
const SECRET_FLAG_NAME = /(?:api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|passwd|auth|authorization)$/i;

function redactSecrets(s: string): string {
  let out = s.replace(CLI_SECRET_FLAG, (_m, lead: string, flag: string, sep: string) => `${lead}${flag}${sep}***redacted***`);
  // Never retain a prefix of a secret: even a few characters can identify a
  // live credential in a support bundle or log excerpt.
  for (const re of SECRET_VALUE_PATTERNS) out = out.replace(re, "***redacted***");
  return out;
}

/**
 * Exported for consumers that must display/redistribute provider-derived text
 * WITHOUT leaking secret-shaped values (control-plane log export, diagnostics).
 */
export function redactSecretShapes(s: string): string {
  return redactSecrets(s);
}

/**
 * Array-form counterpart for stored provider args. The value may be a separate
 * argv entry (`["--token", "…"]`), so redacting each string independently is
 * not sufficient.
 */
export function redactArgvSecrets(args: readonly string[]): string[] {
  const out: string[] = [];
  let redactNext = false;
  for (const arg of args) {
    if (redactNext) {
      out.push("***redacted***");
      redactNext = false;
      continue;
    }
    const eq = arg.indexOf("=");
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    if (/^--?/.test(flag) && SECRET_FLAG_NAME.test(flag.replace(/^--?/, ""))) {
      if (eq >= 0) out.push(`${arg.slice(0, eq + 1)}***redacted***`);
      else { out.push(arg); redactNext = true; }
      continue;
    }
    out.push(redactSecretShapes(arg));
  }
  return out;
}

export class StructuredLogger implements Logger {
  private min: number;
  private fileStream?: ReturnType<typeof createWriteStream>;
  private filePath?: string;
  private scope: string;

  constructor(private opts: LoggerOptions, scope = "limitless") {
    this.min = ORDER[opts.level];
    this.scope = scope;
    if (opts.file) {
      this.filePath = rresolve(opts.file);
      mkdirSync(rresolve(this.filePath, ".."), { recursive: true });
      this.rotateIfNeeded();
      this.fileStream = createWriteStream(this.filePath, { flags: "a" });
      this.fileStream.on("error", () => { /* logging must never crash the app */ });
      restrictFileMode(this.filePath);
    }
  }

  child(scope: string): Logger {
    return new StructuredLogger(this.opts, `${this.scope}/${scope}`);
  }

  private rotateIfNeeded(): void {
    const f = this.filePath!;
    try {
      if (!existsSync(f)) return;
      if (statSync(f).size < ROTATE_BYTES) return;
      try { this.fileStream?.close(); } catch { /* not open */ }
      this.fileStream = undefined;
      // Shift .N-1 → .N; the oldest backup is overwritten.
      for (let i = MAX_BACKUPS - 1; i >= 1; i--) {
        const from = `${f}.${i}`, to = `${f}.${i + 1}`;
        if (existsSync(from)) { try { renameSync(from, to); } catch { /* ignore */ } }
      }
      try { renameSync(f, `${f}.1`); } catch { /* ignore */ }
    } catch { /* rotation is best-effort; never block logging */ }
  }

  private write(ln: Level, message: string, meta?: Record<string, unknown>): void {
    if (ORDER[ln] < this.min) return;
    const ts = this.opts.timestamps === false ? "" : `${new Date().toISOString()} `;
    const scopeTag = this.scope === "limitless" ? "" : ` [${this.scope}]`;
    const metaStr = meta && Object.keys(meta).length ? ` ${safeJson(meta)}` : "";
    const line = `${ts}${ln.toUpperCase()}${scopeTag} ${redactSecrets(message)}${metaStr}\n`;
    if (!this.opts.quiet) process.stderr.write(line);
    if (this.filePath && !this.fileStream) this.rotateIfNeeded(); // stream was rotated closed
    this.fileStream?.write(line);
  }

  debug(m: string, meta?: Record<string, unknown>) { this.write("debug", m, meta); }
  info(m: string, meta?: Record<string, unknown>) { this.write("info", m, meta); }
  warn(m: string, meta?: Record<string, unknown>) { this.write("warn", m, meta); }
  error(m: string, meta?: Record<string, unknown>) { this.write("error", m, meta); }
}

/** Best-effort restrictive permission on user-level log files. */
function restrictFileMode(f: string): void {
  try {
    if (process.platform !== "win32") chmodSync(f, 0o600);
  } catch { /* windows ACLs via chmod are unreliable; skip silently */ }
}

/** Serializing helper kept for tests. */
function safeJson(meta: Record<string, unknown>): string {
  try {
    return redactSecrets(JSON.stringify(meta, (k, v) => {
      if (typeof v === "string" && /token|key|secret|password|authorization|cookie/i.test(k) && v.length > 8) return "***redacted***";
      return v;
    })).slice(0, 2000);
  } catch {
    return "[unserializable]";
  }
}
