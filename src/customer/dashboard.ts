// Customer dashboard read model (P2-DEV-04). Read-only over the P2-DEV-02 tables: customers,
// registered_devices, entitlements, entitlement_ledger, payment_transactions, packages.
// Balances are what the persisted entitlements say; the live usage / billing engine is
// P2-DEV-05, so nothing here debits, credits, expires or authorises anything.
//
// Customer-facing sentences are DRAFT PLACEHOLDER copy until Bola's copy is signed off.
import type { Db } from "../db/client.ts";
import { MAX_ACTIVE_DEVICES } from "../db/devices.ts";
import { TRIAL_ALLOWANCE_SECONDS } from "../db/entitlements.ts";
import type {
  AccountStatus, Customer, Entitlement, LedgerEntry, Package, PaymentTransaction, RegisteredDevice, TrialStatus,
} from "../db/types.ts";
import { accountLabel } from "../portal/phone.ts";
import { formatData, formatDuration, formatWat, toMb, toMinutes } from "./format.ts";
import { FIXTURE_ACCOUNTS, FIXTURE_DATA_LABEL, isFixturePhone, type FixtureKey } from "./fixtures.ts";
import { PRICE_SOURCE_BADGES, priceSourceOf, type PriceSource } from "./packages.ts";

export const DRAFT_PLACEHOLDER_COPY = "DRAFT PLACEHOLDER COPY" as const;

export type DashboardStatusCode = "new_customer" | "free_trial" | "trial_exhausted" | "paid_active" | "trial_eligible";

export interface PlaceholderSection {
  key: "network_status" | "support_contact" | "terms";
  title: string;
  copyStatus: typeof DRAFT_PLACEHOLDER_COPY;
  body: string;
  awaiting: string;
}

export const PLACEHOLDER_SECTIONS: readonly PlaceholderSection[] = [
  {
    key: "network_status",
    title: "Network status",
    copyStatus: DRAFT_PLACEHOLDER_COPY,
    body: "Network status will appear here. There is no live access-point, Omada or RADIUS telemetry in this development build, so no status is shown.",
    awaiting: "Live monitoring (later job) and Bola's final copy",
  },
  {
    key: "support_contact",
    title: "Support contact",
    copyStatus: DRAFT_PLACEHOLDER_COPY,
    body: "Support contact details will appear here. No phone number, WhatsApp or email has been confirmed yet.",
    awaiting: "Bola's final copy and Quadri's support contact details",
  },
  {
    key: "terms",
    title: "Terms",
    copyStatus: DRAFT_PLACEHOLDER_COPY,
    body: "Service terms will appear here. No terms have been approved yet, so none apply in this development build.",
    awaiting: "Bola's final copy and Quadri's sign-off",
  },
];

export interface DashboardTransaction {
  id: string;
  occurredAt: string;
  occurredAtLabel: string;
  kind: "payment" | "ledger";
  type: string;
  title: string;
  detail: string;
  /** "+6 hours, +2 GB", "−60 min", "" */
  change: string;
  amountLabel: string | null;
  isFixture: boolean;
  fixtureLabel: string | null;
}

export interface DashboardView {
  ok: true;
  authenticated: boolean;
  source: "fixture" | "customer";
  fixture: { key: FixtureKey; title: string; description: string; label: typeof FIXTURE_DATA_LABEL } | null;
  account: {
    /** Account label shown on screen: e-mail, else the legacy phone number. */
    phoneDisplay: string;
    email: string | null;
    displayName: string | null;
    accountStatus: AccountStatus;
    trialStatus: TrialStatus;
    trialCycleCount: number;
  };
  status: { code: DashboardStatusCode; headline: string; detail: string; copyStatus: typeof DRAFT_PLACEHOLDER_COPY };
  /** Sum over active, in-validity entitlements. null = not limited by the active allowance. */
  remainingMinutes: number | null;
  /** Exact seconds left (null = not time-limited), for the live countdown. */
  remainingSeconds: number | null;
  remainingMinutesLabel: string;
  /** True while one of the account's devices has an open RADIUS session with a recent update. */
  online: boolean;
  remainingDataMb: number | null;
  remainingDataLabel: string;
  activePackage: {
    code: string;
    name: string;
    priceSource: PriceSource;
    priceSourceLabel: string;
    activatedAt: string;
    expiresAt: string;
    expiresAtLabel: string;
    timeAllowanceLabel: string;
    dataAllowanceLabel: string;
  } | null;
  packageExpiryLabel: string;
  trial: { allowanceMinutes: number; remainingMinutes: number | null; cycleCount: number };
  devices: {
    max: number;
    registered: number;
    counterLabel: string;
    list: { id: string; slot: number; label: string; macAddress: string; status: string; registeredAt: string;
      registeredAtLabel: string }[];
  };
  transactions: DashboardTransaction[];
  placeholders: readonly PlaceholderSection[];
  livePaymentsEnabled: false;
  liveAccessEnabled: false;
}

