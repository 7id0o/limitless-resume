/**
 * Adapter argv composition (release-blocker: headless argument forwarding).
 *
 * Precedence contract (spec §1.1):
 *   1. Per-session adapter args are user intent for THIS run — they always win.
 *   2. Provider default (config) args are kept for every flag the per-session
 *      vector does NOT set, so defaults remain effective.
 *   3. A conflicting default flag (same `--flag` token, with or without
 *      `=value`) is dropped together with the separate value token it may own.
 *   4. Arguments are always kept as separate array elements — never joined —
 *      so spaces, commas and unicode survive the OS argv boundary intact.
 */
export function flagToken(a: string): string {
  const eq = a.indexOf("=");
  return eq >= 0 ? a.slice(0, eq) : a;
}

export function mergeAdapterArgs(defaults: string[] | undefined, perSession: string[] | undefined): string[] {
  const base = (defaults ?? []).filter(a => typeof a === "string");
  const extra = (perSession ?? []).filter(a => typeof a === "string");
  if (extra.length === 0) return [...base];
  const overridden = new Set(extra.filter(t => t.startsWith("--")).map(flagToken));
  const kept: string[] = [];
  for (let i = 0; i < base.length; i++) {
    const t = base[i];
    if (t.startsWith("--") && overridden.has(flagToken(t))) {
      // A default `--flag value` pair is dropped WITH its value (the session
      // override decides the value); `--flag=value` needs no separate value.
      if (!t.includes("=") && i + 1 < base.length && !base[i + 1].startsWith("-")) i++;
      continue;
    }
    kept.push(t);
  }
  return [...kept, ...extra];
}
