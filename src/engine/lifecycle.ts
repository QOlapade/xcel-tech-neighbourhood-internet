// Pure customer lifecycle (trial + entitlement) state machine for P2-DEV-05.
//
// This is a finer-grained VIEW over the persisted facts behind customers.trial_status
// (src/db/trial-state.ts, which stays the persisted contract and its CHECK constraint is
// unchanged). It separates the first trial from later ("post-paid") trials so the engine,
// tests and dashboard can name every stage of the spec's lifecycle:
//
//   new_customer --first verified connection--> trial_active --60 min used--> trial_exhausted
//   trial_exhausted --verified payment--> paid_active
//   paid_active --LAST paid allowance exhausted by usage--> post_paid_trial_eligible
//   post_paid_trial_eligible --connect--> post_paid_trial_active --60 min used--> post_paid_trial_exhausted
//   post_paid_trial_exhausted --verified payment--> paid_active  (and the cycle repeats)
//
// Defaults: D4 stacking (paid_active -> paid_active), D6 a kept trial resumes after paid,
// D7 validity expiry / reversal never earns a trial, "default" = pays before first connection.
import type { TrialFacts } from "../db/trial-state.ts";
import type { TrialStatus } from "../db/types.ts";

export type LifecyclePhase =
  | "new_customer"
  | "trial_active"
  | "trial_exhausted"
  | "paid_active"
  | "post_paid_trial_eligible"
  | "post_paid_trial_active"
  | "post_paid_trial_exhausted";

export const LIFECYCLE_PHASES: readonly LifecyclePhase[] = [
  "new_customer", "trial_active", "trial_exhausted", "paid_active",
  "post_paid_trial_eligible", "post_paid_trial_active", "post_paid_trial_exhausted",
];

export interface LifecycleFacts extends TrialFacts {
  /** Highest trial cycle number ever issued (null if none). */
  lastCycleNumber: number | null;
}

export function deriveLifecyclePhase(f: LifecycleFacts): LifecyclePhase {
  if (f.activePaidCount > 0) return "paid_active";
  if (f.openTrial?.status === "active") return f.openTrial.cycleNumber === 1 ? "trial_active" : "post_paid_trial_active";
  if (f.openTrial?.status === "eligible") return f.openTrial.cycleNumber === 1 ? "new_customer" : "post_paid_trial_eligible";
  if (f.trialCycleCount === 0 || f.lastCycleNumber === null) return "new_customer";
  return f.lastCycleNumber === 1 ? "trial_exhausted" : "post_paid_trial_exhausted";
}

/** The persisted customers.trial_status that corresponds to each phase. */
export const PHASE_TO_TRIAL_STATUS: Readonly<Record<LifecyclePhase, TrialStatus>> = {
  new_customer: "new_customer",
  trial_active: "free_trial",
  trial_exhausted: "payment_required",
  paid_active: "paid_access",
  post_paid_trial_eligible: "trial_eligible",
  post_paid_trial_active: "free_trial",
  post_paid_trial_exhausted: "payment_required",
};

/** Access while connected: only an active paid grant or an active trial carries traffic. */
export function phaseAllowsTraffic(p: LifecyclePhase): boolean {
  return p === "paid_active" || p === "trial_active" || p === "post_paid_trial_active";
}

/** What a device authentication does in each phase. */
export function connectOutcome(p: LifecyclePhase): "allowed" | "starts_trial" | "payment_required" {
  if (phaseAllowsTraffic(p)) return "allowed";
  if (p === "new_customer" || p === "post_paid_trial_eligible") return "starts_trial";
  return "payment_required";
}

export type LifecycleEdgeSource = "spec" | "D4" | "D6" | "D7" | "default";
export interface LifecycleEdge {
  from: LifecyclePhase;
  to: LifecyclePhase;
  trigger: string;
  source: LifecycleEdgeSource;
}

export const LIFECYCLE_EDGES: readonly LifecycleEdge[] = [
  { from: "new_customer", to: "trial_active", trigger: "first registration + first device authentication", source: "spec" },
  { from: "trial_active", to: "trial_exhausted", trigger: "60 trial minutes used", source: "spec" },
  { from: "trial_exhausted", to: "paid_active", trigger: "server-verified payment", source: "spec" },
  { from: "paid_active", to: "post_paid_trial_eligible", trigger: "last paid allowance exhausted by usage", source: "spec" },
  { from: "post_paid_trial_eligible", to: "post_paid_trial_active", trigger: "device connects; later trial starts", source: "spec" },
  { from: "post_paid_trial_active", to: "post_paid_trial_exhausted", trigger: "later trial's 60 minutes used", source: "spec" },
  { from: "post_paid_trial_exhausted", to: "paid_active", trigger: "server-verified payment", source: "spec" },
  { from: "paid_active", to: "paid_active", trigger: "stacked payment / one of several paid grants ends", source: "D4" },
  { from: "trial_active", to: "paid_active", trigger: "pays during the first trial (remaining trial kept)", source: "D6" },
  { from: "post_paid_trial_eligible", to: "paid_active", trigger: "pays before using the earned trial (trial kept)", source: "D6" },
  { from: "post_paid_trial_active", to: "paid_active", trigger: "pays during a later trial (remaining trial kept)", source: "D6" },
  { from: "paid_active", to: "trial_active", trigger: "paid ended; kept first trial resumes", source: "D6" },
  { from: "paid_active", to: "post_paid_trial_active", trigger: "paid ended; kept later trial resumes", source: "D6" },
  { from: "paid_active", to: "trial_exhausted", trigger: "paid ended by validity expiry or reversal (no trial earned)", source: "D7" },
  { from: "paid_active", to: "post_paid_trial_exhausted", trigger: "paid ended by validity expiry or reversal (no trial earned)", source: "D7" },
  { from: "new_customer", to: "paid_active", trigger: "pays before the first connection (first trial still owed)", source: "default" },
  { from: "paid_active", to: "new_customer", trigger: "paid ended before the owed first trial was used", source: "default" },
];

export class IllegalLifecycleTransition extends Error {
  readonly from: LifecyclePhase;
  readonly to: LifecyclePhase;
  constructor(from: LifecyclePhase, to: LifecyclePhase) {
    super(`illegal lifecycle transition ${from} -> ${to}`);
    this.name = "IllegalLifecycleTransition";
    this.from = from;
    this.to = to;
  }
}

export function isAllowedLifecycleTransition(from: LifecyclePhase, to: LifecyclePhase): boolean {
  return from === to || LIFECYCLE_EDGES.some((e) => e.from === from && e.to === to);
}

export function assertLifecycleTransition(from: LifecyclePhase, to: LifecyclePhase): void {
  if (!isAllowedLifecycleTransition(from, to)) throw new IllegalLifecycleTransition(from, to);
}
