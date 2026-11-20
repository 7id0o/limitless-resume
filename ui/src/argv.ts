/**
 * Quote-aware editor for provider arguments. The result is passed as an argv
 * array to the daemon; no shell ever re-parses it.
 */
export function splitArgs(input: string): string[] {
  const out: string[] = [];
  let token = "";
  let quote: "'" | '"' | null = null;
  let started = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote) {
      if (quote === '"' && ch === "\\" && (input[i + 1] === '"' || input[i + 1] === "\\")) {
        token += input[++i];
      } else if (ch === quote) {
        quote = null;
      } else {
        token += ch;
      }
      started = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) {
        out.push(token);
        token = "";
        started = false;
      }
      continue;
    }
    token += ch;
    started = true;
  }

  if (quote) throw new Error(`Unclosed ${quote === "'" ? "single" : "double"} quote in provider arguments.`);
  if (started) out.push(token);
  return out;
}

/** Render argv for display, preserving grouping for values with spaces. */
export function displayArgs(args: string[]): string {
  return args.map(a => /[\s"']/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a).join(" ");
}