const isLive = (e: Entitlement, now: Date) => e.status === "active" && (e.valid_until === null || e.valid_until > now);

function sumRemaining(ents: Entitlement[], allowance: (e: Entitlement) => number | null, used: (e: Entitlement) => number) {
  if (ents.length === 0) return 0;
  if (ents.some((e) => allowance(e) === null)) return null;
  return ents.reduce((s, e) => s + (allowance(e)! - used(e)), 0);
}

const watDate = new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Lagos", day: "numeric", month: "short", year: "numeric" });

/** Collapses the per-minute debit rows into one "usage" row per WAT day and package. */
function usageSummaries(
  debits: (LedgerEntry & { source_type: string; pkg_code: string | null })[], fixtureAccount: boolean,
): DashboardTransaction[] {
  const groups = new Map<string, { rows: typeof debits; day: string }>();
  for (const l of debits) {
    const day = watDate.format(l.created_at);
    const key = `${day}|${l.entitlement_id}`;
    const g = groups.get(key) ?? { rows: [], day };
    g.rows.push(l);
    groups.set(key, g);
  }
  return [...groups.entries()].map(([key, g]): DashboardTransaction => {
    const first = g.rows[0];
    const last = g.rows.reduce((a, b) => (b.created_at > a.created_at ? b : a));
    const secs = g.rows.reduce((s, r) => s + Number(r.time_seconds_delta), 0);
    const bytes = g.rows.reduce((s, r) => s + Number(r.data_bytes_delta), 0);
    const what = first.source_type === "trial" ? "Free trial" : first.pkg_code ?? "Package";
    const isFixture = fixtureAccount || (first.source_type === "paid" && first.pkg_code?.startsWith("FIXTURE-") === true);
    return {
      id: `usage:${key}`,
      occurredAt: last.created_at.toISOString(),
      occurredAtLabel: `${g.day} · last update ${formatWat(last.created_at)}`,
      kind: "ledger",
      type: "usage",
      title: "Time and data used",
      detail: `${what} · ${g.day}`,
      change: [signedDuration(secs), signedData(bytes)].filter(Boolean).join(", ") || "−0 min",
      amountLabel: null,
      isFixture,
      fixtureLabel: isFixture ? "ILLUSTRATIVE FIXTURE" : null,
    };
  });
}

function signedDuration(seconds: number) {
  if (seconds === 0) return "";
  return `${seconds > 0 ? "+" : "−"}${formatDuration(Math.abs(seconds))}`;
}
function signedData(bytes: number) {
  if (bytes === 0) return "";
  return `${bytes > 0 ? "+" : "−"}${formatData(Math.abs(bytes))}`;
}

const LEDGER_TITLES: Record<LedgerEntry["entry_type"], string> = {
  credit: "Allowance credited",
  debit_time: "Connected time used",
  debit_data: "Data used",
  expiry: "Validity ended",
  reversal: "Payment reversed",
  adjustment: "Admin adjustment",
};

function statusFor(trialStatus: TrialStatus, fixture: boolean, trialRemaining: number | null) {
  const minutes = TRIAL_ALLOWANCE_SECONDS / 60;
  switch (trialStatus) {
    case "payment_required":
      return { code: "trial_exhausted" as const, headline: "Trial exhausted",
        detail: `Your one-time ${minutes}-minute free trial has been used up and there is no active package. Buy a package to keep going.` };
    case "paid_access":
      return { code: "paid_active" as const, headline: fixture ? "Active fixture package" : "Active package",
        detail: fixture
          ? "An ILLUSTRATIVE FIXTURE package is active. Both registered devices share this one balance. It was credited by a local test-stub payment: no money was collected."
          : "A paid package is active. Both registered devices share this one balance." };
    case "free_trial":
      return { code: "free_trial" as const, headline: "Free trial in progress",
        detail: `${trialRemaining ?? 0} of your ${minutes} trial minutes remain. Unused minutes are kept when you disconnect.` };
    case "trial_eligible":
      return { code: "trial_eligible" as const, headline: `Another ${minutes}-minute trial is available`,
        detail: "Your paid allowance ran out, so a new trial cycle is waiting for your next connection." };
    case "new_customer":
      return { code: "new_customer" as const, headline: `Eligible for first ${minutes}-minute free trial`,
        detail: `Your one-time ${minutes}-minute trial starts the first time a registered device connects. It does not reset daily.` };
  }
}

