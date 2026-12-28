import type { Logger } from "../core/types.ts";
import { AgentProcessFactory, isPtyAvailable } from "./process.ts";
import type { LaunchSpec } from "../providers/types.ts";
import { ChatTail } from "./chatTail.ts";

/**
 * Interactive terminal handling: forwards the child's stream to our
 * stdout, pipes user stdin into the child PTY, forwards signals, and
 * distinguishes crashes from intentional termination upstream (exit handling).
 */
export interface AttachResult {
  pid?: number;
  write(data: string): void;
  /** Raw notify handler for tests. */
  onRaw(cb: (chunk: Buffer | string) => void): void;
  onExit(cb: (info: { code: number | null; signal: string | null }) => void): void;
  cleanup(): void;
}

const ESC = "\x1b";
const BEL = "\x07";

/**
 * Strips OSC 0/1/2 window-title sequences from the agent's terminal stream.
 * Provider TUIs repaint their own title on every frame; forwarded verbatim
 * they race (and win against) the supervisor's once-per-second title, hiding
 * the live reset clock. Only title OSCs are removed — CSI colors, OSC 8
 * hyperlinks and every other byte pass through untouched. The filter is
 * chunk-boundary safe: a sequence split across PTY reads is held until its
 * terminator (BEL or ST) arrives.
 */
export class TerminalTitleFilter {
  private pending = "";

  push(chunk: string | Buffer): string {
    this.pending += String(chunk);
    let out = "";
    for (;;) {
      const esc = this.pending.indexOf(ESC);
      if (esc < 0) { out += this.pending; this.pending = ""; return out; }
      out += this.pending.slice(0, esc);
      const rest = this.pending.slice(esc);
      // A trailing ESC may begin a sequence completed by the next chunk.
      if (rest.length === 1) { this.pending = rest; return out; }
      if (rest[1] !== "]") { out += ESC; this.pending = rest.slice(1); continue; }
      if (rest.length < 3) { this.pending = rest; return out; }
      if (rest[2] !== "0" && rest[2] !== "1" && rest[2] !== "2") {
        out += ESC;
        this.pending = rest.slice(1);
        continue;
      }
      if (rest.length < 4) { this.pending = rest; return out; }
      if (rest[3] !== ";") { out += ESC; this.pending = rest.slice(1); continue; }
      const end = findOscTerminator(rest, 4);
      if (end < 0) {
        // Unbounded title payload (malformed stream): stop buffering forever.
        if (rest.length > 1_048_576) { out += rest; this.pending = ""; return out; }
        this.pending = rest;
        return out;
      }
      this.pending = rest.slice(end);
    }
  }

  /** Emit any held bytes; an unfinished title sequence is dropped. */
  flush(): string {
    const rest = this.pending;
    this.pending = "";
    if (rest.startsWith(`${ESC}]`)) return "";
    return rest;
  }
}

function findOscTerminator(s: string, from: number): number {
  for (let i = from; i < s.length; i++) {
    if (s[i] === BEL) return i + 1;
    if (s[i] === ESC && s[i + 1] === "\\") return i + 2;
  }
  return -1;
}

/**
 * Windows ConPTY input fix for Backspace.
 *
 * ConPTY's input parser maps byte 0x7f (DEL) to a plain VK_BACK key press, but
 * maps byte 0x08 (BS) to VK_BACK WITH Ctrl held — a "delete whole word" in
 * every agent TUI. Terminals that read keyboard input through the legacy
 * console API (raw mode without VT input, some third-party terminals) hand a
 * plain Backspace to Node as 0x08, so forwarding it verbatim makes Backspace
 * erase a word instead of one character. This normalizer rewrites standalone
 * 0x08 bytes to 0x7f before they reach the child ConPTY (the same fix the
 * Codex CLI applies to its own Windows writes). Escape sequences — including
 * win32-input-mode key records like `ESC[8;14;8;1;0;1_` and bracketed paste —
 * pass through byte for byte, even when split across reads.
 */
export class WindowsTtyInputNormalizer {
  private state: "ground" | "esc" | "ss3" | "csi" | "osc" | "osc-esc" = "ground";

  push(chunk: string | Buffer): string {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let out = "";
    for (const ch of text) {
      const code = ch.charCodeAt(0);
      switch (this.state) {
        case "ground":
          if (code === 0x1b) { this.state = "esc"; out += ch; }
          else if (code === 0x08) out += "\x7f";
          else out += ch;
          break;
        case "esc":
          out += ch;
          if (ch === "[") this.state = "csi";
          else if (ch === "O") this.state = "ss3";
          else if (ch === "]" || ch === "P" || ch === "_" || ch === "^" || ch === "X") this.state = "osc";
          else this.state = code === 0x1b ? "esc" : "ground";
          break;
        case "ss3":
          out += ch;
          this.state = "ground";
          break;
        case "csi":
          out += ch;
          // CSI ends with a final byte in 0x40-0x7e ("_" ends win32-input-mode records).
          if (code >= 0x40 && code <= 0x7e) this.state = "ground";
          else if (code === 0x1b) this.state = "esc";
          break;
        case "osc":
          out += ch;
          if (code === 0x07) this.state = "ground";
          else if (code === 0x1b) this.state = "osc-esc";
          break;
        case "osc-esc":
          out += ch;
          if (ch === "\\") this.state = "ground";
          else if (code !== 0x1b) this.state = "osc";
          break;
      }
    }
    return out;
  }
}

