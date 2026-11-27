// Engine options: the server clock and the accounting tolerances.
//
// Real calls use the defaults: the server's wall clock, a 300 s clock-skew tolerance for
// timestamps ahead of the server, an Acct-Start lag tolerance equal to the clock-skew
// tolerance for Start timestamps behind the server, and a 1 h cap on an outage window that
// has no recorded restore. Every engine entry point also accepts per-call options, and
// `configureEngine` changes the process-wide defaults (it returns a function that restores
// the previous defaults) so deterministic tests and walkthroughs can run on a synthetic
// timeline.
import { assertCount } from "./units.ts";

export interface EngineOptions {
  /** Server clock. Default: the wall clock (`new Date()`). */
  now?: () => Date;
  /** Accounting timestamps later than server now + this are rejected. Default 300 s. */
  maxClockSkewSeconds?: number;
  /**
   * An Acct-Start timestamped earlier than server now - this is rejected (a router clock
   * reset after a power cut, or a long-delayed Start), so a session can never begin in the
   * past and have the whole gap charged by its first interim. Default: the same value as
   * maxClockSkewSeconds (300 s unless that is changed).
   */
  maxStartLagSeconds?: number;
  /**
   * A service-interrupting WAN window with no recorded restore stops excluding connected time
   * this many seconds after it started, so a forgotten restore can never make usage free
   * indefinitely. Default 3,600 s.
   */
  maxOpenInterruptionSeconds?: number;
}

export type ResolvedEngineOptions = Required<EngineOptions>;

export const ENGINE_DEFAULTS: Readonly<Omit<ResolvedEngineOptions, "maxStartLagSeconds">> = Object.freeze({
  now: () => new Date(),
  maxClockSkewSeconds: 300,
  maxOpenInterruptionSeconds: 3_600,
});

let current: EngineOptions = { ...ENGINE_DEFAULTS };

function resolve(o: EngineOptions): ResolvedEngineOptions {
  const r: ResolvedEngineOptions = {
    now: o.now ?? ENGINE_DEFAULTS.now,
    maxClockSkewSeconds: o.maxClockSkewSeconds ?? ENGINE_DEFAULTS.maxClockSkewSeconds,
    maxStartLagSeconds: o.maxStartLagSeconds ?? o.maxClockSkewSeconds ?? ENGINE_DEFAULTS.maxClockSkewSeconds,
    maxOpenInterruptionSeconds: o.maxOpenInterruptionSeconds ?? ENGINE_DEFAULTS.maxOpenInterruptionSeconds,
  };
  assertCount("maxClockSkewSeconds", r.maxClockSkewSeconds);
  assertCount("maxStartLagSeconds", r.maxStartLagSeconds);
  assertCount("maxOpenInterruptionSeconds", r.maxOpenInterruptionSeconds);
  return r;
}

/** Changes the process-wide defaults. Returns a function that restores the previous ones. */
export function configureEngine(options: EngineOptions): () => void {
  const previous = current;
  const next = { ...current, ...options };
  resolve(next); // validate before applying
  current = next;
  return () => { current = previous; };
}

export function resolveEngineOptions(options: EngineOptions = {}): ResolvedEngineOptions {
  return resolve({ ...current, ...options });
}
