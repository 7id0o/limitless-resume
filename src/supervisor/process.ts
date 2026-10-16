import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import type { LaunchSpec } from "../providers/types.ts";
import type { Logger } from "../core/types.ts";

export type ExitInfo = { code: number | null; signal: string | null; ptError?: Error };

const require_ = createRequire(import.meta.url);

export function isPtyAvailable(): boolean {
  try { require_.resolve("node-pty"); return true; } catch { return false; }
}

/**
 * Resolve a bare command name ("codex", "claude") to an absolute executable.
 * Handles the Windows reality that npm CLIs are `.cmd` shims or `.exe`
 * binaries, and PATH lookup differs between spawn and ConPTY.
 */
export function resolveExecutable(name: string): string {
  // Already pathy — trust the caller.
  if (/[\\/]/.test(name) || name.endsWith(".exe") || name.endsWith(".cmd") || name.endsWith(".bat")) {
    return name;
  }
  const pathDirs = (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":");
  const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";") : [""];
  for (const dir of pathDirs) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = resolvePath(dir, name + ext.toLowerCase());
      if (existsSync(candidate)) return candidate;
    }
  }
  // Last resort: `where` / `which`.
  try {
    if (process.platform === "win32") {
      const r = spawnSync("where.exe", [name], { encoding: "utf8", timeout: 5000 });
      const first = (r.stdout ?? "").split(/\r?\n/)[0]?.trim();
      if (first) return first;
    } else {
      const r = spawnSync("which", [name], { encoding: "utf8", timeout: 5000 });
      const first = (r.stdout ?? "").split(/\r?\n/)[0]?.trim();
      if (first) return first;
    }
  } catch { /* fall through */ }
  return name; // let the OS report the failure clearly
}

/**
 * Child process handle. Uses node-pty (ConPTY on Windows) when available and
 * requested; graceful pipe fallback wherever ConPTY is unavailable.
 */
export interface AgentProcess {
  pid?: number;
  exited: Promise<ExitInfo>;
  kill(signal?: "SIGTERM" | "SIGKILL"): void;
}

export class AgentProcessFactory {
  constructor(private log: Logger) {}

  async spawn(spec: LaunchSpec): Promise<{ proc: AgentProcess; write: (data: string) => void; onData: (cb: (chunk: Buffer | string) => void) => void }> {
    if (spec.usePty && isPtyAvailable()) {
      return this.spawnPty(spec);
    }
    if (spec.usePty) {
      this.log.warn("node-pty not available; interactive run uses pipe mode (TUI fidelity may degrade)");
    }
    return this.spawnPipe(spec);
  }

  private spawnPipe(spec: LaunchSpec): { proc: AgentProcess; write: (data: string) => void; onData: (cb: (chunk: Buffer | string) => void) => void } {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd,
        env: { ...process.env, ...(spec.env ?? {}) } as NodeJS.ProcessEnv,
        shell: process.platform === "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (e) {
      const exited = Promise.resolve({ code: -1, signal: null, ptError: e as Error });
      return { proc: { pid: undefined, exited, kill: () => {} }, write: () => {}, onData: () => {} };
    }
    this.log.debug("child spawned (pipe)", { argv: spec.argv.join(" "), pid: child.pid });
    const listeners: Array<(c: Buffer | string) => void> = [];
    let pending = "";
    const onData = (cb: (c: Buffer | string) => void) => { listeners.push(cb); };
    const pump = (chunk: Buffer | string) => {
      pending += chunk.toString();
      const lines = pending.split(/\r?\n/);
      pending = lines.pop()!;
      for (const l of lines) {
        for (const cb of listeners) cb(l);
      }
    };
    child.stdout?.on("data", pump);
    child.stderr?.on("data", c => pump(c));

    // "close" fires after stdio streams are flushed — "exit" can beat the last
    // stdout chunks on Windows, losing the tail of the stream.
    const exited = new Promise<ExitInfo>(resolve => {
      child.on("close", (code, sig) => resolve({ code, signal: sig ?? null }));
      child.on("error", err => resolve({ code: -1, signal: null, ptError: err }));
    });
    const proc: AgentProcess = {
      pid: child.pid,
      exited,
      kill: (signal = "SIGTERM") => { try { child.kill(signal as NodeJS.Signals); } catch { /* gone */ } },
    };
    return {
      proc,
      write: (d: string) => {
        try { child.stdin?.write(d); } catch { /* stream gone */ }
      },
      onData,
    };
  }

  private async spawnPty(spec: LaunchSpec): Promise<{ proc: AgentProcess; write: (data: string) => void; onData: (cb: (chunk: Buffer | string) => void) => void }> {
    let pty: any;
    try {
      pty = require_("node-pty");
    } catch (e) {
      this.log.warn("node-pty unavailable, falling back to pipes", { error: String(e) });
      return this.spawnPipe(spec);
    }
    const cols = process.stdout.columns || 120;
    const rows = process.stdout.rows || 30;
    const isWin = process.platform === "win32";

    const exe = resolveExecutable(spec.argv[0]);
    const rest = spec.argv.slice(1);
    let file: string;
    let args: string[];
    if (isWin && /\.(cmd|bat)$/i.test(exe)) {
      // ConPTY cannot CreateProcess a .cmd shim directly; wrap it.
      file = process.env.ComSpec ?? "cmd.exe";
      args = ["/d", "/s", "/c", exe, ...rest];
    } else {
      file = exe;
      args = rest;
    }

    try {
      const p = pty.spawn(file, args, {
        name: "xterm-256color",
        cols, rows,
        cwd: spec.cwd,
        env: { ...process.env, ...(spec.env ?? {}) } as Record<string, string>,
      });
      const listeners: Array<(c: Buffer | string) => void> = [];
      const onData = (cb: (c: Buffer | string) => void) => { listeners.push(cb); };
      p.onData((chunk: string) => { for (const cb of listeners) cb(chunk); });
      const exited = new Promise<ExitInfo>(resolve => {
        p.onExit(({ exitCode, signal }: { exitCode: number; signal?: number }) =>
          resolve({ code: exitCode, signal: signal != null ? String(signal) : null }));
      });
      return {
        proc: {
          pid: p.pid,
          exited,
          kill: (signal = "SIGTERM") => {
            try { p.kill(signal); } catch { /* gone */ }
          },
        },
        write: (d: string) => { try { p.write(d); } catch { /* pty gone */ } },
        onData,
      };
    } catch (e) {
      this.log.warn("pty spawn failed, falling back to pipes", { error: String(e) });
      return this.spawnPipe(spec);
    }
  }
}
