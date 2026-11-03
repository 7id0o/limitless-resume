import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import type { LaunchSpec } from "../providers/types.ts";
import type { Logger } from "../core/types.ts";

export type ExitInfo = { code: number | null; signal: string | null; ptError?: Error };

const require_ = createRequire(import.meta.url);

/**
 * Output can arrive between spawn() and the caller attaching onData/onErr.
 * Anything emitted with no listener is buffered and replayed on attach, so no
 * early line is silently dropped. The cap only guards against an unbounded
 * producer in that window; the oldest chunks are discarded first.
 */
const MAX_EARLY_OUTPUT_CHARS = 1_000_000;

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

/** Windows argv quoting: one argument → one safely-quoted cmd.exe token. */
function quoteWindowsArg(a: string): string {
  if (a === "") return '""';
  if (!/[\s"]/.test(a)) return a;
  return `"${a.replace(/"/g, '""')}"`;
}

function quoteWindowsLine(argv: string[]): string {
  return argv.map(quoteWindowsArg).join(" ");
}

/**
 * Child process handle. Uses node-pty (ConPTY on Windows) when available and
 * requested; graceful pipe fallback wherever ConPTY is unavailable.
 */
export interface AgentProcess {
  pid?: number;
  exited: Promise<ExitInfo>;
  kill(signal?: "SIGTERM" | "SIGKILL"): void;
  /** Live terminal-size update (PTY/ConPTY only; undefined in pipe mode). */
  resize?(cols: number, rows: number): void;
}

export interface SpawnResult {
  proc: AgentProcess;
  write: (data: string) => void;
  /**
   * stdout lines (line-buffered; trailing partial line flushed on close).
   * Output emitted before this attaches is buffered and replayed.
   */
  onData: (cb: (chunk: Buffer | string) => void) => void;
  /**
   * stderr lines (line-buffered; trailing partial line flushed on close).
   * Never merged into stdout: stderr noise must not confirm a resume delivery
   * or masquerade as an auth failure. PTYs merge the streams by design, so
   * this is a no-op there. Output emitted before this attaches is buffered
   * and replayed.
   */
  onErr: (cb: (chunk: Buffer | string) => void) => void;
}

export class AgentProcessFactory {
  constructor(private log: Logger) {}

  async spawn(spec: LaunchSpec): Promise<SpawnResult> {
    if (spec.usePty && isPtyAvailable()) {
      return this.spawnPty(spec);
    }
    if (spec.usePty) {
      this.log.warn("node-pty not available; interactive run uses pipe mode (TUI fidelity may degrade)");
    }
    return this.spawnPipe(spec);
  }

  private spawnPipe(spec: LaunchSpec): SpawnResult {
    let child: ReturnType<typeof spawn>;
    try {
      // Argument fidelity (spec §1.1): NEVER spawn with shell:true — cmd.se
      // tokenization destroys prompts containing spaces/commas. Resolve the
      // provider binary and spawn it with a properly quoted command line.
      const resolved = resolveExecutable(spec.argv[0]);
      const isWin = process.platform === "win32";
      const ext = isWin ? resolved.slice(-4).toLowerCase() : "";
      // Headless stdin lifecycle: `codex exec` and `claude -p` read stdin to EOF
      // whenever it is not a tty ("Reading additional input from stdin..."). A
      // pipe spawn that never closes stdin deadlocks the child forever. Nothing
      // ever writes to a headless pipe child (continuation prompts go via argv),
      // so stdin is attached to the null device: the child sees EOF instantly.
      if (isWin && (ext === ".cmd" || ext === ".bat")) {
        // Separate array elements: node quotes each token itself — verified
        // to preserve prompts with spaces/commas through cmd's tokenizer.
        child = spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", resolved, ...spec.argv.slice(1)], {
          cwd: spec.cwd,
          env: { ...process.env, ...(spec.env ?? {}) } as NodeJS.ProcessEnv,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } else {
        child = spawn(resolved, spec.argv.slice(1), {
          cwd: spec.cwd,
          env: { ...process.env, ...(spec.env ?? {}) } as NodeJS.ProcessEnv,
          stdio: ["ignore", "pipe", "pipe"],
        });
      }
    } catch (e) {
      this.log.error("pipe spawn failed", { argv: spec.argv.join(" "), cwd: spec.cwd, error: String(e) });
      const exited = Promise.resolve({ code: -1, signal: null, ptError: e as Error });
      return {
        proc: { pid: undefined, exited, kill: () => {} },
        write: () => {},
        onData: () => {},
        onErr: () => {},
      };
    }
    this.log.debug("child spawned (pipe)", { argv: spec.argv.join(" "), pid: child.pid });
    const stdoutListeners: Array<(c: Buffer | string) => void> = [];
    const stderrListeners: Array<(c: Buffer | string) => void> = [];
    type Early = { lines: string[]; chars: number };
    const early: Record<"stdout" | "stderr", Early> = {
      stdout: { lines: [], chars: 0 },
      stderr: { lines: [], chars: 0 },
    };
    let stdoutPending = "";
    let stderrPending = "";
    let closed = false;
    const pushEarly = (target: Early, line: string) => {
      target.lines.push(line);
      target.chars += line.length;
      while (target.chars > MAX_EARLY_OUTPUT_CHARS && target.lines.length > 1) {
        target.chars -= target.lines.shift()!.length;
      }
    };
    const attach = (listeners: Array<(c: Buffer | string) => void>, target: Early, cb: (c: Buffer | string) => void) => {
      listeners.push(cb);
      const pending = target.lines.splice(0);
      target.chars = 0;
      for (const line of pending) cb(line);
    };
    const onData = (cb: (c: Buffer | string) => void) => attach(stdoutListeners, early.stdout, cb);
    const onErr = (cb: (c: Buffer | string) => void) => attach(stderrListeners, early.stderr, cb);
    const emitLine = (stream: "stdout" | "stderr", line: string) => {
      const listeners = stream === "stdout" ? stdoutListeners : stderrListeners;
      if (listeners.length === 0) {
        pushEarly(early[stream], line);
        return;
      }
      for (const cb of listeners) cb(line);
    };
    const pump = (stream: "stdout" | "stderr", chunk: Buffer | string) => {
      let pending = stream === "stdout" ? stdoutPending : stderrPending;
      pending += chunk.toString();
      const lines = pending.split(/\r?\n/);
      pending = lines.pop()!;
      if (stream === "stdout") stdoutPending = pending; else stderrPending = pending;
      for (const l of lines) emitLine(stream, l);
    };
    const flush = () => {
      if (closed) return;
      closed = true;
      if (stdoutPending.length > 0) emitLine("stdout", stdoutPending);
      if (stderrPending.length > 0) emitLine("stderr", stderrPending);
      stdoutPending = "";
      stderrPending = "";
    };
    child.stdout?.on("data", c => pump("stdout", c));
    child.stderr?.on("data", c => pump("stderr", c));

    // "close" fires after stdio streams are flushed — "exit" can beat the last
    // stdout chunks on Windows, losing the tail of the stream. Flush partial
    // lines synchronously BEFORE resolving so exit handling sees every byte.
    const exited = new Promise<ExitInfo>(resolve => {
      child.on("close", (code, sig) => { flush(); resolve({ code, signal: sig ?? null }); });
      child.on("error", err => { flush(); resolve({ code: -1, signal: null, ptError: err }); });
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
      onErr,
    };
  }

  private async spawnPty(spec: LaunchSpec): Promise<SpawnResult> {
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
      // ConPTY cannot CreateProcess a .cmd shim directly; wrap it. Quoted
      // cmdline REQUIRED: unquoted args lose spaces/commas through cmd.
      file = process.env.ComSpec ?? "cmd.exe";
      args = ["/d", "/c", exe, ...rest];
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
      const early: { chunks: Array<Buffer | string>; chars: number } = { chunks: [], chars: 0 };
      const pushEarly = (chunk: Buffer | string) => {
        early.chunks.push(chunk);
        early.chars += String(chunk).length;
        while (early.chars > MAX_EARLY_OUTPUT_CHARS && early.chunks.length > 1) {
          early.chars -= String(early.chunks.shift()).length;
        }
      };
      const onData = (cb: (c: Buffer | string) => void) => {
        listeners.push(cb);
        const pending = early.chunks.splice(0);
        early.chars = 0;
        for (const chunk of pending) cb(chunk);
      };
      p.onData((chunk: string) => {
        if (listeners.length === 0) { pushEarly(chunk); return; }
        for (const cb of listeners) cb(chunk);
      });
      const exited = new Promise<ExitInfo>(resolve => {
        p.onExit(({ exitCode, signal }: { exitCode: number; signal?: number }) =>
          resolve({ code: exitCode, signal: signal != null ? String(signal) : null }));
      });
      return {
        proc: {
          pid: p.pid,
          exited,
          kill: (signal = "SIGTERM") => {
            try {
              // ConPTY has no POSIX signals; passing one throws asynchronously.
              if (isWin) p.kill(); else p.kill(signal);
            } catch { /* gone */ }
          },
          resize: (cols: number, rows: number) => {
            try { p.resize(Math.max(1, cols | 0), Math.max(1, rows | 0)); } catch { /* pty gone */ }
          },
        },
        write: (d: string) => { try { p.write(d); } catch { /* pty gone */ } },
        onData,
        // PTYs merge stderr into the terminal stream by design.
        onErr: () => {},
      };
    } catch (e) {
      this.log.warn("pty spawn failed, falling back to pipes", { error: String(e) });
      return this.spawnPipe(spec);
    }
  }
}
