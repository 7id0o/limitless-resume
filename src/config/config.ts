import { z } from "zod";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import os from "node:os";

/**
 * Configuration (spec §13). Defaults are conservative:
 *  - automatic resumption requires explicit opt-in (`autoResume: true` or `--auto-resume`)
 *  - a manual-only mode and a dry-run mode are always available
 *  - PTY input injection is disabled by default everywhere
 */

export const ProviderConfigSchema = z.object({
  enabled: z.boolean().default(true),
  /** Override path of the provider CLI binary. */
  bin: z.string().optional(),
  /** Extra argv forwarded to every launch of this provider. */
  adapterArgs: z.array(z.string()).default([]),
}).default({ enabled: true, adapterArgs: [] });

export const ConfigSchema = z.object({
  schema: z.literal(1).default(1),
  autoResume: z.boolean().default(false),
  manualOnly: z.boolean().default(false),
  dryRun: z.boolean().default(false),

  resumeSafetyMarginMs: z.number().int().min(0).max(30 * 60_000).default(120_000),
  /** Fixed post-reset grace if provider reset times look early. */
  retry: z.object({
    maxRetriesPerInterruption: z.number().int().min(1).max(50).default(3),
    maxUsageWindows: z.number().int().min(1).max(50).default(5),
    /** Used when NO reliable reset time exists (conservative policy). Tests may lower floor to accelerate. */
    noResetTimeDelayMs: z.number().int().min(1000).default(30 * 60_000),
    /** Bounded exponential backoff factor for transient/no-time retries. */
    backoffMultiplier: z.number().min(1).max(10).default(2),
    maxBackoffMs: z.number().int().default(8 * 60 * 60_000),
  }).default({ maxRetriesPerInterruption: 3, maxUsageWindows: 5, noResetTimeDelayMs: 30 * 60_000, backoffMultiplier: 2, maxBackoffMs: 8 * 60 * 60_000 }),

  /** Hard cap on unattended operation per session. */
  maxUnattendedMs: z.number().int().min(0).default(24 * 60 * 60_000),

  background: z.object({
    enabled: z.boolean().default(false),
    logDir: z.string().default("~/.limitless-resume/logs"),
    loginAutostart: z.boolean().default(false),
  }).default({ enabled: false, logDir: "~/.limitless-resume/logs", loginAutostart: false }),

  notifications: z.object({
    terminal: z.boolean().default(true),
    native: z.boolean().default(false),
  }).default({ terminal: true, native: false }),

  logging: z.object({
    level: z.enum(["debug", "info", "warn", "error"]).default("info"),
    fileDir: z.string().default("~/.limitless-resume/logs"),
  }).default({ level: "info", fileDir: "~/.limitless-resume/logs" }),

  concurrency: z.object({
    maxActiveSessions: z.number().int().min(1).max(50).default(5),
  }).default({ maxActiveSessions: 5 }),

  resume: z.object({
    /** PTY injection is a last resort and requires explicit opt-in. */
    allowPtyInjection: z.boolean().default(false),
    /** Send continuation prompts even when quota may not have returned (never default). */
    requireVerifiedAvailability: z.boolean().default(true),
  }).default({ allowPtyInjection: false, requireVerifiedAvailability: true }),

  providers: z.record(z.string(), ProviderConfigSchema).default({}),

  /** SQLite state file. */
  stateFile: z.string().default("~/.limitless-resume/state.db"),
});

export type AppConfig = z.infer<typeof ConfigSchema>;
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

export const DEFAULT_CONFIG_PATH = "~/.limitless-resume/config.json";

/**
 * Expand "~/" or "~\\" prefixes against the OS home directory.
 * IMPORTANT: slice off the whole "~/" token — a bare leading "/" is a
 * *rooted* path on Windows and would resolve to the drive root (C:\...),
 * silently relocating state outside the user's home directory.
 */
export function resolveHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return resolve(os.homedir(), p.slice(2));
  }
  return resolve(p);
}

/**
 * Effective auto-resume preference (release-blocker: detached re-exec must not
 * change permission).
 *   - The user's SAVED setting is the baseline.
 *   - An explicit `--auto-resume` CLI override is honored (true wins).
 *   - The internal detached-launch re-execution flag (--detached-internal)
 *     NEVER grants permission; only user memory (config file) or the explicit
 *     override does — and those survive the re-exec verbatim.
 */
export function effectiveAutoResume(configured: boolean, flagOverride: boolean | undefined, detachedInternal?: boolean): boolean {
  void detachedInternal; // deliberately ignored: internal flags have no authority
  return flagOverride === true ? true : configured;
}

export function loadConfig(path?: string): { config: AppConfig; path: string } {
  const p = resolve(path ?? resolveHome(DEFAULT_CONFIG_PATH));
  if (!existsSync(p)) {
    return { config: ConfigSchema.parse({}), path: p };
  }
  const raw = JSON.parse(readFileSync(p, "utf8")) as unknown;
  return { config: ConfigSchema.parse(raw), path: p };
}

export function saveConfig(config: AppConfig, path?: string): string {
  const p = resolve(path ?? resolveHome(DEFAULT_CONFIG_PATH));
  mkdirSync(resolve(p, ".."), { recursive: true });
  writeFileSync(p, JSON.stringify(config, null, 2) + "\n");
  return p;
}

export function configTemplate(): string {
  return JSON.stringify(ConfigSchema.parse({}), null, 2) + "\n";
}
