// Deterministic trial / entitlement state contract (pure, no I/O).
//
// customers.trial_status is never set by hand: after every change the contract derives
// it from persisted facts (deriveTrialStatus) and refuses the write unless the move is an
// allowed edge (assertTransition). The spec diagram's edges are marked "spec"; the rest are
// the documented defaults for open decisions D4, D6 and D7 (docs/SCHEMA-P2-DEV-02.md).
import type { TrialCycleStatus, TrialStatus } from "./types.ts";

export interface TrialFacts {
  /** Active (not exhausted / expired / revoked) PAID entitlements. */
  activePaidCount: number;
  /** The customer's single open trial cycle (eligible or active), if any. */
  openTrial: { status: Exclude<TrialCycleStatus, "exhausted">; cycleNumber: number } | null;
  /** Trial cycles ever issued (customers.trial_cycle_count). */
  trialCycleCount: number;
}

export function deriveTrialStatus(f: TrialFacts): TrialStatus {
  if (f.activePaidCount > 0) return "paid_access";
  if (f.openTrial?.status === "active") return "free_trial";
  if (f.openTrial?.status === "eligible") return "trial_eligible";
  if (f.trialCycleCount === 0) return "new_customer";
  return "payment_required";
}

export type EdgeSource = "spec" | "D4" | "D6" | "D7" | "default";

export interface TrialEdge {
  from: TrialStatus;
  to: TrialStatus;
  trigger: string;
  source: EdgeSource;
}

export const TRIAL_EDGES: readonly TrialEdge[] = [
  { from: "new_customer", to: "free_trial", trigger: "first verified connection (trial cycle 1 issued + started)", source: "spec" },
  { from: "free_trial", to: "payment_required", trigger: "60 trial minutes exhausted", source: "spec" },
  { from: "payment_required", to: "paid_access", trigger: "server-verified successful payment", source: "spec" },
  { from: "paid_access", to: "trial_eligible", trigger: "last active paid allowance exhausted (time/data)", source: "spec" },
  { from: "trial_eligible", to: "free_trial", trigger: "customer connects; next trial cycle starts", source: "spec" },
  { from: "paid_access", to: "paid_access", trigger: "another verified payment while paid (stacked, used FIFO by expiry)", source: "D4" },
  { from: "trial_eligible", to: "paid_access", trigger: "pays before using the trial (trial is kept, not forfeited)", source: "D6" },
  { from: "free_trial", to: "paid_access", trigger: "pays during a trial (remaining trial minutes are kept)", source: "D6" },
  { from: "paid_access", to: "free_trial", trigger: "paid exhausted while a kept trial is mid-way; it resumes", source: "D6" },
  { from: "paid_access", to: "payment_required", trigger: "paid ended by validity expiry or reversal (no trial)", source: "D7" },
  { from: "new_customer", to: "paid_access", trigger: "pays before first connection (first trial is still owed)", source: "default" },
  { from: "paid_access", to: "new_customer", trigger: "paid ended before the owed first trial was used", source: "default" },
];

export class IllegalTrialTransition extends Error {
  readonly from: TrialStatus;
  readonly to: TrialStatus;
  constructor(from: TrialStatus, to: TrialStatus) {
    super(`illegal trial-state transition ${from} -> ${to}`);
    this.name = "IllegalTrialTransition";
    this.from = from;
    this.to = to;
  }
}

export function isAllowedTransition(from: TrialStatus, to: TrialStatus): boolean {
  return from === to || TRIAL_EDGES.some((e) => e.from === from && e.to === to);
}

export function assertTransition(from: TrialStatus, to: TrialStatus): void {
  if (!isAllowedTransition(from, to)) throw new IllegalTrialTransition(from, to);
}
