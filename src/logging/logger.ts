import { createWriteStream, mkdirSync } from "node:fs";
import { resolve as rresolve } from "node:path";
import os from "node:os";
import type { Logger } from "../core/types.ts";

type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LoggerOptions {
  level: Level;
  file?: string;
  quiet?: boolean;
  timestamps?: boolean;
}

export class StructuredLogger implements Logger {
  private min: number;
  private fileStream?: ReturnType<typeof createWriteStream>;
  private scope: string;

  constructor(private opts: LoggerOptions, scope = "limitless") {
    this.min = ORDER[opts.level];
    this.scope = scope;
    if (opts.file) {
      mkdirSync(rresolve(opts.file, ".."), { recursive: true });
      this.fileStream = createWriteStream(opts.file, { flags: "a" });
    }
  }

  child(scope: string): Logger {
    return new StructuredLogger(this.opts, `${this.scope}/${scope}`);
  }

  private write(ln: Level, message: string, meta?: Record<string, unknown>): void {
    if (ORDER[ln] < this.min) return;
    const ts = this.opts.timestamps === false ? "" : `${new Date().toISOString()} `;
    const scopeTag = this.scope === "limitless" ? "" : ` [${this.scope}]`;
    const metaStr = meta && Object.keys(meta).length ? ` ${safeJson(meta)}` : "";
    const line = `${ts}${ln.toUpperCase()}${scopeTag} ${message}${metaStr}\n`;
    if (!this.opts.quiet) process.stderr.write(line);
    this.fileStream?.write(line);
  }

  debug(m: string, meta?: Record<string, unknown>) { this.write("debug", m, meta); }
  info(m: string, meta?: Record<string, unknown>) { this.write("info", m, meta); }
  warn(m: string, meta?: Record<string, unknown>) { this.write("warn", m, meta); }
  error(m: string, meta?: Record<string, unknown>) { this.write("error", m, meta); }
}

/** Redacts anything that looks secret before logging. */
function safeJson(meta: Record<string, unknown>): string {
  try {
    return JSON.stringify(meta, (k, v) => {
      if (typeof v === "string" && /token|key|secret|password|authorization|cookie/i.test(k)) return "***redacted***";
      return v;
    }).slice(0, 2000);
  } catch {
    return "[unserializable]";
  }
}
