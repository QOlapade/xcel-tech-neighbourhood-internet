// Engine options: the server clock and the accounting tolerances.
//
// Real calls use the defaults (the server's wall clock, 300 s clock-skew tolerance, 1 h cap
// on an outage window that has no recorded restore). Every engine entry point also accepts
// per-call options, and `configureEngine` changes the process-wide defaults (it returns a
// function that restores the previous defaults) so deterministic tests and walkthroughs can
// run on a synthetic timeline.
import { assertCount } from "./units.ts";

export interface EngineOptions {
  /** Server clock. Default: the wall clock (`new Date()`). */
  now?: () => Date;
  /** Accounting timestamps later than server now + this are rejected. Default 300 s. */
  maxClockSkewSeconds?: number;
  /**
   * A service-interrupting WAN window with no recorded restore stops excluding connected time
   * this many seconds after it started, so a forgotten restore can never make usage free
   * indefinitely. Default 3,600 s.
   */
  maxOpenInterruptionSeconds?: number;
}

export type ResolvedEngineOptions = Required<EngineOptions>;

export const ENGINE_DEFAULTS: ResolvedEngineOptions = Object.freeze({
  now: () => new Date(),
  maxClockSkewSeconds: 300,
  maxOpenInterruptionSeconds: 3_600,
});

let current: ResolvedEngineOptions = { ...ENGINE_DEFAULTS };

function validated(o: ResolvedEngineOptions): ResolvedEngineOptions {
  assertCount("maxClockSkewSeconds", o.maxClockSkewSeconds);
  assertCount("maxOpenInterruptionSeconds", o.maxOpenInterruptionSeconds);
  return o;
}

/** Changes the process-wide defaults. Returns a function that restores the previous ones. */
export function configureEngine(options: EngineOptions): () => void {
  const previous = current;
  current = validated({ ...current, ...options });
  return () => { current = previous; };
}

export function resolveEngineOptions(options: EngineOptions = {}): ResolvedEngineOptions {
  return validated({ ...current, ...options });
}
