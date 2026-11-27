// Entitlement + trial contract. Every function runs in ONE transaction that locks the
// customer row, writes append-only ledger / history rows, and finishes with
// syncTrialStatus(), so counters, ledger and customers.trial_status move together or not
// at all. This is the persistence contract. The P2-DEV-05 usage engine (src/engine/: merging
// overlapping device sessions, carrying overflow into the next entitlement, validity sweeps,
// interruption handling) builds on the *Tx forms and maybeIssueLaterTrial exported here.
// recordUsage below is kept unchanged as the P2-DEV-02 single-entitlement contract call.
import type { Db, Queryable } from "./client.ts";
import { ContractError, lockCustomer } from "./common.ts";
import { assertTransition, deriveTrialStatus, type TrialFacts } from "./trial-state.ts";
import type { Entitlement, RegisteredDevice, TrialCycle, TrialIssueReason, TrialStatus } from "./types.ts";

export const TRIAL_ALLOWANCE_SECONDS = 3600;

// ---- trial status ----------------------------------------------------------------------

export async function loadTrialFacts(tx: Queryable, customerId: string): Promise<TrialFacts> {
  const [row] = await tx.query<{ active_paid: number; cycles: number }>(
    `SELECT (SELECT count(*) FROM entitlements
              WHERE customer_id = $1 AND source_type = 'paid' AND status = 'active') AS active_paid,
            (SELECT count(*) FROM trial_cycles WHERE customer_id = $1) AS cycles`, [customerId]);
  const [open] = await tx.query<Pick<TrialCycle, "status" | "cycle_number">>(
    `SELECT status, cycle_number FROM trial_cycles
      WHERE customer_id = $1 AND status IN ('eligible', 'active')`, [customerId]);
  return {
    activePaidCount: row.active_paid,
    trialCycleCount: row.cycles,
    openTrial: open ? { status: open.status as "eligible" | "active", cycleNumber: open.cycle_number } : null,
  };
}

/** Derives the status from facts, checks the edge is allowed, and persists it. */
export async function syncTrialStatus(tx: Queryable, customerId: string): Promise<TrialStatus> {
  const customer = await lockCustomer(tx, customerId);
  const facts = await loadTrialFacts(tx, customerId);
  const next = deriveTrialStatus(facts);
  assertTransition(customer.trial_status, next);
  if (next !== customer.trial_status || facts.trialCycleCount !== customer.trial_cycle_count) {
    await tx.query("UPDATE customers SET trial_status = $2, trial_cycle_count = $3 WHERE id = $1",
      [customerId, next, facts.trialCycleCount]);
  }
  return next;
}

// ---- trial cycles ----------------------------------------------------------------------

async function issueTrial(
  tx: Queryable, customerId: string, reason: TrialIssueReason, triggeringEntitlementId: string | null,
): Promise<TrialCycle> {
  const [{ n }] = await tx.query<{ n: number }>(
    "SELECT count(*) AS n FROM trial_cycles WHERE customer_id = $1", [customerId]);
  const [cycle] = await tx.query<TrialCycle>(
    `INSERT INTO trial_cycles (customer_id, cycle_number, issued_reason, triggering_entitlement_id)
     VALUES ($1, $2, $3, $4) RETURNING *`, [customerId, n + 1, reason, triggeringEntitlementId]);
  await tx.query(
    `INSERT INTO trial_history (trial_cycle_id, customer_id, event_type, remaining_seconds, details)
     VALUES ($1, $2, 'issued', $3, $4)`,
    [cycle.id, customerId, cycle.allowance_seconds, { reason }]);
  return cycle;
}

