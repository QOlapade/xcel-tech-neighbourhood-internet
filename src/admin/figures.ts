// Overview figures and usage reports (P2-DEV-07). EVERY number is a SQL aggregate over rows
// that are actually recorded in the database; nothing is estimated, defaulted or invented.
// An empty database therefore shows zeros.
//
//   revenue      payment_transactions: settled successful CHARGES minus settled REVERSALS.
//                All recorded payments are test-mode / fixture payments (live payments are
//                closed; provider_mode 'live' rows are counted separately and must be 0).
//   "today"      the Africa/Lagos (WAT, UTC+1, no DST) calendar day containing ctx.now().
//   consumption  entitlement_ledger debit rows (what was actually charged to allowances: time
//                once per account, data summed across both devices), split trial vs paid by
//                the entitlement's source_type.
//   accounting   usage_records rows (raw RADIUS accounting intervals written by the P2-DEV-05
//                engine): account_connected_seconds and input + output octets.
// Data units are DECIMAL (D8): 1 MB = 1,000,000 bytes, 1 GB = 1,000,000,000 bytes.
import type { Queryable } from "../db/client.ts";
import { formatData, formatNaira } from "../customer/format.ts";
import { BYTES_PER_GB, BYTES_PER_MB } from "../engine/units.ts";

export const REVENUE_LABEL = "CONFIRMED BANK TRANSFERS + TEST PAYMENTS — CARD PAYMENTS (PAYSTACK) CLOSED";
export const WAT_OFFSET_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** [start, end) of the WAT calendar day containing `now`, as UTC instants. */
export function watDayBounds(now: Date): { start: Date; end: Date; dateWat: string } {
  const shifted = now.getTime() + WAT_OFFSET_MS;
  const dayStartShifted = Math.floor(shifted / DAY_MS) * DAY_MS;
  return {
    start: new Date(dayStartShifted - WAT_OFFSET_MS),
    end: new Date(dayStartShifted - WAT_OFFSET_MS + DAY_MS),
    dateWat: new Date(dayStartShifted).toISOString().slice(0, 10),
  };
}

export interface DecimalBytes {
  bytes: number;
  mb: number;
  gb: number;
  label: string;
}

export function decimalBytes(bytes: number): DecimalBytes {
  return { bytes, mb: bytes / BYTES_PER_MB, gb: bytes / BYTES_PER_GB, label: formatData(bytes) };
}

const one = async <T>(db: Queryable, sql: string, params: unknown[] = []) => (await db.query<T>(sql, params))[0];

interface Revenue {
  chargesMinor: number;
  chargeCount: number;
  reversalsMinor: number;
  reversalCount: number;
  netMinor: number;
  netLabel: string;
}

async function revenue(db: Queryable, from: Date | null, to: Date | null): Promise<Revenue> {
  const r = await one<{ charges: number; charge_n: number; reversals: number; reversal_n: number }>(db,
    `SELECT COALESCE(sum(amount_minor) FILTER (WHERE kind = 'charge'), 0)::bigint   AS charges,
            count(*) FILTER (WHERE kind = 'charge')::int                         AS charge_n,
            COALESCE(sum(amount_minor) FILTER (WHERE kind = 'reversal'), 0)::bigint AS reversals,
            count(*) FILTER (WHERE kind = 'reversal')::int                       AS reversal_n
       FROM payment_transactions
      WHERE status = 'success' AND settled_at IS NOT NULL
        AND ($1::timestamptz IS NULL OR settled_at >= $1) AND ($2::timestamptz IS NULL OR settled_at < $2)`,
    [from, to]);
  const net = r.charges - r.reversals;
  return { chargesMinor: r.charges, chargeCount: r.charge_n, reversalsMinor: r.reversals, reversalCount: r.reversal_n,
    netMinor: net, netLabel: formatNaira(net) };
}

export const FLAG_ACTIONS = [
  "payment.amount_mismatch", "payment.currency_mismatch", "payment.reference_mismatch",
  "payment.verification_pending", "payment.webhook_invalid_signature", "payment.invariant_violation",
] as const;

