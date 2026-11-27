// P2-DEV-05 billing and trial entitlement engine (transactional, deterministic).
//
// Every function runs in ONE database transaction that first locks the customer row
// (SELECT ... FOR UPDATE), so two devices, a retried accounting packet and a validity sweep
// for the same account are serialised and cannot double-debit or double-credit. All
// arithmetic is integer seconds and decimal bytes (D8); the allocation and interval maths
// are the pure functions in allocation.ts and intervals.ts.
//
// Accounting model (local engine; FreeRADIUS / Omada wiring is P2-DEV-08):
//   * startDeviceSession    - a registered device authenticates. Starts the first trial (or an
//                             earned later trial) via the P2-DEV-02 contract and opens a
//                             radius_sessions row. Refused when the account has no access.
//   * recordAccountingTick  - an Interim-Update / Stop for one device session, with the
//                             session's cumulative octet counters. The device interval since
//                             the session's last tick is charged ONLY for seconds no other
//                             accounted interval of the account already covers and that are
//                             not inside a recorded service interruption (account time counted
//                             once while >= 1 device is connected). Data is the octet delta,
//                             summed into the one shared balance. Idempotent: a repeated or
//                             older tick is a no-op; the usage_records unique key is the backstop.
//                             An older Stop closes the session at its watermark; a timestamp
//                             beyond server now + maxClockSkewSeconds is rejected and audited.
//                             Intervals are split at grant validity boundaries (D7).
//   * recordSessionInterruption - an abrupt end (WAN outage, NAS lost the session). The
//                             session closes at its LAST ACCOUNTED point, so nothing after it is
//                             charged, and late packets for the closed session are ignored.
//   * recordWanInterruption / recordWanRestored - a recorded upstream outage window
//                             (network_events). Seconds inside a service-interrupting window are
//                             never charged. A failover that keeps service up is logged only.
//   * evaluateExpiries      - validity sweep. Ends paid grants whose validity has passed
//                             without creating trial eligibility (D7); other balances untouched.
//   * getAccountBalance     - read model (phase, ordered grants, remaining balances).
// Payments are credited by ingestPaymentWebhook (src/db/payments.ts): one verified payment
// activates exactly its own package and never a trial; reversals revoke without a trial (D7).
import type { Db, Queryable } from "../db/client.ts";
import { ContractError, lockCustomer, writeAudit } from "../db/common.ts";
import {
  connectDeviceTx, expireEntitlementTx, loadTrialFacts, maybeIssueLaterTrial, syncTrialStatus,
} from "../db/entitlements.ts";
import type {
  Entitlement, Json, NetworkEvent, RadiusSession, RadiusUser, TrialCycle, TrialStatus, UsageRecord,
} from "../db/types.ts";
import { allocateUsage, orderGrants, type GrantBalance, type GrantDebit } from "./allocation.ts";
import { newlyCoveredSeconds, type Interval } from "./intervals.ts";
import {
  assertLifecycleTransition, deriveLifecyclePhase, phaseAllowsTraffic, type LifecyclePhase,
} from "./lifecycle.ts";
import { resolveEngineOptions, type EngineOptions, type ResolvedEngineOptions } from "./options.ts";
import { assertCount, fromEpochSeconds, toEpochSeconds } from "./units.ts";

// ---- lifecycle -------------------------------------------------------------------------

export async function loadLifecyclePhase(tx: Queryable, customerId: string): Promise<LifecyclePhase> {
  const facts = await loadTrialFacts(tx, customerId);
  const [row] = await tx.query<{ last: number | null }>(
    "SELECT max(cycle_number) AS last FROM trial_cycles WHERE customer_id = $1", [customerId]);
  return deriveLifecyclePhase({ ...facts, lastCycleNumber: row?.last ?? null });
}

/** syncTrialStatus (persisted contract) + the finer lifecycle edge check. */
async function settle(tx: Queryable, customerId: string, before: LifecyclePhase) {
  const trialStatus = await syncTrialStatus(tx, customerId);
  const phase = await loadLifecyclePhase(tx, customerId);
  assertLifecycleTransition(before, phase);
  return { trialStatus, phase, accessAllowed: phaseAllowsTraffic(phase) };
}

// ---- grants ----------------------------------------------------------------------------

