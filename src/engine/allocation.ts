// Pure, deterministic allocation of one account-level usage amount (seconds + bytes) across
// the account's active grants. No I/O, integer arithmetic only.
//
// Order (D4 + D6): every active PAID grant first, earliest validity expiry first (then
// earliest activation, then id), and the open TRIAL grant last.
//
// Carry-over rule (spill), pro-rata within one tick: usage inside a tick is treated as uniform
// over the tick. A grant that does not run out absorbs the whole remaining usage. A grant that
// runs out does so at the FIRST fraction f of the remaining usage at which one of its limits
// is reached (f = remaining / usage of that dimension, compared exactly with BigInt
// cross-multiplication). It is debited exactly its remaining allowance in that dimension and
// floor(usage_other * f) in the other dimension (debited only if it limits that dimension,
// otherwise absorbed free, e.g. data while a time-only grant covers the account). The
// residual of BOTH dimensions after point f carries to the next grant. Usage that no grant can
// absorb is returned as `unbilled` (the account has run out; access must stop). Invariants
// (tested): debits never exceed usage or a remaining balance, every value is a safe integer,
// and the result is independent of input order (ties broken by activation then id).

import { assertCount } from "./units.ts";

export interface GrantBalance {
  id: string;
  source: "paid" | "trial";
  /** null = this grant does not limit time. */
  timeRemaining: number | null;
  /** null = this grant does not limit data. */
  dataRemaining: number | null;
  /** Epoch seconds; null for trials (no calendar expiry). */
  validUntil: number | null;
  activatedAt: number;
}

export interface GrantDebit {
  grantId: string;
  source: "paid" | "trial";
  seconds: number;
  bytes: number;
  /** Set when this debit used up the grant. Time wins a tie (both limits hit together). */
  exhaustedBy: "time" | "data" | null;
}

export interface Allocation {
  debits: GrantDebit[];
  unbilledSeconds: number;
  unbilledBytes: number;
}

export function orderGrants(grants: readonly GrantBalance[]): GrantBalance[] {
  return [...grants].sort((a, b) => {
    if (a.source !== b.source) return a.source === "paid" ? -1 : 1;
    const av = a.validUntil ?? Number.MAX_SAFE_INTEGER;
    const bv = b.validUntil ?? Number.MAX_SAFE_INTEGER;
    if (av !== bv) return av - bv;
    if (a.activatedAt !== b.activatedAt) return a.activatedAt - b.activatedAt;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/** floor(a * num / den) without intermediate overflow (den > 0). */
function mulDivFloor(a: number, num: number, den: number): number {
  return Number((BigInt(a) * BigInt(num)) / BigInt(den));
}

export function allocateUsage(grants: readonly GrantBalance[], usage: { seconds: number; bytes: number }): Allocation {
  assertCount("seconds", usage.seconds);
  assertCount("bytes", usage.bytes);
  let seconds = usage.seconds;
  let bytes = usage.bytes;
  const debits: GrantDebit[] = [];
  for (const g of orderGrants(grants)) {
    if (seconds === 0 && bytes === 0) break;
    if (g.timeRemaining !== null) assertCount("timeRemaining", g.timeRemaining);
    if (g.dataRemaining !== null) assertCount("dataRemaining", g.dataRemaining);
    if (g.timeRemaining === 0 || g.dataRemaining === 0) continue; // already used up; never debit
    // A limited dimension "hits" when its remaining allowance is <= the usage still to place.
    const timeHits = g.timeRemaining !== null && seconds > 0 && g.timeRemaining <= seconds;
    const dataHits = g.dataRemaining !== null && bytes > 0 && g.dataRemaining <= bytes;
    if (!timeHits && !dataHits) {
      debits.push({ grantId: g.id, source: g.source, seconds: g.timeRemaining === null ? 0 : seconds,
        bytes: g.dataRemaining === null ? 0 : bytes, exhaustedBy: null });
      seconds = 0;
      bytes = 0;
      break;
    }
    // Which limit is reached first? Compare timeRemaining/seconds with dataRemaining/bytes exactly.
    let by: "time" | "data";
    if (timeHits && dataHits) {
      by = BigInt(g.timeRemaining!) * BigInt(bytes) <= BigInt(g.dataRemaining!) * BigInt(seconds) ? "time" : "data";
    } else {
      by = timeHits ? "time" : "data";
    }
    let tUsed: number; // usage consumed while this grant covered the account
    let dUsed: number;
    if (by === "time") {
      tUsed = g.timeRemaining!;
      dUsed = mulDivFloor(bytes, g.timeRemaining!, seconds);
      if (g.dataRemaining !== null) dUsed = Math.min(dUsed, g.dataRemaining);
    } else {
      dUsed = g.dataRemaining!;
      tUsed = mulDivFloor(seconds, g.dataRemaining!, bytes);
      if (g.timeRemaining !== null) tUsed = Math.min(tUsed, g.timeRemaining);
    }
    debits.push({ grantId: g.id, source: g.source, seconds: g.timeRemaining === null ? 0 : tUsed,
      bytes: g.dataRemaining === null ? 0 : dUsed, exhaustedBy: by });
    seconds -= tUsed;
    bytes -= dUsed;
  }
  return { debits, unbilledSeconds: seconds, unbilledBytes: bytes };
}