async function startTrial(tx: Queryable, cycle: TrialCycle): Promise<Entitlement> {
  await tx.query("UPDATE trial_cycles SET status = 'active', started_at = now() WHERE id = $1", [cycle.id]);
  const [ent] = await tx.query<Entitlement>(
    `INSERT INTO entitlements (customer_id, source_type, trial_cycle_id, time_allowance_seconds)
     VALUES ($1, 'trial', $2, $3) RETURNING *`, [cycle.customer_id, cycle.id, cycle.allowance_seconds]);
  await tx.query(
    `INSERT INTO entitlement_ledger (entitlement_id, customer_id, entry_type, time_seconds_delta, idempotency_key, note)
     VALUES ($1, $2, 'credit', $3, $4, $5)`,
    [ent.id, cycle.customer_id, cycle.allowance_seconds, `credit:trial:${cycle.id}`,
      `trial cycle ${cycle.cycle_number} (${cycle.issued_reason})`]);
  await tx.query(
    `INSERT INTO trial_history (trial_cycle_id, customer_id, event_type, remaining_seconds)
     VALUES ($1, $2, 'started', $3)`, [cycle.id, cycle.customer_id, cycle.allowance_seconds - cycle.used_seconds]);
  return ent;
}

/**
 * A later trial is created ONLY here: when a paid entitlement has just been exhausted by
 * usage, no other paid allowance is still active (D4), no trial is already open (D6: a kept
 * trial is not duplicated) and the first trial has already been issued.
 */
export async function maybeIssueLaterTrial(tx: Queryable, exhausted: Entitlement): Promise<TrialCycle | null> {
  const facts = await loadTrialFacts(tx, exhausted.customer_id);
  if (facts.activePaidCount > 0 || facts.openTrial || facts.trialCycleCount === 0) return null;
  return issueTrial(tx, exhausted.customer_id, "paid_allowance_exhausted", exhausted.id);
}

// ---- connection ------------------------------------------------------------------------

export interface ConnectResult {
  trialStatus: TrialStatus;
  /** Contract signal for the later RADIUS job; nothing here authorises a live network. */
  accessAllowed: boolean;
  startedTrialCycle: number | null;
}

/**
 * A registered device has authenticated. Issues + starts the first trial on the first
 * verified connection, starts an eligible later trial, or does nothing (paid / blocked).
 */
export function connectDevice(db: Db, input: { customerId: string; deviceId: string }): Promise<ConnectResult> {
  return db.transaction((tx) => connectDeviceTx(tx, input));
}

/** In-transaction form of connectDevice (used by the P2-DEV-05 engine's session start). */
export async function connectDeviceTx(tx: Queryable, input: { customerId: string; deviceId: string }): Promise<ConnectResult> {
  const customer = await lockCustomer(tx, input.customerId);
  const [device] = await tx.query<RegisteredDevice>(
    "SELECT * FROM registered_devices WHERE id = $1 AND customer_id = $2 AND status = 'active'",
    [input.deviceId, customer.id]);
  if (!device) throw new ContractError("device_not_found", `active device ${input.deviceId} not registered to customer`);
  await tx.query(
    `INSERT INTO device_events (customer_id, device_id, event_type, observed_mac)
     VALUES ($1, $2, 'authenticated', $3)`, [customer.id, device.id, device.mac_address]);

  const facts = await loadTrialFacts(tx, customer.id);
  let started: TrialCycle | null = null;
  if (facts.activePaidCount === 0 && !facts.openTrial && facts.trialCycleCount === 0) {
    started = await issueTrial(tx, customer.id, "first_registration", null);
  } else if (facts.activePaidCount === 0 && facts.openTrial?.status === "eligible") {
    [started] = await tx.query<TrialCycle>(
      "SELECT * FROM trial_cycles WHERE customer_id = $1 AND status = 'eligible'", [customer.id]);
  }
  if (started) await startTrial(tx, started);

  const trialStatus = await syncTrialStatus(tx, customer.id);
  return {
    trialStatus,
    accessAllowed: trialStatus === "paid_access" || trialStatus === "free_trial",
    startedTrialCycle: started?.cycle_number ?? null,
  };
}

// ---- usage -----------------------------------------------------------------------------

export type UsageResult =
  | { status: "duplicate" }
  | { status: "no_active_entitlement"; trialStatus: TrialStatus }
  | {
      status: "debited";
      entitlementId: string;
      timeDebited: number;
      dataDebited: number;
      exhausted: boolean;
      laterTrialIssued: boolean;
      trialStatus: TrialStatus;
    };

