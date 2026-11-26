// Read model for the portal's trial-eligibility panel, derived from the P2-DEV-02 contract
// (customers.trial_status + trial_cycles). Read-only: nothing here starts a trial or
// authorises network access. The first trial starts on the first verified CONNECTION
// (connectDevice, wired to RADIUS in a later job), not on registration.
//
// All customer-facing strings are DRAFT PLACEHOLDER copy until Bola's portal copy is signed off.
import type { Db } from "../db/client.ts";
import { getAccountState, TRIAL_ALLOWANCE_SECONDS } from "../db/entitlements.ts";
import type { TrialStatus } from "../db/types.ts";

export interface CustomerTrialState {
  status: TrialStatus;
  trialCycleCount: number;
  trialAllowanceMinutes: number;
  /** A trial is owed or open and can be used (new_customer, trial_eligible, free_trial). */
  eligible: boolean;
  /** Minutes left on an open (eligible or active) trial cycle; 60 for the owed first trial. */
  trialMinutesRemaining: number | null;
  headline: string;
  detail: string;
  /** Always false in P2-DEV-03: no live internet authorisation exists yet. */
  liveAccessEnabled: false;
  copyStatus: "draft_placeholder";
}

export async function getCustomerTrialState(db: Db, customerId: string): Promise<CustomerTrialState> {
  const state = await getAccountState(db, customerId);
  if (!state.trial_status) throw new Error(`customer ${customerId} not found`);
  const minutes = TRIAL_ALLOWANCE_SECONDS / 60;
  const open = state.trials.find((t) => t.status === "eligible" || t.status === "active");
  const openRemaining = open ? Math.floor((open.allowance_seconds - open.used_seconds) / 60) : null;
  const base = {
    status: state.trial_status,
    trialCycleCount: state.trial_cycle_count,
    trialAllowanceMinutes: minutes,
    liveAccessEnabled: false as const,
    copyStatus: "draft_placeholder" as const,
  };
  switch (state.trial_status) {
    case "new_customer":
      return { ...base, eligible: true, trialMinutesRemaining: minutes,
        headline: `Eligible for your first ${minutes}-minute free trial`,
        detail: `Your one-time ${minutes}-minute trial starts the first time a registered device connects. It does not reset daily.` };
    case "trial_eligible":
      return { ...base, eligible: true, trialMinutesRemaining: openRemaining ?? minutes,
        headline: `Another ${minutes}-minute trial is available`,
        detail: "Your paid allowance ran out, so a new trial cycle is waiting for your next connection." };
    case "free_trial":
      return { ...base, eligible: true, trialMinutesRemaining: openRemaining,
        headline: "Free trial in progress",
        detail: `${openRemaining ?? 0} trial minutes remain. Unused minutes are kept when you disconnect.` };
    case "paid_access":
      return { ...base, eligible: false, trialMinutesRemaining: openRemaining,
        headline: "Paid access active", detail: "You have an active paid allowance." };
    case "payment_required":
      return { ...base, eligible: false, trialMinutesRemaining: null,
        headline: "Trial used: a package is needed",
        detail: "Your free trial has been used. Choose a package to continue (packages arrive in a later build)." };
  }
}
