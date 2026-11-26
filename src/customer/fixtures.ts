// ILLUSTRATIVE FIXTURE ACCOUNTS for the local dashboard fixture viewer (P2-DEV-04).
//
// Two fictional accounts are built through the REAL P2-DEV-02 contract (registerDevice,
// connectDevice, recordUsage, ingestPaymentWebhook with a test_stub verifier), never by
// writing trial_status or balances by hand, so the dashboard reads them exactly like a real
// account:
//   * trial-exhausted : 2 devices, the one-time 60-minute trial fully used, no paid package.
//   * paid-active     : 2 devices, trial used, then an ILLUSTRATIVE FIXTURE package credited
//                       from a test_stub payment, part used (both devices share one balance).
//
// Phones are +234 000 999 000x: not real Nigerian mobile numbers, so normalizePhone() refuses
// them and nobody can sign in as a fixture through /portal. MACs are locally administered.
//
// The schema requires payment_transactions.amount_minor > 0, but no price is approved (D9)
// and the seeded fixtures have price_minor NULL. The fixture charge therefore carries a
// NOMINAL 1 kobo placeholder (provider test_stub, mode test): no money moves, it is not a
// price, and the dashboard never displays it.
//
// Idempotent: every step checks persisted state first and usage uses idempotency keys, and a
// per-process promise serialises concurrent first views. Local development databases only
// (see devFixturesEnabled()).
import type { Db } from "../db/client.ts";
import { registerDevice } from "../db/devices.ts";
import { connectDevice, expireEntitlement, recordUsage, TRIAL_ALLOWANCE_SECONDS } from "../db/entitlements.ts";
import { ingestPaymentWebhook, type PaymentVerifier } from "../db/payments.ts";
import type { Customer, Entitlement, Package, PaymentTransaction, RegisteredDevice } from "../db/types.ts";
import { ensureCatalogueSeeded } from "./packages.ts";

export type FixtureKey = "trial-exhausted" | "paid-active";
export const FIXTURE_KEYS: readonly FixtureKey[] = ["trial-exhausted", "paid-active"];

export const FIXTURE_DATA_LABEL = "ILLUSTRATIVE FIXTURE DATA" as const;
export const FIXTURE_PAYMENT_PROVIDER = "test_stub" as const;
/** Schema needs amount_minor > 0; this is a placeholder, never a price, never displayed. */
export const FIXTURE_NOMINAL_AMOUNT_MINOR = 1;
/** The paid fixture uses the seeded combined fixture: 6 hours + 2 GB, 7 days validity. */
export const PAID_FIXTURE_PACKAGE_CODE = "FIXTURE-COMBINED";
/** Usage recorded on the paid fixture after crediting: 2 h 15 min and 750 MB. */
export const PAID_FIXTURE_USAGE = { connectedSeconds: 8100, dataBytes: 750_000_000 };

export interface FixtureAccount {
  key: FixtureKey;
  title: string;
  description: string;
  phoneE164: string;
  displayName: string;
  devices: { label: string; mac: string }[];
}

export const FIXTURE_ACCOUNTS: Record<FixtureKey, FixtureAccount> = {
  "trial-exhausted": {
    key: "trial-exhausted",
    title: "Trial-exhausted account",
    description: "Fictional account: two devices registered, the one-time 60-minute free trial fully used, no paid package.",
    phoneE164: "+2340009990001",
    displayName: "Fixture customer A (trial exhausted)",
    devices: [
      { label: "Phone (fixture)", mac: "02:f1:00:00:00:a1" },
      { label: "Laptop (fixture)", mac: "02:f1:00:00:00:a2" },
    ],
  },
  "paid-active": {
    key: "paid-active",
    title: "Paid fixture account",
    description: "Fictional account: two devices sharing one balance, trial used, then an illustrative fixture package credited through a test-stub payment (no money) and partly used.",
    phoneE164: "+2340009990002",
    displayName: "Fixture customer B (paid fixture package)",
    devices: [
      { label: "Phone (fixture)", mac: "02:f1:00:00:00:b1" },
      { label: "Tablet (fixture)", mac: "02:f1:00:00:00:b2" },
    ],
  },
};

export function isFixtureKey(value: unknown): value is FixtureKey {
  return typeof value === "string" && (FIXTURE_KEYS as readonly string[]).includes(value);
}

const FIXTURE_PHONES = new Set(Object.values(FIXTURE_ACCOUNTS).map((a) => a.phoneE164));
export const isFixturePhone = (phoneE164: string) => FIXTURE_PHONES.has(phoneE164);

// ---- builders ----------------------------------------------------------------------------

async function ensureCustomer(db: Db, account: FixtureAccount): Promise<Customer> {
  await db.query(
    `INSERT INTO customers (phone_e164, phone_verified_at, display_name)
     VALUES ($1, now(), $2) ON CONFLICT (phone_e164) DO NOTHING`, [account.phoneE164, account.displayName]);
  const [customer] = await db.query<Customer>("SELECT * FROM customers WHERE phone_e164 = $1", [account.phoneE164]);
  return customer;
}