/**
 * Debits account-level usage (already de-duplicated across both devices) from the active
 * entitlement: paid first, earliest expiry first (D4), then the trial. Idempotent per key.
 * Usage beyond the remaining allowance is not carried over here (P2-DEV-05).
 */
export function recordUsage(
  db: Db,
  input: { customerId: string; idempotencyKey: string; connectedSeconds: number; dataBytes: number; at?: Date },
): Promise<UsageResult> {
  return db.transaction(async (tx): Promise<UsageResult> => {
    await lockCustomer(tx, input.customerId);
    const [seen] = await tx.query(
      "SELECT 1 FROM entitlement_ledger WHERE idempotency_key IN ($1, $2)",
      [`${input.idempotencyKey}:time`, `${input.idempotencyKey}:data`]);
    if (seen) return { status: "duplicate" };

    const [ent] = await tx.query<Entitlement>(
      `SELECT * FROM entitlements
        WHERE customer_id = $1 AND status = 'active' AND (valid_until IS NULL OR valid_until > $2)
        ORDER BY (source_type = 'trial'), valid_until NULLS LAST, activated_at
        LIMIT 1 FOR UPDATE`, [input.customerId, input.at ?? new Date()]);
    if (!ent) return { status: "no_active_entitlement", trialStatus: await syncTrialStatus(tx, input.customerId) };

    const timeLeft = ent.time_allowance_seconds === null ? null : ent.time_allowance_seconds - ent.time_used_seconds;
    const dataLeft = ent.data_allowance_bytes === null ? null : ent.data_allowance_bytes - ent.data_used_bytes;
    const timeDebited = timeLeft === null ? 0 : Math.min(Math.max(input.connectedSeconds, 0), timeLeft);
    const dataDebited = dataLeft === null ? 0 : Math.min(Math.max(input.dataBytes, 0), dataLeft);
    const endedReason = timeLeft !== null && timeLeft - timeDebited === 0 ? "time_exhausted"
      : dataLeft !== null && dataLeft - dataDebited === 0 ? "data_exhausted" : null;

    if (timeDebited > 0) {
      await tx.query(
        `INSERT INTO entitlement_ledger (entitlement_id, customer_id, entry_type, time_seconds_delta, idempotency_key)
         VALUES ($1, $2, 'debit_time', $3, $4)`,
        [ent.id, ent.customer_id, -timeDebited, `${input.idempotencyKey}:time`]);
    }
    if (dataDebited > 0) {
      await tx.query(
        `INSERT INTO entitlement_ledger (entitlement_id, customer_id, entry_type, data_bytes_delta, idempotency_key)
         VALUES ($1, $2, 'debit_data', $3, $4)`,
        [ent.id, ent.customer_id, -dataDebited, `${input.idempotencyKey}:data`]);
    }
    await tx.query(
      `UPDATE entitlements
          SET time_used_seconds = time_used_seconds + $2, data_used_bytes = data_used_bytes + $3,
              status = CASE WHEN $4::text IS NULL THEN status ELSE 'exhausted' END,
              ended_at = CASE WHEN $4::text IS NULL THEN ended_at ELSE now() END,
              ended_reason = $4::text
        WHERE id = $1`, [ent.id, timeDebited, dataDebited, endedReason]);

    if (ent.source_type === "trial") {
      const [cycle] = await tx.query<TrialCycle>(
        `UPDATE trial_cycles
            SET used_seconds = used_seconds + $2,
                status = CASE WHEN $3::boolean THEN 'exhausted' ELSE status END,
                exhausted_at = CASE WHEN $3::boolean THEN now() ELSE exhausted_at END
          WHERE id = $1 RETURNING *`, [ent.trial_cycle_id, timeDebited, endedReason !== null]);
      const remaining = cycle.allowance_seconds - cycle.used_seconds;
      await tx.query(
        `INSERT INTO trial_history (trial_cycle_id, customer_id, event_type, seconds_delta, remaining_seconds)
         VALUES ($1, $2, 'usage_recorded', $3, $4)`, [cycle.id, cycle.customer_id, -timeDebited, remaining]);
      if (endedReason) {
        await tx.query(
          `INSERT INTO trial_history (trial_cycle_id, customer_id, event_type, remaining_seconds)
           VALUES ($1, $2, 'exhausted', 0)`, [cycle.id, cycle.customer_id]);
      }
    }

    let laterTrialIssued = false;
    if (ent.source_type === "paid" && endedReason) {
      const [exhausted] = await tx.query<Entitlement>("SELECT * FROM entitlements WHERE id = $1", [ent.id]);
      laterTrialIssued = (await maybeIssueLaterTrial(tx, exhausted)) !== null;
    }

    return {
      status: "debited",
      entitlementId: ent.id,
      timeDebited,
      dataDebited,
      exhausted: endedReason !== null,
      laterTrialIssued,
      trialStatus: await syncTrialStatus(tx, ent.customer_id),
    };
  });
}

