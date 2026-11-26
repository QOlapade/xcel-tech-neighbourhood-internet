// Applies db/migrations/*.sql and db/seeds/*.sql to a throwaway in-memory PostgreSQL
// (PGlite, PostgreSQL compiled to WASM; no server, no network, nothing persisted),
// then checks a few constraints the architecture depends on.
// This is a P2-DEV-01 smoke check, not the full schema test suite (P2-DEV-02).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";

const root = new URL("..", import.meta.url).pathname;
const db = new PGlite();
const { rows: [{ server_version }] } = await db.query("SHOW server_version");
console.log(`PGlite in-memory PostgreSQL ${server_version}`);

for (const dir of ["db/migrations", "db/seeds"]) {
  for (const file of readdirSync(join(root, dir)).filter((f) => f.endsWith(".sql")).sort()) {
    await db.exec(readFileSync(join(root, dir, file), "utf8"));
    console.log(`applied ${dir}/${file}`);
  }
}

const expected = [
  "customers", "phone_verifications", "registered_devices", "device_events", "packages",
  "package_rules", "payment_transactions", "payment_webhooks", "entitlements", "entitlement_ledger",
  "trial_cycles", "trial_history", "radius_users", "radius_sessions", "access_points",
  "network_events", "usage_records", "service_health", "admin_users", "audit_logs",
];
const { rows } = await db.query(
  "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1",
);
const actual = rows.map((r) => r.table_name);
const missing = expected.filter((t) => !actual.includes(t));
const extra = actual.filter((t) => !expected.includes(t));
if (missing.length || extra.length) throw new Error(`table mismatch missing=${missing} extra=${extra}`);
console.log(`tables: ${actual.length}/20 Version 1.1 modules present`);

let failures = 0;
async function mustFail(label, sql) {
  await db.exec("SAVEPOINT s");
  try {
    await db.exec(sql);
    console.log(`FAIL  ${label} (statement was accepted)`);
    failures++;
  } catch (e) {
    console.log(`ok    ${label} -> rejected: ${e.message.split("\n")[0]}`);
  }
  await db.exec("ROLLBACK TO SAVEPOINT s");
}

await db.exec("BEGIN");
// Dev-only sample rows (+234 000... is not a real number; 10000 kobo is a test amount, not a price).
await db.exec(`
  INSERT INTO customers (id, phone_e164, phone_verified_at, trial_status)
    VALUES ('00000000-0000-0000-0000-000000000001', '+2340000000001', now(), 'payment_required');
  INSERT INTO registered_devices (customer_id, slot, mac_address) VALUES
    ('00000000-0000-0000-0000-000000000001', 1, '02:00:00:00:00:01'),
    ('00000000-0000-0000-0000-000000000001', 2, '02:00:00:00:00:02');
  INSERT INTO trial_cycles (customer_id, cycle_number, issued_reason, status, started_at, used_seconds, exhausted_at)
    VALUES ('00000000-0000-0000-0000-000000000001', 1, 'first_registration', 'exhausted', now(), 3600, now());
  INSERT INTO payment_transactions (id, customer_id, package_id, provider, provider_reference, amount_minor, currency)
    SELECT '00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000001', id, 'test_stub', 'DEV-REF-0001', 10000, 'NGN'
    FROM packages WHERE code = 'FIXTURE-STARTER';
`);

await mustFail("third active device for one account",
  `INSERT INTO registered_devices (customer_id, slot, mac_address) VALUES ('00000000-0000-0000-0000-000000000001', 3, '02:00:00:00:00:03')`);
await mustFail("third active device reusing an occupied slot",
  `INSERT INTO registered_devices (customer_id, slot, mac_address) VALUES ('00000000-0000-0000-0000-000000000001', 1, '02:00:00:00:00:03')`);
await mustFail("duplicate payment reference",
  `INSERT INTO payment_transactions (customer_id, package_id, provider, provider_reference, amount_minor, currency)
   SELECT '00000000-0000-0000-0000-000000000001', id, 'test_stub', 'DEV-REF-0001', 10000, 'NGN' FROM packages WHERE code = 'FIXTURE-STARTER'`);
await mustFail("mark payment success without matching server verification",
  `UPDATE payment_transactions SET status = 'success', settled_at = now() WHERE provider_reference = 'DEV-REF-0001'`);
