// LOCAL DEVELOPMENT fixture data for the admin console (P2-DEV-07), so the walkthrough and the
// screenshots show a populated console built from REAL recorded rows. Gated: only when
// devFixturesEnabled() (npm run dev, or DEV_FIXTURE_VIEWER=1) or ADMIN_LOCAL_DEV_SEED=1, and only
// after an admin has signed in. Never on a real deployment.
//
// Everything is created through the existing contracts (no hand-written balances or statuses):
//  * the two P2-DEV-04 fixture accounts (ensureFixtureAccounts): trial-exhausted + paid fixture;
//  * Fixture customer C (+234 000 999 0003, not a real number): one device, an Acct-Start
//    through the P2-DEV-05 engine (starts the first trial, one open RADIUS session, no usage
//    charged), and one test_stub payment whose server verification reported a DIFFERENT amount,
//    so P2-DEV-06 flagged it (payment.amount_mismatch) and credited nothing.
// The flagged charge carries the same NOMINAL 1 kobo placeholder as the P2-DEV-04 fixture: no
// money moves, it is not a price. Idempotent.
import type { Db } from "../db/client.ts";
import { registerDevice } from "../db/devices.ts";
import { ingestPaymentWebhook } from "../db/payments.ts";
import type { Customer, Package, RegisteredDevice } from "../db/types.ts";
import { startDeviceSession } from "../engine/engine.ts";
import { devFixturesEnabled } from "../customer/dev-fixtures.ts";
import { ensureFixtureAccounts, FIXTURE_NOMINAL_AMOUNT_MINOR, PAID_FIXTURE_PACKAGE_CODE } from "../customer/fixtures.ts";

export const ADMIN_FIXTURE_PHONE = "+2340009990003";
export const ADMIN_FIXTURE_REFERENCE = "FIXTURE-ADMIN-AMOUNT-MISMATCH-0001";
export const ADMIN_FIXTURE_SESSION = "FIXTURE-ADMIN-SESSION-0001";

export function adminDevSeedEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return devFixturesEnabled(env) || env.ADMIN_LOCAL_DEV_SEED === "1";
}

async function build(db: Db): Promise<void> {
  await ensureFixtureAccounts(db);
  await db.query(
    `INSERT INTO customers (phone_e164, phone_verified_at, display_name) VALUES ($1, now(), $2)
     ON CONFLICT (phone_e164) DO NOTHING`, [ADMIN_FIXTURE_PHONE, "Fixture customer C (trial active, flagged test payment)"]);
  const [c] = await db.query<Customer>("SELECT * FROM customers WHERE phone_e164 = $1", [ADMIN_FIXTURE_PHONE]);
  let [device] = await db.query<RegisteredDevice>(
    "SELECT * FROM registered_devices WHERE customer_id = $1 AND status = 'active' ORDER BY slot LIMIT 1", [c.id]);
  if (!device) {
    const reg = await registerDevice(db, { customerId: c.id, macAddress: "02:f1:00:00:00:c1", label: "Phone (fixture)" });
    if (!reg.ok) throw new Error(`admin fixture device not registered (${reg.reason})`);
    device = reg.device;
  }
  const [session] = await db.query("SELECT 1 FROM radius_sessions WHERE acct_session_id = $1", [ADMIN_FIXTURE_SESSION]);
  if (!session) {
    const start = await startDeviceSession(db, { customerId: c.id, deviceId: device.id, acctSessionId: ADMIN_FIXTURE_SESSION, at: new Date() });
    if (!start.ok) throw new Error(`admin fixture session not started (${start.reason})`);
  }
  const [pkg] = await db.query<Package>("SELECT * FROM packages WHERE code = $1", [PAID_FIXTURE_PACKAGE_CODE]);
  await db.query(
    `INSERT INTO payment_transactions (customer_id, package_id, provider, provider_mode, provider_reference, amount_minor, currency, status)
     VALUES ($1, $2, 'test_stub', 'test', $3, $4, 'NGN', 'pending') ON CONFLICT DO NOTHING`,
    [c.id, pkg.id, ADMIN_FIXTURE_REFERENCE, FIXTURE_NOMINAL_AMOUNT_MINOR]);
  const [flagged] = await db.query(
    `SELECT 1 FROM audit_logs a JOIN payment_transactions t ON t.id::text = a.entity_id
      WHERE t.provider_reference = $1 AND a.action = 'payment.amount_mismatch'`, [ADMIN_FIXTURE_REFERENCE]);
  if (!flagged) {
    await ingestPaymentWebhook(db, {
      provider: "test_stub", eventType: "charge.success", reference: ADMIN_FIXTURE_REFERENCE,
      idempotencyKey: `test_stub:charge.success:${ADMIN_FIXTURE_REFERENCE}`, signatureValid: true,
      payload: { fixture: true, note: "ILLUSTRATIVE FIXTURE: local test_stub payment with a mismatched verified amount, no money", reference: ADMIN_FIXTURE_REFERENCE },
    }, async (_p, reference) => ({ status: "success", reference, amountMinor: FIXTURE_NOMINAL_AMOUNT_MINOR + 1, currency: "NGN" }));
  }
}

const inFlight = new WeakMap<Db, Promise<void>>();

export function ensureAdminDevFixtures(db: Db): Promise<void> {
  const previous = inFlight.get(db) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => build(db));
  inFlight.set(db, next);
  return next;
}