// ---- validity --------------------------------------------------------------------------

/** Ends a paid entitlement whose validity window has passed. D7: this never creates a trial. */
export function expireEntitlement(db: Db, input: { entitlementId: string; at?: Date }): Promise<TrialStatus> {
  return db.transaction((tx) => expireEntitlementTx(tx, input));
}

/**
 * In-transaction form of expireEntitlement (used by the P2-DEV-05 validity sweep).
 * Lock order is customer row FIRST, then the entitlement row, the same order as ticks,
 * payments and reversals, so concurrent callers cannot deadlock.
 */
export async function expireEntitlementTx(tx: Queryable, input: { entitlementId: string; at?: Date }): Promise<TrialStatus> {
  const at = input.at ?? new Date();
  const notExpirable = () =>
    new ContractError("entitlement_not_expirable", `entitlement ${input.entitlementId} is not an active paid entitlement past its validity`);
  const [owner] = await tx.query<Pick<Entitlement, "customer_id">>(
    "SELECT customer_id FROM entitlements WHERE id = $1", [input.entitlementId]);
  if (!owner) throw notExpirable();
  await lockCustomer(tx, owner.customer_id);
  const [ent] = await tx.query<Entitlement>(
    "SELECT * FROM entitlements WHERE id = $1 FOR UPDATE", [input.entitlementId]);
  if (!ent || ent.source_type !== "paid" || ent.status !== "active" || !ent.valid_until || ent.valid_until > at) {
    throw notExpirable();
  }
  await tx.query(
    `UPDATE entitlements SET status = 'expired', ended_at = now(), ended_reason = 'validity_expired' WHERE id = $1`,
    [ent.id]);
  await tx.query(
    `INSERT INTO entitlement_ledger
       (entitlement_id, customer_id, entry_type, time_seconds_delta, data_bytes_delta, idempotency_key, note)
     VALUES ($1, $2, 'expiry', $3, $4, $5, 'validity window ended')`,
    [ent.id, ent.customer_id,
      ent.time_allowance_seconds === null ? 0 : -(ent.time_allowance_seconds - ent.time_used_seconds),
      ent.data_allowance_bytes === null ? 0 : -(ent.data_allowance_bytes - ent.data_used_bytes),
      `expiry:${ent.id}`]);
  return syncTrialStatus(tx, ent.customer_id);
}

/** Read model used by tests and, later, the dashboard. */
export async function getAccountState(db: Db, customerId: string) {
  const [customer] = await db.query<{ trial_status: TrialStatus; trial_cycle_count: number }>(
    "SELECT trial_status, trial_cycle_count FROM customers WHERE id = $1", [customerId]);
  const entitlements = await db.query<Entitlement>(
    "SELECT * FROM entitlements WHERE customer_id = $1 ORDER BY created_at, id", [customerId]);
  const trials = await db.query<TrialCycle>(
    "SELECT * FROM trial_cycles WHERE customer_id = $1 ORDER BY cycle_number", [customerId]);
  return { ...customer, entitlements, trials };
}