await mustFail("paid entitlement from an unverified payment",
  `INSERT INTO entitlements (customer_id, source_type, payment_transaction_id, package_id, time_allowance_seconds, valid_until)
   SELECT '00000000-0000-0000-0000-000000000001', 'paid', '00000000-0000-0000-0000-0000000000a1', id, 3600, now() + interval '1 day'
   FROM packages WHERE code = 'FIXTURE-STARTER'`);
await mustFail("second first-registration trial for the same customer",
  `INSERT INTO trial_cycles (customer_id, cycle_number, issued_reason) VALUES ('00000000-0000-0000-0000-000000000001', 1, 'first_registration')`);

// Verified success (amounts match) is allowed; then the row is frozen.
await db.exec(`UPDATE payment_transactions SET status = 'success', verified_status = 'success',
  verified_amount_minor = 10000, verified_currency = 'NGN', verified_at = now(), settled_at = now()
  WHERE provider_reference = 'DEV-REF-0001'`);
console.log("ok    verified payment with exact amount/currency accepted");
await mustFail("edit a settled payment", `UPDATE payment_transactions SET amount_minor = 1 WHERE provider_reference = 'DEV-REF-0001'`);
await mustFail("delete a settled payment", `DELETE FROM payment_transactions WHERE provider_reference = 'DEV-REF-0001'`);
await mustFail("trial entitlement linked to a payment (payment never issues a trial)",
  `INSERT INTO entitlements (customer_id, source_type, payment_transaction_id, trial_cycle_id, time_allowance_seconds)
   SELECT '00000000-0000-0000-0000-000000000001', 'trial', '00000000-0000-0000-0000-0000000000a1', id, 3600 FROM trial_cycles LIMIT 1`);

await db.exec(`INSERT INTO entitlements (id, customer_id, source_type, payment_transaction_id, package_id, time_allowance_seconds, valid_until)
  SELECT '00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-000000000001', 'paid', '00000000-0000-0000-0000-0000000000a1', id, 3600, now() + interval '1 day'
  FROM packages WHERE code = 'FIXTURE-STARTER';
  INSERT INTO entitlement_ledger (entitlement_id, customer_id, entry_type, time_seconds_delta, payment_transaction_id, idempotency_key)
  VALUES ('00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-000000000001', 'credit', 3600, '00000000-0000-0000-0000-0000000000a1', 'credit:DEV-REF-0001');`);
console.log("ok    paid entitlement + single ledger credit from verified payment accepted");
await mustFail("second ledger credit for the same payment (duplicate webhook)",
  `INSERT INTO entitlement_ledger (entitlement_id, customer_id, entry_type, time_seconds_delta, payment_transaction_id, idempotency_key)
   VALUES ('00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-000000000001', 'credit', 3600, '00000000-0000-0000-0000-0000000000a1', 'credit:DEV-REF-0001:retry')`);
await mustFail("edit a ledger row", `UPDATE entitlement_ledger SET time_seconds_delta = 7200`);
await mustFail("later trial while the paid allowance is still active",
  `INSERT INTO trial_cycles (customer_id, cycle_number, issued_reason, triggering_entitlement_id)
   VALUES ('00000000-0000-0000-0000-000000000001', 2, 'paid_allowance_exhausted', '00000000-0000-0000-0000-0000000000e1')`);
await mustFail("fixture package marked sellable", `UPDATE packages SET is_sellable = true WHERE code = 'FIXTURE-STARTER'`);

await db.exec(`UPDATE entitlements SET status = 'exhausted', time_used_seconds = 3600, ended_at = now(), ended_reason = 'time_exhausted'
  WHERE id = '00000000-0000-0000-0000-0000000000e1';
  INSERT INTO trial_cycles (customer_id, cycle_number, issued_reason, triggering_entitlement_id)
  VALUES ('00000000-0000-0000-0000-000000000001', 2, 'paid_allowance_exhausted', '00000000-0000-0000-0000-0000000000e1');`);
console.log("ok    later trial accepted only after the paid allowance was exhausted");
await db.exec("ROLLBACK");

const fixtures = await db.query("SELECT count(*)::int AS n FROM packages WHERE approval_status = 'fixture' AND NOT is_sellable AND price_minor IS NULL");
console.log(`seed: ${fixtures.rows[0].n} illustrative fixture packages (unpriced, not sellable)`);
await db.close();
if (failures) { console.error(`${failures} check(s) failed`); process.exit(1); }
console.log("SQL validation passed");
