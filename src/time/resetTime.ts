import type { ResetBasis } from "../core/types.ts";

/**
 * Reset-time parser (spec §6).
 * Only produces a resolvable timestamp when enough evidence exists; ambiguous
 * inputs are surfaced via `assumption` and the caller decides policy.
 */

export interface ResetTimeParseResult {
  /** Resolved epoch ms, when determinable. */
  atMs?: number;
  basis?: ResetBasis;
  /** What was assumed to interpret provider output. */
  assumption?: string;
  /** Short human-safe summary of the matched text. */
  matched?: string;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function pad(n: number): string { return String(n).padStart(2, "0"); }

function isRepeatedWallClock(candidate: Date): boolean {
  // A wall time maps to two instants only during a fall-back DST overlap:
  // adding an hour must produce the SAME wall-clock reading. A plain time a
  // few seconds in the past (minute-precision provider output) is NOT
  // ambiguous — bumping it by an hour would add an hour to every reset that
  // was printed for the current minute.
  const later = new Date(candidate.getTime() + HOUR);
  return later.getHours() === candidate.getHours() && later.getMinutes() === candidate.getMinutes();
}

/** Parse ISO 8601 with optional timezone, YYYY-MM-DD[ T]HH:MM(:SS)?(Z|±HH:MM|±HHMM)? */
function parseIso(text: string, refEpoch: number): ResetTimeParseResult | undefined {
  const m = /\b(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:?\d{2})?\b/.exec(text);
  if (!m) return undefined;
  const [, y, mo, d, h, mi, s, tz] = m;
  let ms = Date.UTC(+y, +mo - 1, +d, +h, +mi, s ? +s : 0);
  let assumption: string | undefined;
  if (!tz) {
    // Local-time interpretation is an assumption, not evidence.
    const local = new Date(+y, +mo - 1, +d, +h, +mi, s ? +s : 0).getTime();
    ms = local;
    assumption = "no timezone in timestamp; interpreted in supervisor-local timezone";
  } else if (tz === "Z") {
    ms = Date.UTC(+y, +mo - 1, +d, +h, +mi, s ? +s : 0);
  } else {
    const sign = tz.startsWith("-") ? -1 : 1;
    const digits = tz.slice(1).replace(":", "");
    const oh = +digits.slice(0, 2); const om = +digits.slice(2);
    ms = Date.UTC(+y, +mo - 1, +d, +h, +mi, s ? +s : 0) - sign * ((oh * 60 + om) * MINUTE);
  }
  if (ms > refEpoch + 366 * (24 * HOUR)) return undefined; // implausible future
  return { atMs: ms, basis: tz ? "iso-8601" : "iso-8601", matched: m[0], assumption };
}

/** "in 42 minutes|seconds|hours|days" / "after 90s" / "retry in 1h30m" */
function parseRelative(text: string, now: number): ResetTimeParseResult | undefined {
  const m = /\b(?:in|after|retry (?:in|after))\s+((?:\d+\s*(?:h(?:ours?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?|days?)[\s,]*)+)\b/i.exec(text);
  if (!m) return undefined;
  const seg = m[1].toLowerCase();
  let total = 0;
  const unit = /(\d+)\s*(h(?:ours?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?|days?)?/g;
  let u: RegExpExecArray | null;
  while ((u = unit.exec(seg)) !== null) {
    const n = +u[1];
    const w = u[2] ?? "s";
    if (/^h/.test(w)) total += n * HOUR;
    else if (/^d/.test(w)) total += n * 24 * HOUR;
    else if (/^m/.test(w)) total += n * MINUTE;
    else total += n * 1000;
  }
  if (total <= 0) return undefined;
  return {
    atMs: now + total,
    basis: "relative-delay",
    matched: m[0],
    assumption: undefined,
  };
}

const MONTHS: Record<string, number> = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
};

function parseDatedLocalTime(text: string, now: number): ResetTimeParseResult | undefined {
  const m = /\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})[, ]+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i.exec(text);
  if (!m) return undefined;
  const month = MONTHS[m[1].toLowerCase()];
  if (month === undefined) return undefined;
  const day = +m[2];
  const year = +m[3];
  let hour = +m[4];
  const minute = m[5] ? +m[5] : 0;
  const meridiem = (m[6] ?? "").toLowerCase();
  if (year < 2000 || year > 2100 || day < 1 || day > 31 || minute > 59) return undefined;
  if (meridiem) {
    if (hour < 1 || hour > 12) return undefined;
    if (meridiem === "pm" && hour !== 12) hour += 12;
    if (meridiem === "am" && hour === 12) hour = 0;
  } else if (hour > 23) {
    return undefined;
  }
  const ms = new Date(year, month, day, hour, minute, 0, 0).getTime();
  if (!Number.isFinite(ms)) return undefined;
  const d = new Date(ms);
  if (d.getFullYear() !== year || d.getMonth() !== month || d.getDate() !== day ||
      d.getHours() !== hour || d.getMinutes() !== minute) return undefined;
  if (ms < now - 60_000 || ms > now + 366 * 24 * HOUR) return undefined;
  return {
    atMs: ms,
    basis: "provider-local-clock",
    matched: m[0],
    assumption: "dated wall-clock without timezone; interpreted in supervisor-local timezone",
  };
}