export async function getOverview(db: Queryable, now: Date) {
  const day = watDayBounds(now);
  const customers = await one<{ total: number; active: number; suspended: number; closed: number }>(db,
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE account_status = 'active')::int    AS active,
            count(*) FILTER (WHERE account_status = 'suspended')::int AS suspended,
            count(*) FILTER (WHERE account_status = 'closed')::int    AS closed
       FROM customers`);
  const trialRows = await db.query<{ trial_status: string; n: number }>(
    "SELECT trial_status, count(*)::int AS n FROM customers GROUP BY trial_status ORDER BY trial_status");
  const devices = await one<{ registered: number; connected: number; sessions: number }>(db,
    `SELECT (SELECT count(*)::int FROM registered_devices WHERE status = 'active') AS registered,
            (SELECT count(DISTINCT device_id)::int FROM radius_sessions WHERE status <> 'stopped') AS connected,
            (SELECT count(*)::int FROM radius_sessions WHERE status <> 'stopped') AS sessions`);
  const usage = await one<{ data_total: number; data_today: number; time_total: number; time_today: number }>(db,
    `SELECT COALESCE(-sum(data_bytes_delta)   FILTER (WHERE entry_type = 'debit_data'), 0)::bigint AS data_total,
            COALESCE(-sum(data_bytes_delta)   FILTER (WHERE entry_type = 'debit_data' AND created_at >= $1 AND created_at < $2), 0)::bigint AS data_today,
            COALESCE(-sum(time_seconds_delta) FILTER (WHERE entry_type = 'debit_time'), 0)::bigint AS time_total,
            COALESCE(-sum(time_seconds_delta) FILTER (WHERE entry_type = 'debit_time' AND created_at >= $1 AND created_at < $2), 0)::bigint AS time_today
       FROM entitlement_ledger`, [day.start, day.end]);
  const live = await one<{ n: number }>(db, "SELECT count(*)::int AS n FROM payment_transactions WHERE provider_mode = 'live'");
  const flags = await one<{ open: number }>(db,
    `SELECT count(*)::int AS open FROM audit_logs f
      WHERE f.action = ANY($1::text[])
        AND NOT EXISTS (SELECT 1 FROM audit_logs r WHERE r.action = 'admin.payment_reconciled'
                         AND (r.after_state->>'audit_log_id')::bigint = f.id)`, [FLAG_ACTIONS]);
  return {
    ok: true as const,
    generatedAt: now.toISOString(),
    source: "recorded_database_rows" as const,
    timeZone: "Africa/Lagos (WAT, UTC+1)",
    today: { dateWat: day.dateWat, startUtc: day.start.toISOString(), endUtc: day.end.toISOString() },
    customers: { ...customers, byTrialStatus: Object.fromEntries(trialRows.map((r) => [r.trial_status, r.n])) },
    activeCustomers: customers.active,
    revenue: {
      label: REVENUE_LABEL,
      livePaymentsEnabled: false as const,
      livePaymentRows: live.n,
      today: await revenue(db, day.start, day.end),
      allTime: await revenue(db, null, null),
    },
    devices: { registeredActive: devices.registered, connectedNow: devices.connected, openSessions: devices.sessions },
    dataConsumed: {
      units: "decimal (D8): 1 MB = 1,000,000 bytes; 1 GB = 1,000,000,000 bytes",
      source: "entitlement_ledger debit_data rows",
      total: decimalBytes(usage.data_total),
      today: decimalBytes(usage.data_today),
    },
    connectedTime: { source: "entitlement_ledger debit_time rows", totalSeconds: usage.time_total, todaySeconds: usage.time_today },
    openPaymentFlags: flags.open,
  };
}
export type Overview = Awaited<ReturnType<typeof getOverview>>;

export async function getUsageReport(db: Queryable, opts: { from?: Date | null; to?: Date | null } = {}) {
  const from = opts.from ?? null;
  const to = opts.to ?? null;
  const window = `($1::timestamptz IS NULL OR l.created_at >= $1) AND ($2::timestamptz IS NULL OR l.created_at < $2)`;
  const bySource = await db.query<{ source_type: string; seconds: number; bytes: number; entries: number }>(
    `SELECT e.source_type,
            COALESCE(-sum(l.time_seconds_delta) FILTER (WHERE l.entry_type = 'debit_time'), 0)::bigint AS seconds,
            COALESCE(-sum(l.data_bytes_delta)   FILTER (WHERE l.entry_type = 'debit_data'), 0)::bigint AS bytes,
            count(*)::int AS entries
       FROM entitlement_ledger l JOIN entitlements e ON e.id = l.entitlement_id
      WHERE l.entry_type IN ('debit_time', 'debit_data') AND ${window}
      GROUP BY e.source_type`, [from, to]);
  const pick = (s: string) => bySource.find((r) => r.source_type === s) ?? { seconds: 0, bytes: 0, entries: 0 };
  const trial = pick("trial");
  const paid = pick("paid");
  const perCustomer = await db.query<{
    customer_id: string; phone_e164: string; display_name: string | null; account_status: string;
    trial_seconds: number; paid_seconds: number; trial_bytes: number; paid_bytes: number;
  }>(
    `SELECT c.id AS customer_id, c.phone_e164, c.display_name, c.account_status,
            COALESCE(-sum(l.time_seconds_delta) FILTER (WHERE l.entry_type = 'debit_time' AND e.source_type = 'trial'), 0)::bigint AS trial_seconds,
            COALESCE(-sum(l.time_seconds_delta) FILTER (WHERE l.entry_type = 'debit_time' AND e.source_type = 'paid'), 0)::bigint  AS paid_seconds,
            COALESCE(-sum(l.data_bytes_delta)   FILTER (WHERE l.entry_type = 'debit_data' AND e.source_type = 'trial'), 0)::bigint AS trial_bytes,
            COALESCE(-sum(l.data_bytes_delta)   FILTER (WHERE l.entry_type = 'debit_data' AND e.source_type = 'paid'), 0)::bigint  AS paid_bytes
       FROM entitlement_ledger l
       JOIN entitlements e ON e.id = l.entitlement_id
       JOIN customers c ON c.id = l.customer_id
      WHERE l.entry_type IN ('debit_time', 'debit_data') AND ${window}
      GROUP BY c.id, c.phone_e164, c.display_name, c.account_status
      ORDER BY c.phone_e164`, [from, to]);
  const accounting = (await db.query<{ rows: number; seconds: number; input: number; output: number }>(
    `SELECT count(*)::int AS rows, COALESCE(sum(account_connected_seconds), 0)::bigint AS seconds,
            COALESCE(sum(input_octets), 0)::bigint AS input, COALESCE(sum(output_octets), 0)::bigint AS output
       FROM usage_records u
      WHERE ($1::timestamptz IS NULL OR u.period_end >= $1) AND ($2::timestamptz IS NULL OR u.period_end < $2)`,
    [from, to]))[0];
  const accountingPerCustomer = await db.query<{ customer_id: string; rows: number; seconds: number; octets: number }>(
    `SELECT customer_id, count(*)::int AS rows, COALESCE(sum(account_connected_seconds), 0)::bigint AS seconds,
            COALESCE(sum(input_octets + output_octets), 0)::bigint AS octets
       FROM usage_records u
      WHERE ($1::timestamptz IS NULL OR u.period_end >= $1) AND ($2::timestamptz IS NULL OR u.period_end < $2)
      GROUP BY customer_id`, [from, to]);
  const acctById = new Map(accountingPerCustomer.map((r) => [r.customer_id, r]));
  return {
    ok: true as const,
    source: "recorded_database_rows" as const,
    units: "decimal (D8): 1 MB = 1,000,000 bytes; 1 GB = 1,000,000,000 bytes",
    window: { from: from?.toISOString() ?? null, to: to?.toISOString() ?? null },
    charged: {
      source: "entitlement_ledger debit_time / debit_data rows",
      totalSeconds: trial.seconds + paid.seconds,
      total: decimalBytes(trial.bytes + paid.bytes),
      trial: { seconds: trial.seconds, data: decimalBytes(trial.bytes), ledgerEntries: trial.entries },
      paid: { seconds: paid.seconds, data: decimalBytes(paid.bytes), ledgerEntries: paid.entries },
    },
    accounting: {
      source: "usage_records rows (RADIUS accounting intervals)",
      rows: accounting.rows,
      accountConnectedSeconds: accounting.seconds,
      inputOctets: accounting.input,
      outputOctets: accounting.output,
      total: decimalBytes(accounting.input + accounting.output),
    },
    perCustomer: perCustomer.map((r) => ({
      customerId: r.customer_id, phoneE164: r.phone_e164, displayName: r.display_name, accountStatus: r.account_status,
      trialSeconds: r.trial_seconds, paidSeconds: r.paid_seconds, totalSeconds: r.trial_seconds + r.paid_seconds,
      trialBytes: r.trial_bytes, paidBytes: r.paid_bytes, total: decimalBytes(r.trial_bytes + r.paid_bytes),
      accountingRows: acctById.get(r.customer_id)?.rows ?? 0,
      accountingOctets: acctById.get(r.customer_id)?.octets ?? 0,
    })),
  };
}
export type UsageReport = Awaited<ReturnType<typeof getUsageReport>>;
