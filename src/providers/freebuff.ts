import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { ProviderCapabilities, ProviderAdapter, LaunchSpec, LaunchOptions, ResumeOptions, ProviderProbe } from "./types.ts";
import { mergeAdapterArgs } from "./argv.ts";
import type { StructuredExtraction } from "./structured.ts";

/**
 * Freebuff CLI adapter (freebuff.com).
 *
 * Verified against the installed freebuff 0.2.39 help (2026-12-25):
 *   freebuff                              — interactive TUI
 *   freebuff --continue [conversation-id] — reopen a saved chat (TUI only)
 *   freebuff --cwd <dir>                  — working directory
 *   freebuff --trust-agents               — load .agents/mcp.json without asking
 *   freebuff login|doctor|/import         — management commands
 *
 * There is NO headless mode and NO launch-prompt argument, so this adapter
 * never claims a non-interactive continuation. Its automatic recovery path is
 * the open TUI: when the free hourly session ends, Freebuff itself says "send a
 * message to start a new session and continue", and the supervisor types the
 * continuation into that same window (explicit `resume.allowPtyInjection`
 * opt-in). A closed Freebuff window is parked for a manual reopen; nothing is
 * invented.
 *
 * Identity: a Freebuff chat id is the directory name Freebuff creates under
 *   ~/.config/manicode/projects/<workspace basename>/chats/<chat id>/
 * The adapter reads that directory list (read-only) and binds a fresh launch to
 * the ONE new chat directory. If zero or several new directories appear, the id
 * stays unknown instead of guessing. `--continue <unknown id>` silently falls
 * back to the MOST RECENT chat upstream, so `launch` refuses an id whose
 * directory does not exist.
 */

const DEFAULT_CONTINUATION = "Continue the original unfinished task using the existing conversation and current project state. Preserve all previous requirements and decisions. Check what has already been completed before making changes. Do not redo finished work or repeat potentially destructive operations. Continue from the last verified point. Stop if explicit user authorization is required.";

function bin(over?: string): string { return over ?? "freebuff"; }

export interface FreebuffChat {
  id: string;
  updatedAtMs: number;
}

/**
 * Split a user-supplied `--continue [id]` out of the forwarded argv so the
 * supervisor can persist the EXACT chat id. A bare picker (`--continue` with no
 * id) cannot be supervised and is reported instead of guessed.
 */
export function splitExplicitFreebuffContinue(args: string[]): {
  adapterArgs: string[];
  sessionRef?: string;
  receivedContinue: boolean;
} {
  const out: string[] = [];
  let sessionRef: string | undefined;
  let receivedContinue = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--continue") {
      receivedContinue = true;
      const next = args[i + 1];
      if (next && !next.startsWith("-")) {
        sessionRef = next;
        i++;
      }
      continue;
    }
    if (a.startsWith("--continue=")) {
      receivedContinue = true;
      const value = a.slice("--continue=".length).trim();
      if (value) sessionRef = value;
      continue;
    }
    out.push(a);
  }
  return { adapterArgs: out, sessionRef, receivedContinue };
}

export class FreebuffAdapter implements ProviderAdapter {
  id = "freebuff" as const;
  displayName = "Freebuff";
  verifiedAgainstVersion = "0.2.39";
  capabilities: ProviderCapabilities = {
    nonInteractive: false,
    interactivePty: true,
    structuredEvents: false,
    resumeById: "interactive",
    resumeByLatest: true,
    queueSync: false,
    ptyInjection: true,
    sessionAccessibilityProbe: "native-list",
    // `--continue <id>` reopens the chat, but it accepts no prompt argument, so
    // a reattached TUI cannot carry the continuation by argv.
    interactiveResumePrompt: false,
    // The provider starts a new hourly session on the next message; the
    // continuation can be typed into the open window without waiting for a
    // quota reset.
    continuesOnNextMessage: true,
  };

  /** Optional config root override (tests); defaults to Freebuff's own folder. */
  private readonly configRoot: string;

  /** Launch-time chat snapshots, keyed by workspace, for exact-id discovery. */
  private readonly launches = new Map<string, { ids: Set<string>; atMs: number }>();