export async function getDashboard(
  db: Db, customerId: string, opts: { fixtureKey?: FixtureKey; now?: Date } = {},
): Promise<DashboardView> {
  const now = opts.now ?? new Date();
  const [customer] = await db.query<Customer>("SELECT * FROM customers WHERE id = $1", [customerId]);
  if (!customer) throw new Error(`customer ${customerId} not found`);
  const fixtureAccount = customer.phone_e164 !== null && isFixturePhone(customer.phone_e164);

  const devices = await db.query<RegisteredDevice>(
    "SELECT * FROM registered_devices WHERE customer_id = $1 AND status = 'active' ORDER BY slot", [customerId]);
  const entitlements = await db.query<Entitlement & { pkg_code: string | null; pkg_name: string | null;
    pkg_approval: Package["approval_status"] | null; pkg_sellable: boolean | null; pkg_price: number | null }>(
    `SELECT e.*, p.code AS pkg_code, p.name AS pkg_name, p.approval_status AS pkg_approval,
            p.is_sellable AS pkg_sellable, p.price_minor AS pkg_price
       FROM entitlements e LEFT JOIN packages p ON p.id = e.package_id
      WHERE e.customer_id = $1 ORDER BY e.created_at, e.id`, [customerId]);
  const trials = await db.query<{ status: string; allowance_seconds: number; used_seconds: number }>(
    "SELECT status, allowance_seconds, used_seconds FROM trial_cycles WHERE customer_id = $1 ORDER BY cycle_number",
    [customerId]);
  const ledger = await db.query<LedgerEntry & { source_type: string; pkg_code: string | null }>(
    `SELECT l.*, e.source_type, p.code AS pkg_code
       FROM entitlement_ledger l JOIN entitlements e ON e.id = l.entitlement_id
       LEFT JOIN packages p ON p.id = e.package_id
      WHERE l.customer_id = $1`, [customerId]);
  const payments = await db.query<PaymentTransaction & { pkg_code: string | null; pkg_name: string | null;
    pkg_approval: Package["approval_status"] | null; pkg_sellable: boolean | null; pkg_price: number | null }>(
    `SELECT t.*, p.code AS pkg_code, p.name AS pkg_name, p.approval_status AS pkg_approval,
            p.is_sellable AS pkg_sellable, p.price_minor AS pkg_price
       FROM payment_transactions t LEFT JOIN packages p ON p.id = t.package_id
      WHERE t.customer_id = $1`, [customerId]);

  // Online = an open session that reported in the last 3 minutes (Omada sends an update every minute).
  const [{ n: openSessions }] = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM radius_sessions
      WHERE customer_id = $1 AND status <> 'stopped'
        AND COALESCE(last_interim_at, started_at) > $2::timestamptz - interval '3 minutes'`, [customerId, now]);

  const live = entitlements.filter((e) => isLive(e, now));
  const remainingSeconds = sumRemaining(live, (e) => e.time_allowance_seconds, (e) => e.time_used_seconds);
  const remainingBytes = sumRemaining(live, (e) => e.data_allowance_bytes, (e) => e.data_used_bytes);
  const openTrial = trials.find((t) => t.status === "eligible" || t.status === "active");
  const trialRemaining = openTrial ? toMinutes(openTrial.allowance_seconds - openTrial.used_seconds) : null;

  const paid = live.filter((e) => e.source_type === "paid" && e.valid_until)
    .sort((a, b) => a.valid_until!.getTime() - b.valid_until!.getTime())[0];
  const activePackage = paid ? {
    code: paid.pkg_code ?? "",
    name: paid.pkg_name ?? "",
    priceSource: priceSourceOf({ approval_status: paid.pkg_approval ?? "fixture", is_sellable: !!paid.pkg_sellable,
      price_minor: paid.pkg_price }),
    priceSourceLabel: "",
    activatedAt: paid.activated_at.toISOString(),
    expiresAt: paid.valid_until!.toISOString(),
    expiresAtLabel: formatWat(paid.valid_until!),
    timeAllowanceLabel: paid.time_allowance_seconds === null ? "Not time-limited" : formatDuration(paid.time_allowance_seconds),
    dataAllowanceLabel: paid.data_allowance_bytes === null ? "Not data-limited" : formatData(paid.data_allowance_bytes),
  } : null;
  if (activePackage) activePackage.priceSourceLabel = PRICE_SOURCE_BADGES[activePackage.priceSource];

  const status = statusFor(customer.trial_status, fixtureAccount, trialRemaining);
  const fixtureRow = (pkgApproval: string | null, provider?: string) =>
    fixtureAccount || pkgApproval === "fixture" || provider === "test_stub";

  const transactions: DashboardTransaction[] = [
    ...payments.map((t): DashboardTransaction => {
      const isFixture = fixtureRow(t.pkg_approval, t.provider);
      const approved = t.pkg_approval === "approved" && t.provider_mode === "live";
      return {
        id: `payment:${t.id}`,
        occurredAt: (t.settled_at ?? t.created_at).toISOString(),
        occurredAtLabel: formatWat(t.settled_at ?? t.created_at),
        kind: "payment",
        type: `${t.kind}:${t.status}`,
        title: t.kind === "reversal" ? "Payment reversed" : `Payment ${t.status}`,
        detail: `${t.pkg_name ?? "Package"} · ${t.provider} (${t.provider_mode} mode) · ref ${t.provider_reference}`,
        change: "",
        // Fixture / test-mode amounts are placeholders, never prices: they are not displayed.
        amountLabel: approved ? `₦${(t.amount_minor / 100).toLocaleString("en-NG")}` : "No money collected (test stub, not a price)",
        isFixture,
        fixtureLabel: isFixture ? "ILLUSTRATIVE FIXTURE" : null,
      };
    }),
    // Usage is shown as ONE line per day per package (summed), not a row per minute.
    ...usageSummaries(ledger.filter((l) => l.entry_type === "debit_time" || l.entry_type === "debit_data"), fixtureAccount),
    ...ledger.filter((l) => l.entry_type !== "debit_time" && l.entry_type !== "debit_data").map((l): DashboardTransaction => {
      const isFixture = fixtureAccount || (l.source_type === "paid" && l.pkg_code?.startsWith("FIXTURE-") === true);
      const what = l.source_type === "trial" ? "Free trial" : l.pkg_code ?? "Package";
      return {
        id: `ledger:${l.id}`,
        occurredAt: l.created_at.toISOString(),
        occurredAtLabel: formatWat(l.created_at),
        kind: "ledger",
        type: l.entry_type,
        title: LEDGER_TITLES[l.entry_type],
        detail: l.note ? `${what} · ${l.note}` : what,
        change: [signedDuration(l.time_seconds_delta), signedData(l.data_bytes_delta)].filter(Boolean).join(", "),
        amountLabel: null,
        isFixture,
        fixtureLabel: isFixture ? "ILLUSTRATIVE FIXTURE" : null,
      };
    }),
  ].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt) || b.id.localeCompare(a.id, undefined, { numeric: true }));

  const fixture = opts.fixtureKey ? {
    key: opts.fixtureKey,
    title: FIXTURE_ACCOUNTS[opts.fixtureKey].title,
    description: FIXTURE_ACCOUNTS[opts.fixtureKey].description,
    label: FIXTURE_DATA_LABEL,
  } : null;

  return {
    ok: true,
    authenticated: !fixture,
    source: fixture ? "fixture" : "customer",
    fixture,
    account: {
      phoneDisplay: fixtureAccount ? `${accountLabel(customer)} (fictional)` : accountLabel(customer),
      email: customer.email,
      displayName: customer.display_name,
      accountStatus: customer.account_status,
      trialStatus: customer.trial_status,
      trialCycleCount: customer.trial_cycle_count,
    },
    status: { ...status, copyStatus: DRAFT_PLACEHOLDER_COPY },
    remainingMinutes: remainingSeconds === null ? null : toMinutes(remainingSeconds),
    remainingSeconds,
    online: openSessions > 0,
    remainingMinutesLabel: remainingSeconds === null ? "Not time-limited"
      : remainingSeconds === 0 ? "0 min" : formatDuration(remainingSeconds),
    remainingDataMb: remainingBytes === null ? null : toMb(remainingBytes),
    remainingDataLabel: remainingBytes === null
      ? (live.length > 0 && live.every((e) => e.source_type === "trial") ? "Not metered during trial" : "Not data-limited")
      : formatData(remainingBytes),
    activePackage,
    packageExpiryLabel: activePackage ? `Expires ${activePackage.expiresAtLabel}` : "No active package",
    trial: { allowanceMinutes: TRIAL_ALLOWANCE_SECONDS / 60, remainingMinutes: trialRemaining, cycleCount: customer.trial_cycle_count },
    devices: {
      max: MAX_ACTIVE_DEVICES,
      registered: devices.length,
      counterLabel: `${devices.length} / ${MAX_ACTIVE_DEVICES}`,
      list: devices.map((d) => ({
        id: d.id, slot: d.slot, label: d.label ?? `Device ${d.slot}`, macAddress: d.mac_address, status: d.status,
        registeredAt: d.registered_at.toISOString(), registeredAtLabel: formatWat(d.registered_at),
      })),
    },
    transactions,
    placeholders: PLACEHOLDER_SECTIONS,
    livePaymentsEnabled: false,
    liveAccessEnabled: false,
  };
}