async function ensureDevices(db: Db, customer: Customer, account: FixtureAccount): Promise<RegisteredDevice[]> {
  for (const d of account.devices) {
    const [existing] = await db.query<RegisteredDevice>(
      "SELECT * FROM registered_devices WHERE customer_id = $1 AND mac_address = $2::macaddr AND status = 'active'",
      [customer.id, d.mac]);
    if (existing) continue;
    const result = await registerDevice(db, { customerId: customer.id, macAddress: d.mac, label: d.label });
    if (!result.ok) throw new Error(`fixture ${account.key}: device ${d.mac} not registered (${result.reason})`);
  }
  return db.query<RegisteredDevice>(
    "SELECT * FROM registered_devices WHERE customer_id = $1 AND status = 'active' ORDER BY slot", [customer.id]);
}

/** First verified connection (starts trial 1) and the full 60 minutes used over two sessions. */
async function ensureTrialUsed(db: Db, customer: Customer, devices: RegisteredDevice[], key: FixtureKey) {
  const [fresh] = await db.query<Customer>("SELECT * FROM customers WHERE id = $1", [customer.id]);
  if (fresh.trial_cycle_count === 0) await connectDevice(db, { customerId: customer.id, deviceId: devices[0].id });
  const first = Math.floor(TRIAL_ALLOWANCE_SECONDS * (2 / 3));
  await recordUsage(db, { customerId: customer.id, idempotencyKey: `fixture:${key}:trial-1:session-1`,
    connectedSeconds: first, dataBytes: 0 });
  await recordUsage(db, { customerId: customer.id, idempotencyKey: `fixture:${key}:trial-1:session-2`,
    connectedSeconds: TRIAL_ALLOWANCE_SECONDS - first, dataBytes: 0 });
}

const fixtureVerifier: PaymentVerifier = async (_provider, reference) => ({
  status: "success", reference, amountMinor: FIXTURE_NOMINAL_AMOUNT_MINOR, currency: "NGN",
});

/** Keeps exactly one active, in-validity fixture package on the paid fixture account. */
async function ensurePaidPackage(db: Db, customer: Customer) {
  const now = new Date();
  const paid = await db.query<Entitlement>(
    "SELECT * FROM entitlements WHERE customer_id = $1 AND source_type = 'paid' AND status = 'active'", [customer.id]);
  if (paid.some((e) => e.valid_until && e.valid_until > now)) return;
  // A long-lived local DB can outlive the 7-day validity: end it through the real contract.
  for (const e of paid) await expireEntitlement(db, { entitlementId: e.id, at: now });

  const [pkg] = await db.query<Package>("SELECT * FROM packages WHERE code = $1", [PAID_FIXTURE_PACKAGE_CODE]);
  if (!pkg) throw new Error(`fixture package ${PAID_FIXTURE_PACKAGE_CODE} missing (run npm run db:seed)`);
  const [{ n }] = await db.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM payment_transactions WHERE customer_id = $1 AND kind = 'charge'", [customer.id]);
  const reference = `FIXTURE-PAID-ACTIVE-${String(n + 1).padStart(4, "0")}`;
  await db.query(
    `INSERT INTO payment_transactions
       (customer_id, package_id, provider, provider_mode, provider_reference, amount_minor, currency, status)
     VALUES ($1, $2, $3, 'test', $4, $5, 'NGN', 'pending') ON CONFLICT DO NOTHING`,
    [customer.id, pkg.id, FIXTURE_PAYMENT_PROVIDER, reference, FIXTURE_NOMINAL_AMOUNT_MINOR]);
  await ingestPaymentWebhook(db, {
    provider: FIXTURE_PAYMENT_PROVIDER, eventType: "charge.success", reference,
    idempotencyKey: `${FIXTURE_PAYMENT_PROVIDER}:charge.success:${reference}`, signatureValid: true,
    payload: { fixture: true, note: "ILLUSTRATIVE FIXTURE: local test_stub payment, no money collected", reference },
  }, fixtureVerifier);
  await recordUsage(db, { customerId: customer.id, idempotencyKey: `fixture:paid-active:${reference}:usage-1`,
    ...PAID_FIXTURE_USAGE });
}

async function build(db: Db): Promise<Record<FixtureKey, string>> {
  await ensureCatalogueSeeded(db);
  const ids = {} as Record<FixtureKey, string>;
  for (const key of FIXTURE_KEYS) {
    const account = FIXTURE_ACCOUNTS[key];
    const customer = await ensureCustomer(db, account);
    const devices = await ensureDevices(db, customer, account);
    await ensureTrialUsed(db, customer, devices, key);
    if (key === "paid-active") await ensurePaidPackage(db, customer);
    ids[key] = customer.id;
  }
  return ids;
}

const inFlight = new WeakMap<Db, Promise<Record<FixtureKey, string>>>();

/** Builds (or re-uses) both fixture accounts and returns their customer ids. */
export function ensureFixtureAccounts(db: Db): Promise<Record<FixtureKey, string>> {
  const previous = inFlight.get(db) ?? Promise.resolve({} as Record<FixtureKey, string>);
  const next = previous.catch(() => undefined).then(() => build(db));
  inFlight.set(db, next);
  return next;
}
