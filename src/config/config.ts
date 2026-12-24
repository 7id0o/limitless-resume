import { z } from "zod";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import os from "node:os";
import { DEFAULT_UNATTENDED_MAX_MS, DEFAULT_UNATTENDED_RECOVERY_WINDOW_MS, MAX_UNATTENDED_MS } from "../core/unattended.ts";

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

  resumeSafetyMarginMs: z.number().int().min(0).max(30 * 60_000).default(0),
  /**
   * Fixed delay AFTER the provider reset time (plus any optional safety
   * margin) before a scheduled automatic continuation may fire. The default
   * sends one minute after the reset limit hits:
   *   providerReset + resumeSafetyMarginMs + postResetExtraDelayMs
   * applied EXACTLY ONCE per interruption (never doubled by the update path).
   */
  postResetExtraDelayMs: z.number().int().min(0).max(30 * 60_000).default(60_000),
  /** Fixed post-reset grace if provider reset times look early. */
  retry: z.object({
    maxRetriesPerInterruption: z.number().int().min(1).max(50).default(3),
    maxUsageWindows: z.number().int().min(1).max(50).default(5),
    /** Used when NO reliable reset time exists (conservative policy). Tests may lower floor to accelerate. */
    noResetTimeDelayMs: z.number().int().min(1000).default(30 * 60_000),
    /** Bounded exponential backoff factor for transient/no-time retries. */
    backoffMultiplier: z.number().min(1).max(10).default(2),
    maxBackoffMs: z.number().int().default(8 * 60 * 60_000),
    /**
     * Authorized conservative recovery for a VERIFIED quota interruption whose
     * provider omitted a reset timestamp. Never invents a provider reset: the
     * next check is persisted as an ESTIMATE (`conservative-policy`) and is
     * bounded by noResetTimeDelayMs/backoff/retry limits/maxUnattendedMs.
     * Requires autoResume, an exact conversation id, and no human-action block.
     */
    autoResumeWithoutReset: z.boolean().default(true),
  }).default({ maxRetriesPerInterruption: 3, maxUsageWindows: 5, noResetTimeDelayMs: 30 * 60_000, backoffMultiplier: 2, maxBackoffMs: 8 * 60 * 60_000, autoResumeWithoutReset: true }),

  /**
   * Standard hard cap on unattended operation per session, anchored at the
   * first quota wait. The default covers common multi-day provider windows;
   * the cap is still bounded and is never extended implicitly.
   */
  maxUnattendedMs: z.number().int().min(0).max(MAX_UNATTENDED_MS).default(DEFAULT_UNATTENDED_MAX_MS),
  /**
   * Explicit opt-in for longer-running supervision. Zero disables the
   * extended policy. A positive value raises the effective cap (never beyond
   * MAX_UNATTENDED_MS); setting it is a deliberate configuration action.
   */
  unattendedExtendedMaxMs: z.number().int().min(0).max(MAX_UNATTENDED_MS).default(0),
  /**
   * Extra local supervision time beyond the provider-safe wake, so one
   * governed continuation and its bounded retries have room to complete.
   * This is NOT a provider quota deadline and is never added to the reset time.
   */
  unattendedRecoveryWindowMs: z.number().int().min(0).max(24 * 60 * 60_000).default(DEFAULT_UNATTENDED_RECOVERY_WINDOW_MS),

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
    /**
     * Text typed into an open agent window after a quota reset (or passed to
     * any continuation). Empty keeps the built-in behavior: "Continue" for an
     * open TUI, the provider's full continuation prompt otherwise.
     */
    continuationMessage: z.string().trim().max(2000).default(""),
    /** Send continuation prompts even when quota may not have returned (never default). */
    requireVerifiedAvailability: z.boolean().default(true),
    /**
     * Re-open the provider's interactive TUI (same exact conversation) when an
     * automatic resume fires, instead of continuing headlessly. Opt-in: only
     * meaningful for an interactive `limitless <provider>` invocation whose
     * terminal is still attached.
     */
    reopenTui: z.boolean().default(false),
    /**
     * Explicit opt-in safe handoff for an already-open, quota-blocked TUI:
     * after a verified quota event and an idle window, terminate that one
     * process tree (verified dead) and reopen the SAME exact conversation.
     * Never used while the agent is producing output or awaiting approval.
     */
    handoffOpenTui: z.boolean().default(false),
    /** Minimum quiet period after the quota notice before a handoff can act. */
    handoffIdleMs: z.number().int().min(5_000).default(60_000),
  }).default({ allowPtyInjection: false, continuationMessage: "", requireVerifiedAvailability: true, reopenTui: false, handoffOpenTui: false, handoffIdleMs: 60_000 }),

  /**
   * Desktop launcher defaults. The terminal remains the primary interface;
   * these values only prefill the New Session screen and never launch work by
   * themselves.
   */
  defaults: z.object({
    provider: z.enum(["codex", "claude", "gemini", "opencode", "cursor", "copilot"]).default("codex"),
    workspace: z.string().default(""),
    mode: z.enum(["native", "unattended"]).default("native"),
  }).default({ provider: "codex", workspace: "", mode: "native" }),

  /**
   * Desktop UI companion (Phase 5/6):
   * the EXISTING daemon/CLI supervisor stays the one authoritative process;
   * the UI is a viewer over its loopback control interface.
   */
  ui: z.object({
    /** Loopback HTTP control plane hosted by the daemon process. */
    controlPlane: z.object({
      /** When false, `limitless ui` reports the limitation instead of failing silently. */
      enabled: z.boolean().default(true),
      /** 0 = pick a free port dynamically; files under logDir record the actual values. */
      port: z.number().int().min(0).max(65535).default(0),
      /** Open a plain browser as the UI fallback when the desktop shell is absent. */
      webFallback: z.boolean().default(true),
    }).default({ enabled: true, port: 0, webFallback: true }),
    theme: z.enum(["dark", "light"]).default("dark"),
  }).default({ controlPlane: { enabled: true, port: 0, webFallback: true }, theme: "dark" }),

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