function toBalance(e: Entitlement): GrantBalance {
  return {
    id: e.id,
    source: e.source_type,
    timeRemaining: e.time_allowance_seconds === null ? null : e.time_allowance_seconds - e.time_used_seconds,
    dataRemaining: e.data_allowance_bytes === null ? null : e.data_allowance_bytes - e.data_used_bytes,
    validUntil: e.valid_until === null ? null : toEpochSeconds(e.valid_until),
    activatedAt: toEpochSeconds(e.activated_at),
  };
}

/** Ends every active paid grant of the customer whose validity has passed at `at` (D7). */
async function expireDueTx(tx: Queryable, customerId: string, at: Date): Promise<string[]> {
  const due = await tx.query<{ id: string }>(
    `SELECT id FROM entitlements
      WHERE customer_id = $1 AND source_type = 'paid' AND status = 'active' AND valid_until <= $2
      ORDER BY valid_until, activated_at, id FOR UPDATE`, [customerId, at]);
  for (const { id } of due) await expireEntitlementTx(tx, { entitlementId: id, at });
  return due.map((d) => d.id);
}

async function applyDebit(tx: Queryable, ent: Entitlement, d: GrantDebit, usageRecordId: number, segment: number): Promise<void> {
  const keyBase = `usage:${usageRecordId}:${segment}:${ent.id}`;
  if (d.seconds > 0) {
    await tx.query(
      `INSERT INTO entitlement_ledger
         (entitlement_id, customer_id, entry_type, time_seconds_delta, usage_record_id, idempotency_key)
       VALUES ($1, $2, 'debit_time', $3, $4, $5)`, [ent.id, ent.customer_id, -d.seconds, usageRecordId, `${keyBase}:time`]);
  }
  if (d.bytes > 0) {
    await tx.query(
      `INSERT INTO entitlement_ledger
         (entitlement_id, customer_id, entry_type, data_bytes_delta, usage_record_id, idempotency_key)
       VALUES ($1, $2, 'debit_data', $3, $4, $5)`, [ent.id, ent.customer_id, -d.bytes, usageRecordId, `${keyBase}:data`]);
  }
  const endedReason = d.exhaustedBy === "time" ? "time_exhausted" : d.exhaustedBy === "data" ? "data_exhausted" : null;
  await tx.query(
    `UPDATE entitlements
        SET time_used_seconds = time_used_seconds + $2, data_used_bytes = data_used_bytes + $3,
            status = CASE WHEN $4::text IS NULL THEN status ELSE 'exhausted' END,
            ended_at = CASE WHEN $4::text IS NULL THEN ended_at ELSE now() END,
            ended_reason = $4::text
      WHERE id = $1`, [ent.id, d.seconds, d.bytes, endedReason]);

  if (ent.source_type === "trial") {
    const exhausted = endedReason !== null;
    const [cycle] = await tx.query<TrialCycle>(
      `UPDATE trial_cycles
          SET used_seconds = used_seconds + $2,
              status = CASE WHEN $3::boolean THEN 'exhausted' ELSE status END,
              exhausted_at = CASE WHEN $3::boolean THEN now() ELSE exhausted_at END
        WHERE id = $1 RETURNING *`, [ent.trial_cycle_id, d.seconds, exhausted]);
    await tx.query(
      `INSERT INTO trial_history (trial_cycle_id, customer_id, event_type, seconds_delta, remaining_seconds, details)
       VALUES ($1, $2, 'usage_recorded', $3, $4, $5)`,
      [cycle.id, cycle.customer_id, -d.seconds, cycle.allowance_seconds - cycle.used_seconds, { usage_record_id: usageRecordId }]);
    if (exhausted) {
      await tx.query(
        `INSERT INTO trial_history (trial_cycle_id, customer_id, event_type, remaining_seconds)
         VALUES ($1, $2, 'exhausted', 0)`, [cycle.id, cycle.customer_id]);
    }
  }
}

// ---- sessions --------------------------------------------------------------------------

export type StartSessionResult =
  | { ok: true; duplicate: boolean; session: RadiusSession; phase: LifecyclePhase; trialStatus: TrialStatus; startedTrialCycle: number | null }
  | {
      ok: false;
      reason: "payment_required" | "account_not_active" | "future_timestamp" | "past_start_timestamp";
      phase: LifecyclePhase;
      trialStatus: TrialStatus;
    };

