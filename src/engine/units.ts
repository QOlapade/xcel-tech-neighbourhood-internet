// Deterministic units for the P2-DEV-05 entitlement engine. Integer arithmetic only.
//
// D8: data units are DECIMAL. 1 KB = 1,000 bytes, 1 MB = 1,000,000 bytes,
// 1 GB = 1,000,000,000 bytes (never 1,024-based). Time is whole seconds.
// int8 columns are read as JS numbers (src/db/client.ts); every value the engine accepts
// or writes is checked to be a non-negative SAFE integer (< 2^53, about 9 PB / 285 million
// years), so no value can silently lose precision.

export const BYTES_PER_KB = 1_000;
export const BYTES_PER_MB = 1_000_000;
export const BYTES_PER_GB = 1_000_000_000;
export const SECONDS_PER_MINUTE = 60;
export const SECONDS_PER_HOUR = 3_600;
export const SECONDS_PER_DAY = 86_400;
/** One trial cycle: 60 accumulated connected minutes (matches trial_cycles.allowance_seconds). */
export const TRIAL_CYCLE_SECONDS = 60 * SECONDS_PER_MINUTE;

export const kb = (n: number): number => checkedMul(n, BYTES_PER_KB);
export const mb = (n: number): number => checkedMul(n, BYTES_PER_MB);
export const gb = (n: number): number => checkedMul(n, BYTES_PER_GB);
export const minutes = (n: number): number => checkedMul(n, SECONDS_PER_MINUTE);
export const hours = (n: number): number => checkedMul(n, SECONDS_PER_HOUR);

function checkedMul(n: number, unit: number): number {
  assertCount("quantity", n);
  const v = n * unit;
  assertCount("result", v);
  return v;
}

export class InvalidQuantity extends Error {
  constructor(name: string, value: unknown) {
    super(`${name} must be a non-negative safe integer, got ${String(value)}`);
    this.name = "InvalidQuantity";
  }
}

/** Non-negative safe integer (seconds, bytes, octet counters). */
export function assertCount(name: string, value: number): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new InvalidQuantity(name, value);
}

/** Whole epoch seconds. Accounting works on whole seconds so sub-second jitter never accumulates. */
export function toEpochSeconds(d: Date): number {
  const ms = d.getTime();
  if (!Number.isFinite(ms)) throw new InvalidQuantity("timestamp", d);
  return Math.floor(ms / 1000);
}

export function fromEpochSeconds(s: number): Date {
  return new Date(s * 1000);
}