/**
 * Live terminal-resize propagation (spec Part 1.2): the parent's ACTUAL
 * dimensions — never hardcoded ones — are pushed into the child PTY whenever
 * the controlling terminal window changes (node TTY streams emit "resize";
 * a defensive `unset`-triggered repaint is not needed by any provider TUI).
 * Returns the disconnect function for cleanup.
 */
export function forwardResizes(
  resize: ((cols: number, rows: number) => void) | undefined,
  stdoutLike: { columns?: number; rows?: number; on(event: string, cb: () => void): unknown; off(event: string, cb: () => void): unknown }
): () => void {
  if (!resize) return () => {};
  const apply = (): void => {
    // Only push real, current measurements (0/undefined = no TTY attached).
    const cols = stdoutLike.columns;
    const rows = stdoutLike.rows;
    if (cols && rows) resize(cols, rows);
  };
  stdoutLike.on("resize", apply);
  return () => { stdoutLike.off("resize", apply); };
}

export async function attachInteractiveAsync(spec: LaunchSpec, log: Logger, sessionLogPath?: string): Promise<AttachResult> {
  if (!process.stdin.isTTY) {
    log.warn("stdin is not a TTY; running without interactive input forwarding");
  }
  const factory = new AgentProcessFactory(log);
  const { proc, write, onData, onErr } = await factory.spawn(spec);
  // Live resizing: propagate every parent-terminal dimension change into the
  // child ConPTY (menus/wrapping keep matching the real window).
  const detachResize = forwardResizes(proc.resize, process.stdout as unknown as Parameters<typeof forwardResizes>[1]);

  // Forward child output to our stdout (colors and ANSI preserved via PTY).
  // Agent-set window titles are stripped so the supervised reset clock in the
  // title cannot be overwritten by the TUI. Pipe-fallback stderr goes to our
  // stderr, never into the supervised stdout stream (stderr must not confirm
  // delivery or masquerade as agent output).
  const titleFilter = new TerminalTitleFilter();
  // Keep a bounded copy of the chat so the prompt enhancer can read what this
  // session is about. It is a side file: the structured log stays clean.
  const chatTail = sessionLogPath ? new ChatTail(sessionLogPath) : undefined;
  const forward = (chunk: string | Buffer) => {
    const clean = titleFilter.push(chunk);
    if (!clean) return;
    process.stdout.write(clean);
    chatTail?.push(String(clean));
  };
  onData(forward);
  onErr(chunk => process.stderr.write(String(chunk) + "\n"));

  // Forward user input (raw TTY mode so Ctrl+C reaches the child, not us).
  // Windows: normalize plain Backspace (0x08 from legacy console input) to DEL
  // so ConPTY delivers VK_BACK instead of Ctrl+Backspace (delete word).
  const inputNormalizer = process.platform === "win32" ? new WindowsTtyInputNormalizer() : undefined;
  const onStdin = (buf: Buffer) => {
    if (inputNormalizer) return write(inputNormalizer.push(buf));
    write(buf.toString("utf8"));
  };
  if (process.stdin.isTTY) {
    try { process.stdin.setRawMode?.(true); } catch { /* non-TTY stdin */ }
    process.stdin.resume();
    process.stdin.on("data", onStdin);
  }

  const exitHandlers: Array<(info: { code: number | null; signal: string | null }) => void> = [];
  void proc.exited.then(info => { for (const cb of exitHandlers) cb(info); });

  const onSig = (sig: NodeJS.Signals) => {
    log.info(`received ${sig}; forwarding to child`);
    proc.kill("SIGTERM");
  };
  const onSighup = () => {
    log.info("SIGHUP: terminal detached; forwarding termination to child");
    proc.kill("SIGTERM");
  };
  process.on("SIGINT", onSig);
  process.on("SIGTERM", onSig);
  process.on("SIGHUP", onSighup);

  return {
    pid: proc.pid,
    write,
    onRaw: cb => { onData(cb); },
    onExit: cb => exitHandlers.push(cb),
    cleanup() {
      detachResize();
      const tail = titleFilter.flush();
      if (tail) process.stdout.write(tail);
      chatTail?.close();
      process.removeListener("SIGINT", onSig);
      process.removeListener("SIGTERM", onSig);
      process.removeListener("SIGHUP", onSighup);
      if (process.stdin.isTTY) {
        process.stdin.off("data", onStdin);
        try { process.stdin.setRawMode?.(false); } catch { /* not a TTY */ }
      }
      void isPtyAvailable;
    },
  };
}