/** True (and an audit_logs row is written) when a NAS timestamp is beyond server now + tolerance. */
async function rejectFutureTimestamp(
  tx: Queryable, o: ResolvedEngineOptions, at: Date, entity: { type: string; id: string | null }, details: Json,
): Promise<boolean> {
  const serverNow = o.now();
  if (toEpochSeconds(at) <= toEpochSeconds(serverNow) + o.maxClockSkewSeconds) return false;
  await writeAudit(tx, {
    actor_type: "radius", action: "accounting.future_timestamp_rejected", entity_type: entity.type, entity_id: entity.id,
    after_state: { ...details, reported_at: at.toISOString(), server_now: serverNow.toISOString(), max_clock_skew_seconds: o.maxClockSkewSeconds },
  });
  return true;
}

/** True (and an audit_logs row is written) when an Acct-Start is older than server now - maxStartLagSeconds. */
async function rejectPastStart(
  tx: Queryable, o: ResolvedEngineOptions, at: Date, deviceId: string, details: Json,
): Promise<boolean> {
  const serverNow = o.now();
  if (toEpochSeconds(at) >= toEpochSeconds(serverNow) - o.maxStartLagSeconds) return false;
  await writeAudit(tx, {
    actor_type: "radius", action: "accounting.past_start_timestamp_rejected", entity_type: "registered_devices", entity_id: deviceId,
    after_state: { ...details, reported_at: at.toISOString(), server_now: serverNow.toISOString(), max_start_lag_seconds: o.maxStartLagSeconds },
  });
  return true;
}

/**
 * A registered device authenticated and its accounting session starts at `at`.
 * Idempotent on acctUniqueId (a repeated Acct-Start returns the existing session). The start
 * time must lie within [server now - maxStartLagSeconds, server now + maxClockSkewSeconds]:
 * otherwise it is refused (`past_start_timestamp` / `future_timestamp`), audited, and NO
 * session is created and nothing else is written (no trial started, no device event), so the
 * balance is untouched and a later, correctly timed Acct-Start succeeds normally.
 * This is the only place a radius_sessions row is created; recordAccountingTick and
 * recordSessionInterruption only act on sessions that already passed this check.
 */
export function startDeviceSession(
  db: Db,
  input: { customerId: string; deviceId: string; acctSessionId: string; acctUniqueId?: string; at: Date },
  options?: EngineOptions,
): Promise<StartSessionResult> {
  const o = resolveEngineOptions(options);
  const acctUniqueId = input.acctUniqueId ?? `${input.deviceId}:${input.acctSessionId}`;
  return db.transaction(async (tx): Promise<StartSessionResult> => {
    const customer = await lockCustomer(tx, input.customerId);
    const [existing] = await tx.query<RadiusSession>("SELECT * FROM radius_sessions WHERE acct_unique_id = $1", [acctUniqueId]);
    if (existing) {
      if (existing.customer_id !== customer.id) throw new ContractError("session_not_found", "session belongs to another account");
      const phase = await loadLifecyclePhase(tx, customer.id);
      return { ok: true, duplicate: true, session: existing, phase, trialStatus: customer.trial_status, startedTrialCycle: null };
    }
    const before = await loadLifecyclePhase(tx, customer.id);
    if (await rejectFutureTimestamp(tx, o, input.at, { type: "registered_devices", id: input.deviceId },
      { packet: "start", acct_unique_id: acctUniqueId, customer_id: customer.id })) {
      return { ok: false, reason: "future_timestamp", phase: before, trialStatus: customer.trial_status };
    }
    if (await rejectPastStart(tx, o, input.at, input.deviceId,
      { packet: "start", acct_unique_id: acctUniqueId, customer_id: customer.id })) {
      return { ok: false, reason: "past_start_timestamp", phase: before, trialStatus: customer.trial_status };
    }
    if (customer.account_status !== "active") {
      return { ok: false, reason: "account_not_active", phase: before, trialStatus: customer.trial_status };
    }
    // Validity is evaluated before deciding access (an expired paid grant never authorises).
    await expireDueTx(tx, customer.id, input.at);
    const conn = await connectDeviceTx(tx, { customerId: customer.id, deviceId: input.deviceId });
    const { phase, trialStatus } = await settle(tx, customer.id, before);
    if (!conn.accessAllowed) return { ok: false, reason: "payment_required", phase, trialStatus };

    await tx.query(
      `INSERT INTO radius_users (customer_id, device_id, username)
       VALUES ($1, $2, $3) ON CONFLICT (device_id) DO NOTHING`, [customer.id, input.deviceId, `device-${input.deviceId}`]);
    const [ru] = await tx.query<RadiusUser>("SELECT * FROM radius_users WHERE device_id = $1", [input.deviceId]);
    const [session] = await tx.query<RadiusSession>(
      `INSERT INTO radius_sessions (acct_unique_id, acct_session_id, radius_user_id, customer_id, device_id, started_at, last_interim_at)
       VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING *`,
      [acctUniqueId, input.acctSessionId, ru.id, customer.id, input.deviceId, input.at]);
    return { ok: true, duplicate: false, session, phase, trialStatus, startedTrialCycle: conn.startedTrialCycle };
  });
}