  constructor(opts: { configRoot?: string } = {}) {
    this.configRoot = opts.configRoot ?? join(homedir(), ".config", "manicode");
  }

  async probe(binOverride?: string): Promise<ProviderProbe> {
    try {
      const r = spawnSync(bin(binOverride), ["--version"], { encoding: "utf8", timeout: 20000, shell: process.platform === "win32" });
      const v = (r.stdout ?? "").trim();
      if (r.status === 0 && v) return { available: true, version: v, binPath: bin(binOverride) };
      return { available: false, detail: r.stderr?.trim() || `exit ${r.status}` };
    } catch (e) {
      return { available: false, detail: `not found: ${String(e)}` };
    }
  }

  launch(opts: LaunchOptions): LaunchSpec {
    if (opts.mode === "non-interactive") {
      throw new Error("Freebuff has no headless mode. Supervise its terminal with `limitless freebuff`; automatic continuation happens in that open window.");
    }
    if (opts.sessionRef && !this.hasChat(opts.workspace, opts.sessionRef)) {
      throw new Error(`Freebuff chat ${opts.sessionRef} was not found for this workspace. \`--continue\` would silently reopen the most recent chat instead, so it was refused. Reopen it from \`freebuff --continue\` and pick the exact chat.`);
    }
    // A launch without an explicit id may create a NEW chat; remember which
    // chats already existed so exactly one new directory can be identified.
    if (!opts.sessionRef) this.snapshotChats(opts.workspace);
    const argv: string[] = [bin(opts.binOverride), ...mergeAdapterArgs(undefined, opts.adapterArgs)];
    if (opts.sessionRef) argv.push("--continue", opts.sessionRef);
    return { argv, cwd: opts.workspace, usePty: true, streamFormat: "text" };
  }

  resumeExec(opts: ResumeOptions): LaunchSpec {
    void opts;
    throw new Error("Freebuff has no non-interactive resume. Keep its window open for an automatic continuation, or reopen the exact chat manually with: freebuff --continue <chat-id>");
  }

  parseStreamLine(_line: string): StructuredExtraction {
    return { candidates: [], sessionRefs: [] };
  }

  readyMarkers(): RegExp[] { return [/^\s*[>❯]\s*/m, /freebuff/i]; }

  continuationPrompt(): string { return DEFAULT_CONTINUATION; }

  /* ---------- Freebuff's own chat store (read-only) ---------- */

  /** Directory Freebuff uses for one workspace's chats. */
  private projectChats(workspace: string): string {
    return join(this.configRoot, "projects", basename(resolve(workspace)), "chats");
  }

  /** Saved chats for a workspace, newest first. Never writes. */
  listChats(workspace: string): FreebuffChat[] {
    const root = this.projectChats(workspace);
    if (!existsSync(root)) return [];
    try {
      const out: FreebuffChat[] = [];
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const p = join(root, entry.name);
        try {
          out.push({ id: entry.name, updatedAtMs: statSync(p).mtimeMs });
        } catch { /* deleted while listing */ }
      }
      return out.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    } catch {
      return [];
    }
  }

  /** True when the id is a real saved chat directory (guards --continue's fallback). */
  hasChat(workspace: string, id: string): boolean {
    if (!id || /[\\/]/.test(id)) return false;
    try {
      return statSync(join(this.projectChats(workspace), id)).isDirectory();
    } catch {
      return false;
    }
  }

  /** Remember the chats that existed before this launch. */
  snapshotChats(workspace: string): void {
    this.launches.set(resolve(workspace), {
      ids: new Set(this.listChats(workspace).map(c => c.id)),
      atMs: Date.now() - 5_000,
    });
  }

  /**
   * The ONE chat directory created by this supervised launch, if provable.
   * Zero or several new directories means "unknown": never pick "latest".
   */
  discoverSessionRef(workspace: string): string | undefined {
    const key = resolve(workspace);
    const snap = this.launches.get(key);
    if (!snap) return undefined;
    const fresh = this.listChats(workspace).filter(c => !snap.ids.has(c.id) && c.updatedAtMs >= snap.atMs);
    return fresh.length === 1 ? fresh[0]!.id : undefined;
  }
}
