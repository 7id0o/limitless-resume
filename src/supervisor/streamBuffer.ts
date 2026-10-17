/**
 * Stream-buffer drainer for agent output.
 *
 * Real provider streams (and some shells/ConPTY configurations) deliver JSONL
 * with or without newline terminators, and text lines with \r\n. This scanner:
 *  - emits a JSON object as soon as its braces close, newline or not;
 *  - otherwise emits plain-text lines on \n / \r\n;
 *  - keeps partial data buffered until complete.
 */
export function drainStreamBuffer(buf: string): { lines: string[]; rest: string } {
  const lines: string[] = [];
  let cur = "";
  let i = 0;
  let jsonMode = false;   // current segment began with "{"
  let depth = 0;
  let inStr = false;
  let esc = false;

  while (i < buf.length) {
    const ch = buf[i];
    if (jsonMode) {
      cur += ch;
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') {
        inStr = true;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0) {
          // Object complete — consume any trailing newline chars.
          let k = i + 1;
          while (k < buf.length && (buf[k] === "\n" || buf[k] === "\r")) k++;
          lines.push(cur);
          cur = "";
          jsonMode = false;
          i = k;
          continue;
        }
      }
      i++;
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && buf[i + 1] === "\n") i++;
      lines.push(cur);
      cur = "";
      i++;
      continue;
    }
    if (ch === "{" && cur.trim() === "") {
      jsonMode = true;
      depth = 1;
      inStr = false;
      esc = false;
      cur += ch;
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  return { lines, rest: cur };
}

/**
 * UTF-8 safe chunk assembler (spec §1.5): byte-wise pipe output can split a
 * multi-byte character across chunks. Feeding Buffers in yields clean strings;
 * `final()` emits the pending incomplete sequence exactly once and resets.
 */
export class Utf8ChunkDecoder {
  private dec?: InstanceType<typeof TextDecoder>;

  feed(chunk: Buffer | string): string {
    if (typeof chunk === "string") return chunk;
    this.dec ??= new TextDecoder("utf8", { fatal: false });
    return this.dec.decode(chunk, { stream: true });
  }

  /** Flush any pending partial character. Undefined-safe. */
  final(): string {
    if (!this.dec) return "";
    const rest = this.dec.decode();
    this.dec = undefined;
    return rest;
  }
}