interface TickBase { sessionId: string; phase: LifecyclePhase; trialStatus: TrialStatus }

export type TickResult =
  | (TickBase & { status: "duplicate" | "stale" | "session_closed" })
  /** A Stop older than the session's last accounted point: closed there, nothing charged. */
  | (TickBase & { status: "stale_stop_closed"; closedAt: Date })
  /**
   * Timestamp beyond server now + maxClockSkewSeconds: nothing charged, the watermark does not
   * move, an audit_logs row is written. A future-dated Stop still closes the session at its
   * last accounted point (sessionClosed: true) so it can never stay open indefinitely.
   */
  | (TickBase & { status: "rejected_future_timestamp"; sessionClosed: boolean; serverNow: Date })
  | (TickBase & {
      status: "applied";
      usageRecordId: number;
      /** Account seconds charged for this tick (after de-duplication and interruption windows). */
      accountSeconds: number;
      /** Device seconds in this tick's interval (before de-duplication). */
      deviceSeconds: number;
      dataBytes: number;
      /** In order. One tick may debit a grant more than once if it was split at a validity boundary. */
      debits: GrantDebit[];
      unbilledSeconds: number;
      unbilledBytes: number;
      expiredGrantIds: string[];
      laterTrialIssued: boolean;
      accessAllowed: boolean;
      /** True when the account can no longer carry traffic: the NAS must disconnect (P2-DEV-08). */
      disconnectRequired: boolean;
    });

export interface TickInput {
  acctUniqueId: string;
  kind: "interim" | "stop";
  at: Date;
  /** Cumulative session counters as reported by the NAS. */
  inputOctets: number;
  outputOctets: number;
  terminateCause?: string;
}

/**
 * Service-interrupting WAN windows overlapping [from, to). A window with no recorded restore
 * ends maxOpenInterruptionSeconds after it started (it never makes usage free indefinitely).
 */
async function loadInterruptionWindows(tx: Queryable, from: Date, to: Date, o: ResolvedEngineOptions): Promise<Interval[]> {
  const rows = await tx.query<{ started: Date; restored: Date | null }>(
    `SELECT f.occurred_at AS started,
            (SELECT min(r.occurred_at) FROM network_events r
              WHERE r.event_type = 'wan_restored' AND r.details->>'interruption_id' = f.details->>'interruption_id') AS restored
       FROM network_events f
      WHERE f.event_type = 'wan_failover' AND f.details->>'service_interrupted' = 'true' AND f.occurred_at < $1`,
    [to]);
  const fromSec = toEpochSeconds(from);
  return rows
    .map((r) => {
      const start = toEpochSeconds(r.started);
      const cap = start + o.maxOpenInterruptionSeconds;
      return { start, end: r.restored ? toEpochSeconds(r.restored) : cap };
    })
    .filter((w) => w.end > fromSec);
}

/** Closes an open session at its last accounted point: no further time can be charged. */
async function closeAtWatermark(tx: Queryable, session: RadiusSession, cause: string): Promise<Date> {
  const closedAt = session.last_interim_at ?? session.started_at;
  await tx.query(`UPDATE radius_sessions SET status = 'stopped', stopped_at = $2, terminate_cause = $3 WHERE id = $1`,
    [session.id, closedAt, cause]);
  return closedAt;
}

