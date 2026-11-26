// Pure interval arithmetic on whole epoch seconds, half-open [start, end).
// Used to charge connected time ONCE per account: a device's new interval is charged only
// for the seconds not already covered by any interval already accounted for the account
// (either device) and not inside a recorded service interruption.

export interface Interval {
  start: number;
  end: number;
}

export const length = (i: Interval): number => Math.max(0, i.end - i.start);

/** Sorts, drops empty intervals and merges overlapping or touching ones. */
export function normalize(intervals: readonly Interval[]): Interval[] {
  const sorted = intervals.filter((i) => i.end > i.start).map((i) => ({ ...i }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const out: Interval[] = [];
  for (const i of sorted) {
    const last = out[out.length - 1];
    if (last && i.start <= last.end) last.end = Math.max(last.end, i.end);
    else out.push(i);
  }
  return out;
}

export function totalLength(intervals: readonly Interval[]): number {
  return normalize(intervals).reduce((sum, i) => sum + length(i), 0);
}

/** The parts of `target` not covered by any of `covered`. */
export function subtract(target: Interval, covered: readonly Interval[]): Interval[] {
  const out: Interval[] = [];
  let cursor = target.start;
  for (const c of normalize(covered)) {
    if (c.end <= cursor) continue;
    if (c.start >= target.end) break;
    if (c.start > cursor) out.push({ start: cursor, end: Math.min(c.start, target.end) });
    cursor = Math.max(cursor, c.end);
    if (cursor >= target.end) break;
  }
  if (cursor < target.end) out.push({ start: cursor, end: target.end });
  return out;
}

/** Seconds of `target` not already covered: what the account is charged for this interval. */
export function newlyCoveredSeconds(target: Interval, covered: readonly Interval[]): number {
  return totalLength(subtract(target, covered));
}
