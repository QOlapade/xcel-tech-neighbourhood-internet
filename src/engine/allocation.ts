// Pure, deterministic allocation of one account-level usage amount (seconds + bytes) across
// the account's active grants. No I/O, integer arithmetic only.
//
// Order (D4 + D6): every active PAID grant first, earliest validity expiry first (then
// earliest activation, then id), and the open TRIAL grant last.
//
// Carry-over rule (spill): a grant absorbs the usage in each dimension it does not limit and
// up to its remaining allowance in each dimension it does limit. Only when a grant hits a
// limit (time or data, whichever comes first for a combined grant) does the residual of the
// dimension(s) that hit the limit carry to the next grant. Usage that no grant can absorb is
// returned as `unbilled` (the account has run out; access must stop). Invariant (tested):
// every debit is <= the usage, and the sum of debits per dimension is <= the usage.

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
    const tDeb = g.timeRemaining === null ? 0 : Math.min(seconds, g.timeRemaining);
    const dDeb = g.dataRemaining === null ? 0 : Math.min(bytes, g.dataRemaining);
    const timeHit = g.timeRemaining !== null && tDeb === g.timeRemaining;
    const dataHit = g.dataRemaining !== null && dDeb === g.dataRemaining;
    const exhaustedBy = timeHit ? "time" : dataHit ? "data" : null;
    debits.push({ grantId: g.id, source: g.source, seconds: tDeb, bytes: dDeb, exhaustedBy });
    if (!exhaustedBy) {
      seconds = 0;
      bytes = 0;
      break;
    }
    // Only the dimension(s) that hit the limit carry over; the rest was absorbed by this grant.
    seconds = timeHit ? seconds - tDeb : 0;
    bytes = dataHit ? bytes - dDeb : 0;
  }
  return { debits, unbilledSeconds: seconds, unbilledBytes: bytes };
}