/** Splits [start, end) at every boundary strictly inside it. */
function splitAt(target: Interval, boundaries: readonly number[]): Interval[] {
  const cuts = [...new Set(boundaries.filter((b) => b > target.start && b < target.end))].sort((a, b) => a - b);
  const out: Interval[] = [];
  let cursor = target.start;
  for (const c of cuts) { out.push({ start: cursor, end: c }); cursor = c; }
  out.push({ start: cursor, end: target.end });
  return out;
}

export function recordAccountingTick(db: Db, input: TickInput, options?: EngineOptions): Promise<TickResult> {
  assertCount("inputOctets", input.inputOctets);
  assertCount("outputOctets", input.outputOctets);
  const o = resolveEngineOptions(options);
  return db.transaction(async (tx): Promise<TickResult> => {
    const [peek] = await tx.query<RadiusSession>("SELECT * FROM radius_sessions WHERE acct_unique_id = $1", [input.acctUniqueId]);
    if (!peek) throw new ContractError("session_not_found", `no accounting session ${input.acctUniqueId}`);
    const customer = await lockCustomer(tx, peek.customer_id);
    const [session] = await tx.query<RadiusSession>("SELECT * FROM radius_sessions WHERE id = $1 FOR UPDATE", [peek.id]);
    const before = await loadLifecyclePhase(tx, customer.id);
    const base: TickBase = { sessionId: session.id, phase: before, trialStatus: customer.trial_status };

    // A closed session (normal stop, or closed at its last accounted point by an interruption)
    // never charges again: late or repeated packets are acknowledged and ignored.
    if (session.status === "stopped") return { ...base, status: "session_closed" };

    // Router clock guard: a timestamp beyond server now + tolerance is never charged and never
    // moves the watermark (so later, correctly timed packets still account normally).
    const serverNow = o.now();
    if (await rejectFutureTimestamp(tx, o, input.at, { type: "radius_sessions", id: session.id },
      { packet: input.kind, acct_unique_id: input.acctUniqueId, input_octets: input.inputOctets, output_octets: input.outputOctets })) {
      const sessionClosed = input.kind === "stop";
      if (sessionClosed) await closeAtWatermark(tx, session, "future_timestamp_stop");
      return { ...base, status: "rejected_future_timestamp", sessionClosed, serverNow };
    }

    const startSec = toEpochSeconds(session.last_interim_at ?? session.started_at);
    const endSec = toEpochSeconds(input.at);
    if (endSec < startSec) {
      // An old Stop (clock step, reordering) still ends the session: close it at the last
      // accounted point, like an interruption, so it can never stay active indefinitely.
      if (input.kind === "stop") {
        const closedAt = await closeAtWatermark(tx, session, input.terminateCause ?? "stale_stop");
        return { ...base, status: "stale_stop_closed", closedAt };
      }
      return { ...base, status: "stale" };
    }
    if (endSec === startSec && input.kind === "interim") return { ...base, status: "duplicate" };
    const source = input.kind === "stop" ? "radius_stop" : "radius_interim";
    const periodStart = fromEpochSeconds(startSec);
    const periodEnd = fromEpochSeconds(endSec);
    const [dup] = await tx.query("SELECT 1 FROM usage_records WHERE radius_session_id = $1 AND source = $2 AND period_end = $3",
      [session.id, source, periodEnd]);
    if (dup) return { ...base, status: "duplicate" };

    // Data: the octet delta since the last accepted counters (a counter that goes backwards is 0).
    const inDelta = Math.max(0, input.inputOctets - session.input_octets);
    const outDelta = Math.max(0, input.outputOctets - session.output_octets);
    const dataBytes = inDelta + outDelta;
    assertCount("dataBytes", dataBytes);

    // Time: seconds of this device interval not already covered by any accounted interval of
    // the account (the other device, or this one) and not inside a service interruption.
    const target: Interval = { start: startSec, end: endSec };
    const accounted = await tx.query<Pick<UsageRecord, "period_start" | "period_end">>(
      `SELECT period_start, period_end FROM usage_records
        WHERE customer_id = $1 AND period_end > $2 AND period_start < $3`, [customer.id, periodStart, periodEnd]);
    const covered: Interval[] = [
      ...accounted.map((r) => ({ start: toEpochSeconds(r.period_start), end: toEpochSeconds(r.period_end) })),
      ...(await loadInterruptionWindows(tx, periodStart, periodEnd, o)),
    ];
    const accountSeconds = newlyCoveredSeconds(target, covered);

    // Validity boundaries: the interval is split at every active paid grant's valid_until inside
    // it, and each segment is charged only to grants still valid at the segment's start, so no
    // post-expiry second is ever charged to an expired grant (D7: expiry never earns a trial).
    // Data is spread over the segments in proportion to their length (integer, exact total).
    const validUntils = await tx.query<{ valid_until: Date }>(
      `SELECT valid_until FROM entitlements
        WHERE customer_id = $1 AND source_type = 'paid' AND status = 'active' AND valid_until > $2 AND valid_until < $3`,
      [customer.id, periodStart, periodEnd]);
    // valid_until carries sub-second precision; a boundary is rounded UP to the next whole
    // second (the grant covers the second in which it expires), which is also the first
    // segment start at which expireDueTx (valid_until <= start) ends it.
    const segments = splitAt(target, validUntils.map((r) => Math.ceil(r.valid_until.getTime() / 1000)));
    const span = endSec - startSec;

    const [record] = await tx.query<UsageRecord>(
      `INSERT INTO usage_records (customer_id, entitlement_id, radius_session_id, device_id, source, period_start, period_end,
                                  account_connected_seconds, input_octets, output_octets)
       VALUES ($1, NULL, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
      [customer.id, session.id, session.device_id, source, periodStart, periodEnd, accountSeconds, inDelta, outDelta]);

    const debits: GrantDebit[] = [];
    const expiredGrantIds: string[] = [];
    let unbilledSeconds = 0;
    let unbilledBytes = 0;
    let laterTrialIssued = false;
    let bytesPlaced = 0;
    let elapsed = 0;
    for (const [i, seg] of segments.entries()) {
      elapsed += seg.end - seg.start;
      const bytesUpTo = span === 0 ? dataBytes : Number((BigInt(dataBytes) * BigInt(elapsed)) / BigInt(span));
      const segBytes = (i === segments.length - 1 ? dataBytes : bytesUpTo) - bytesPlaced;
      bytesPlaced += segBytes;
      const segSeconds = newlyCoveredSeconds(seg, covered);

      expiredGrantIds.push(...await expireDueTx(tx, customer.id, fromEpochSeconds(seg.start)));
      const active = await tx.query<Entitlement>(
        `SELECT * FROM entitlements WHERE customer_id = $1 AND status = 'active' FOR UPDATE`, [customer.id]);
      const byId = new Map(active.map((e) => [e.id, e]));
      const allocation = allocateUsage(active.map(toBalance), { seconds: segSeconds, bytes: segBytes });
      for (const d of allocation.debits) {
        const ent = byId.get(d.grantId)!;
        await applyDebit(tx, ent, d, record.id, i);
        debits.push(d);
        // D4/D6: decide on a later trial the moment a PAID grant is used up, before any kept
        // trial is debited, so one long tick and several short ticks give the same result.
        // maybeIssueLaterTrial refuses while another paid grant is active or a trial is open.
        if (d.source === "paid" && d.exhaustedBy) {
          const [exhausted] = await tx.query<Entitlement>("SELECT * FROM entitlements WHERE id = $1", [d.grantId]);
          if ((await maybeIssueLaterTrial(tx, exhausted)) !== null) laterTrialIssued = true;
        }
      }
      unbilledSeconds += allocation.unbilledSeconds;
      unbilledBytes += allocation.unbilledBytes;
    }
    // Grants whose validity ends exactly at the end of this interval end now as well.
    expiredGrantIds.push(...await expireDueTx(tx, customer.id, periodEnd));
    if (debits.length > 0) {
      await tx.query("UPDATE usage_records SET entitlement_id = $2 WHERE id = $1", [record.id, debits[0].grantId]);
    }

    await tx.query(
      `UPDATE radius_sessions
          SET last_interim_at = $2, session_time_seconds = $3,
              input_octets = GREATEST(input_octets, $4), output_octets = GREATEST(output_octets, $5),
              entitlement_id = COALESCE($6, entitlement_id),
              status = CASE WHEN $7::boolean THEN 'stopped' ELSE status END,
              stopped_at = CASE WHEN $7::boolean THEN $2 ELSE stopped_at END,
              terminate_cause = CASE WHEN $7::boolean THEN $8 ELSE terminate_cause END
        WHERE id = $1`,
      [session.id, periodEnd, endSec - toEpochSeconds(session.started_at), input.inputOctets, input.outputOctets,
        debits[0]?.grantId ?? null, input.kind === "stop", input.terminateCause ?? "User-Request"]);

    const settled = await settle(tx, customer.id, before);
    return {
      status: "applied",
      sessionId: session.id,
      usageRecordId: record.id,
      accountSeconds,
      deviceSeconds: endSec - startSec,
      dataBytes,
      debits,
      unbilledSeconds,
      unbilledBytes,
      expiredGrantIds,
      laterTrialIssued,
      ...settled,
      disconnectRequired: !settled.accessAllowed,
    };
  });
}

export type InterruptionReason = "wan_outage" | "session_interrupted";

/**
 * The session ended abruptly (WAN outage, NAS reboot, lost Acct-Stop). It is closed at its
 * LAST ACCOUNTED point, so the downtime is never charged and the remaining balances are kept
 * for the next session. Idempotent.
 */
export function recordSessionInterruption(
  db: Db,
  input: { acctUniqueId: string; reason: InterruptionReason },
): Promise<{ status: "closed" | "already_closed"; closedAt: Date }> {
  return db.transaction(async (tx) => {
    const [peek] = await tx.query<RadiusSession>("SELECT * FROM radius_sessions WHERE acct_unique_id = $1", [input.acctUniqueId]);
    if (!peek) throw new ContractError("session_not_found", `no accounting session ${input.acctUniqueId}`);
    await lockCustomer(tx, peek.customer_id);
    const [session] = await tx.query<RadiusSession>("SELECT * FROM radius_sessions WHERE id = $1 FOR UPDATE", [peek.id]);
    if (session.status === "stopped") return { status: "already_closed" as const, closedAt: session.stopped_at! };
    const closedAt = session.last_interim_at ?? session.started_at;
    await tx.query(
      `UPDATE radius_sessions SET status = 'stopped', stopped_at = $2, terminate_cause = $3 WHERE id = $1`,
      [session.id, closedAt, input.reason]);
    return { status: "closed" as const, closedAt };
  });
}

/**
 * Records an upstream WAN event. `serviceInterrupted: true` means customers had no internet
 * (both WANs down, or the failover dropped service): no connected time inside the window is
 * charged. `false` (Airtel failed and Starlink carried traffic) is logged only. Idempotent.
 */
export async function recordWanInterruption(
  db: Db,
  input: { interruptionId: string; wanLabel: "airtel" | "starlink"; startedAt: Date; serviceInterrupted: boolean },
): Promise<{ duplicate: boolean }> {
  return db.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('network_events:' || $1))", [input.interruptionId]);
    const [seen] = await tx.query<NetworkEvent>(
      "SELECT * FROM network_events WHERE event_type = 'wan_failover' AND details->>'interruption_id' = $1", [input.interruptionId]);
    if (seen) return { duplicate: true };
    await tx.query(
      `INSERT INTO network_events (event_type, wan_label, details, occurred_at) VALUES ('wan_failover', $1, $2, $3)`,
      [input.wanLabel, { interruption_id: input.interruptionId, service_interrupted: input.serviceInterrupted }, input.startedAt]);
    return { duplicate: false };
  });
}

export async function recordWanRestored(
  db: Db,
  input: { interruptionId: string; wanLabel: "airtel" | "starlink"; restoredAt: Date },
): Promise<{ duplicate: boolean }> {
  return db.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('network_events:' || $1))", [input.interruptionId]);
    const [seen] = await tx.query<NetworkEvent>(
      "SELECT * FROM network_events WHERE event_type = 'wan_restored' AND details->>'interruption_id' = $1", [input.interruptionId]);
    if (seen) return { duplicate: true };
    await tx.query(
      `INSERT INTO network_events (event_type, wan_label, details, occurred_at) VALUES ('wan_restored', $1, $2, $3)`,
      [input.wanLabel, { interruption_id: input.interruptionId }, input.restoredAt]);
    return { duplicate: false };
  });
}

// ---- validity sweep --------------------------------------------------------------------

export interface ExpiryOutcome {
  customerId: string;
  expiredGrantIds: string[];
  phaseBefore: LifecyclePhase;
  phaseAfter: LifecyclePhase;
  trialStatus: TrialStatus;
}

/**
 * Validity sweep at `now`: ends every active paid grant whose validity has passed, one
 * transaction per customer (customer row locked first). D7: never creates trial eligibility;
 * still-valid stacked grants and any kept trial keep their balances. Safe to re-run.
 * `customerId` limits the sweep to one account (used on demand and in tests).
 */
export async function evaluateExpiries(db: Db, now: Date, opts: { customerId?: string } = {}): Promise<ExpiryOutcome[]> {
  const customers = await db.query<{ customer_id: string }>(
    `SELECT DISTINCT customer_id FROM entitlements
      WHERE source_type = 'paid' AND status = 'active' AND valid_until <= $1
        AND ($2::uuid IS NULL OR customer_id = $2::uuid)
      ORDER BY customer_id`, [now, opts.customerId ?? null]);
  const out: ExpiryOutcome[] = [];
  for (const { customer_id } of customers) {
    out.push(await db.transaction(async (tx) => {
      await lockCustomer(tx, customer_id);
      const phaseBefore = await loadLifecyclePhase(tx, customer_id);
      const expiredGrantIds = await expireDueTx(tx, customer_id, now);
      const { phase, trialStatus } = await settle(tx, customer_id, phaseBefore);
      return { customerId: customer_id, expiredGrantIds, phaseBefore, phaseAfter: phase, trialStatus };
    }));
  }
  return out;
}

// ---- read model ------------------------------------------------------------------------

export interface AccountBalance {
  customerId: string;
  phase: LifecyclePhase;
  trialStatus: TrialStatus;
  accessAllowed: boolean;
  /** Active grants valid at `at`, in consumption order (paid earliest-expiry first, trial last). */
  grants: (GrantBalance & { packageId: string | null; status: Entitlement["status"] })[];
  paidSecondsRemaining: number;
  paidBytesRemaining: number;
  /** Seconds left on the active trial grant, plus an earned-but-not-started trial (D6 kept). */
  trialSecondsRemaining: number;
  openTrial: { cycleNumber: number; status: "eligible" | "active"; remainingSeconds: number } | null;
}

export async function getAccountBalance(db: Db, customerId: string, at: Date = new Date()): Promise<AccountBalance> {
  return db.transaction(async (tx) => {
    const customer = await lockCustomer(tx, customerId);
    const phase = await loadLifecyclePhase(tx, customerId);
    const rows = await tx.query<Entitlement>(
      `SELECT * FROM entitlements WHERE customer_id = $1 AND status = 'active' AND (valid_until IS NULL OR valid_until > $2)`,
      [customerId, at]);
    const byId = new Map(rows.map((e) => [e.id, e]));
    const grants = orderGrants(rows.map(toBalance)).map((g) => ({ ...g, packageId: byId.get(g.id)!.package_id, status: byId.get(g.id)!.status }));
    const paid = grants.filter((g) => g.source === "paid");
    const [open] = await tx.query<TrialCycle>(
      "SELECT * FROM trial_cycles WHERE customer_id = $1 AND status IN ('eligible', 'active')", [customerId]);
    const openTrial = open
      ? { cycleNumber: open.cycle_number, status: open.status as "eligible" | "active", remainingSeconds: open.allowance_seconds - open.used_seconds }
      : null;
    return {
      customerId,
      phase,
      trialStatus: customer.trial_status,
      accessAllowed: phaseAllowsTraffic(phase),
      grants,
      paidSecondsRemaining: paid.reduce((s, g) => s + (g.timeRemaining ?? 0), 0),
      paidBytesRemaining: paid.reduce((s, g) => s + (g.dataRemaining ?? 0), 0),
      trialSecondsRemaining: openTrial?.remainingSeconds ?? 0,
      openTrial,
    };
  });
}