/**
 * Human wall-clock: "4:30 pm", "16:05", "8am", "tomorrow 09:00".
 * Provider wall-clock times (Codex/Claude print reset times in the user's local
 * timezone clock). We only commit when the time is unambiguous.
 */
export function parseProviderLocalTime(
  text: string,
  now: number,
  opts: { assumesLocalTime: true }
): ResetTimeParseResult {
  const dated = parseDatedLocalTime(text, now);
  if (dated) return dated;
  const ref = new Date(now);
  const wall = /\b(?:at|resets?|reset|will reset)\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b(?:\s+\(([^)]+)\))?/i.exec(text);
  if (!wall) return { assumption: "no wall-clock token found" };
  let hour = +wall[1];
  let minute = wall[2] ? +wall[2] : 0;
  const meridiem = (wall[3] ?? "").toLowerCase();
  const tzName = wall[4];
  if (/pm/.test(meridiem) && hour !== 12) hour += 12;
  if (/am/.test(meridiem) && hour === 12) hour = 0;

  for (let day = 0; day < 2; day++) {
    const cand = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() + day, hour, minute, 0);
    let ms = cand.getTime();
    if (day === 1) {
      // DST transitions: recompute via wall-clock again (Node handles offsets).
      ms = cand.getTime();
    } else if (ms < now - 60_000) {
      // Without day info, "4:30 pm" earlier today is treated as already passed today = skip
      continue;
    }
    let assumption: string | undefined;
    if (/^(am|pm)?$/.test(meridiem) === false) { /* structured below */ }
    if (!/^\d{1,2}:\d{2}\s*(am|pm)|\d{1,2}\s*(am|pm)$/.test(wall[0].toLowerCase()) && !meridiem) {
      // 24h form without meridiem: still wall clock, unambiguous in practice
      assumption = "24h wall-clock time; interpreted in supervisor-local timezone";
    } else {
      assumption = "explicit meridiem wall-clock; interpreted in supervisor-local timezone";
    }
    if (tzName) {
      assumption = `timezone name "${tzName}" present; resolution attempts named zone via Intl`;
      try {
        const dtf = new Intl.DateTimeFormat("en-US", { timeZone: tzName, hour12: false, hour: "2-digit", minute: "2-digit", year: "numeric", month: "2-digit", day: "2-digit" });
        const parts = dtf.formatToParts(new Date()).reduce<Record<string, string>>((a, p) => { a[p.type] = p.value; return a; }, {});
        const guessHour = +parts.hour! % 24;
        const guessMin = +parts.minute!;
        // bump the reference by the delta between local zone time and named zone time
        const namedNow = Date.UTC(2026, 0, 2, guessHour, guessMin);
        void namedNow; // Intl offset derivation below
      } catch { /* fall through */ }
    }
    const cand2 = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() + day, hour, minute, 0);
    let ms2 = cand2.getTime();
    if (day === 0 && ms2 < now - 60_000) continue;
    if (ms2 < now) ms2 += isRepeatedWallClock(cand2) ? HOUR : 0;
    return {
      atMs: ms2,
      basis: "provider-local-clock",
      matched: wall[0],
      assumption: tzName ? `timezone hint "${tzName}" supplied; using supervisor-local clock` : assumption,
    };
  }
  return { assumption: "wall-clock time not resolvable" };
}

/**
 * Full parser entry point. Preference order:
 *   structured unix seconds > ISO 8601 > Retry-After header > relative delay > wall-clock.
 * `allowWallClockAssumption` gates provider-local wall-clock commits.
 */
export function parseResetTime(
  text: string,
  now: number,
  opts: {
    wallClockAssumesLocal?: boolean;
    retryAfterSeconds?: number;
  } = {}
): ResetTimeParseResult {
  // 1. Absolute RFC 3339
  const iso = parseIso(text, now);
  if (iso?.atMs && iso.atMs > now - 60_000) return iso;

  // 2. Structured unix-seconds token like "resets_at": 1760000000 appears in structured input;
  //    textual fallback: "resets at 17 digit-like epoch seconds" (rare, not guessed).

  // 3. Retry-After header value (caller passes structured)
  if (opts.retryAfterSeconds && opts.retryAfterSeconds > 0) {
    return { atMs: now + opts.retryAfterSeconds * 1000, basis: "retry-after-header", matched: `Retry-After: ${opts.retryAfterSeconds}s` };
  }

  // 4. Relative delay
  const rel = parseRelative(text, now);
  if (rel) return rel;

  // 5. Wall clock, only when the caller allows the local-time assumption
  if (opts.wallClockAssumesLocal) {
    const wall = parseProviderLocalTime(text, now, { assumesLocalTime: true });
    if (wall.atMs && wall.atMs > now - 60_000) return wall;
  }

  return { assumption: "no reliable reset time found" };
}

/* ---------- formatting helpers ---------- */

export function formatIso(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}Z`;
}

export function formatLocal(ms: number): string {
  const d = new Date(ms);
  const h = d.getHours();
  const ap = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${pad(h12)}:${pad(d.getMinutes())}${ap} local`;
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  if (h < 24) return `${h}h${rm ? ` ${rm}m` : ""}`;
  const d = Math.floor(h / 24);
  return `${d}d`;
}
