// npm run db:validate — applies every migration and the seed to a throwaway in-memory
// PostgreSQL (PGlite) and checks, with RAW SQL (bypassing the TypeScript contract), that
// the schema itself rejects the things the business rules forbid.
import { createPgliteDb } from "../src/db/client.ts";
import { migrate, seed } from "../src/db/migrate.ts";
import { TABLE_NAMES } from "../src/db/types.ts";

const db = await createPgliteDb();
const [{ server_version }] = await db.query<{ server_version: string }>("SHOW server_version");
console.log(`PGlite in-memory PostgreSQL ${server_version}`);
for (const f of [...(await migrate(db)), ...(await seed(db))]) console.log(`applied ${f.name}`);

const actual = (await db.query<{ table_name: string }>(
  `SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name <> 'schema_migrations' ORDER BY 1`)).map((r) => r.table_name);
const missing = TABLE_NAMES.filter((t) => !actual.includes(t));
const extra = actual.filter((t) => !(TABLE_NAMES as readonly string[]).includes(t));
if (missing.length || extra.length) throw new Error(`table mismatch missing=${missing} extra=${extra}`);
console.log(`tables: ${actual.length}/20 Version 1.1 tables present`);

let failures = 0;
async function mustFail(label: string, sql: string) {
  await db.exec("SAVEPOINT s");
  try {
    await db.exec(sql);
    console.log(`FAIL  ${label} (statement was accepted)`);
    failures++;
  } catch (e) {
    console.log(`ok    ${label} -> rejected: ${(e as Error).message.split("\n")[0]}`);
  }
  await db.exec("ROLLBACK TO SAVEPOINT s");
}
async function mustPass(label: string, sql: string) {
  await db.exec(sql);
  console.log(`ok    ${label}`);
}

const C = "00000000-0000-0000-0000-000000000001";
const P = "00000000-0000-0000-0000-0000000000a1";
const E = "00000000-0000-0000-0000-0000000000e1";

await db.exec("BEGIN");
// Dev-only sample rows: +234 000… is not a real number. The TEST package and its 12345 kobo
// amount are fictional test data inserted inside this rolled-back transaction, not a price.
await db.exec(`
  INSERT INTO packages (code, name, package_type, time_allowance_seconds, validity_seconds, price_minor, approval_status, notes)
    VALUES ('TEST-FICTIONAL', 'Fictional test package', 'time', 3600, 86400, 12345, 'fixture', 'FICTIONAL TEST DATA');
  INSERT INTO customers (id, phone_e164, phone_verified_at, trial_status)
    VALUES ('${C}', '+2340000000001', now(), 'payment_required');
  INSERT INTO registered_devices (customer_id, slot, mac_address) VALUES
    ('${C}', 1, '02:00:00:00:00:01'), ('${C}', 2, '02:00:00:00:00:02');
  INSERT INTO trial_cycles (customer_id, cycle_number, issued_reason, status, started_at, used_seconds, exhausted_at)
    VALUES ('${C}', 1, 'first_registration', 'exhausted', now(), 3600, now());
  INSERT INTO payment_transactions (id, customer_id, package_id, provider, provider_reference, amount_minor, currency, status)
    SELECT '${P}', '${C}', id, 'test_stub', 'DEV-REF-0001', 12345, 'NGN', 'pending' FROM packages WHERE code = 'TEST-FICTIONAL';
`);

await mustFail("third active device (trigger: device_limit_reached)",
  `INSERT INTO registered_devices (customer_id, slot, mac_address) VALUES ('${C}', 1, '02:00:00:00:00:03')`);
await mustFail("device slot 3", `INSERT INTO registered_devices (customer_id, slot, mac_address) VALUES ('${C}', 3, '02:00:00:00:00:03')`);
await mustFail("duplicate payment reference",
  `INSERT INTO payment_transactions (customer_id, package_id, provider, provider_reference, amount_minor, currency)
   SELECT '${C}', id, 'paystack', 'DEV-REF-0001', 12345, 'NGN' FROM packages WHERE code = 'TEST-FICTIONAL'`);
await mustFail("payment success without matching server verification",
  `UPDATE payment_transactions SET status = 'success', settled_at = now() WHERE id = '${P}'`);
await mustFail("payment success with a verified amount mismatch",
  `UPDATE payment_transactions SET status = 'success', verified_status = 'success', verified_amount_minor = 1,
     verified_currency = 'NGN', verified_at = now(), settled_at = now() WHERE id = '${P}'`);
await mustFail("paid entitlement from an unverified payment",
  `INSERT INTO entitlements (customer_id, source_type, payment_transaction_id, package_id, time_allowance_seconds, valid_until)
   SELECT '${C}', 'paid', '${P}', id, 3600, now() + interval '1 day' FROM packages WHERE code = 'TEST-FICTIONAL'`);
await mustFail("second first-registration trial",
  `INSERT INTO trial_cycles (customer_id, cycle_number, issued_reason) VALUES ('${C}', 1, 'first_registration')`);
await mustFail("trial issued for a payment (no such reason exists)",
  `INSERT INTO trial_cycles (customer_id, cycle_number, issued_reason) VALUES ('${C}', 2, 'payment_success')`);

await mustPass("verified payment with exact amount/currency accepted",
  `UPDATE payment_transactions SET status = 'success', verified_status = 'success', verified_amount_minor = 12345,
     verified_currency = 'NGN', verified_at = now(), settled_at = now() WHERE id = '${P}'`);
await mustFail("edit a settled payment", `UPDATE payment_transactions SET status = 'failed' WHERE id = '${P}'`);
await mustFail("delete a settled payment", `DELETE FROM payment_transactions WHERE id = '${P}'`);
await mustFail("reversal larger than the charge",
  `INSERT INTO payment_transactions (customer_id, kind, reverses_transaction_id, provider, provider_reference, amount_minor, currency)
   VALUES ('${C}', 'reversal', '${P}', 'test_stub', 'DEV-REV-BIG', 99999, 'NGN')`);
await mustFail("trial entitlement linked to a payment",
  `INSERT INTO entitlements (customer_id, source_type, payment_transaction_id, trial_cycle_id, time_allowance_seconds)
   SELECT '${C}', 'trial', '${P}', id, 3600 FROM trial_cycles LIMIT 1`);

await mustPass("paid entitlement + single ledger credit from the verified payment accepted", `
  INSERT INTO entitlements (id, customer_id, source_type, payment_transaction_id, package_id, time_allowance_seconds, valid_until)
    SELECT '${E}', '${C}', 'paid', '${P}', id, 3600, now() + interval '1 day' FROM packages WHERE code = 'TEST-FICTIONAL';
  INSERT INTO entitlement_ledger (entitlement_id, customer_id, entry_type, time_seconds_delta, payment_transaction_id, idempotency_key)
    VALUES ('${E}', '${C}', 'credit', 3600, '${P}', 'credit:payment:${P}');`);
await mustFail("second ledger credit for the same payment",
  `INSERT INTO entitlement_ledger (entitlement_id, customer_id, entry_type, time_seconds_delta, payment_transaction_id, idempotency_key)
   VALUES ('${E}', '${C}', 'credit', 3600, '${P}', 'credit:retry')`);
await mustFail("usage beyond the allowance", `UPDATE entitlements SET time_used_seconds = 3601 WHERE id = '${E}'`);
await mustFail("edit a ledger row", `UPDATE entitlement_ledger SET time_seconds_delta = 7200`);
await mustFail("delete a ledger row", `DELETE FROM entitlement_ledger`);
await mustPass("first webhook delivery credited", `
  INSERT INTO payment_webhooks (provider, event_type, idempotency_key, signature_valid, payload, payload_sha256, payment_transaction_id, processing_result)
  VALUES ('test_stub', 'charge.success', 'k1', true, '{}', 'x', '${P}', 'credited')`);
await mustFail("second credited delivery for the same idempotency key", `
  INSERT INTO payment_webhooks (provider, event_type, idempotency_key, signature_valid, payload, payload_sha256, payment_transaction_id, processing_result)
  VALUES ('test_stub', 'charge.success', 'k1', true, '{}', 'x', '${P}', 'credited')`);
await mustFail("later trial while the paid allowance is still active",
  `INSERT INTO trial_cycles (customer_id, cycle_number, issued_reason, triggering_entitlement_id)
   VALUES ('${C}', 2, 'paid_allowance_exhausted', '${E}')`);
await mustFail("fixture package marked sellable", `UPDATE packages SET is_sellable = true WHERE code = 'FIXTURE-STARTER'`);
await mustPass("later trial accepted only after the paid allowance was exhausted", `
  UPDATE entitlements SET status = 'exhausted', time_used_seconds = 3600, ended_at = now(), ended_reason = 'time_exhausted' WHERE id = '${E}';
  INSERT INTO trial_cycles (customer_id, cycle_number, issued_reason, triggering_entitlement_id) VALUES ('${C}', 2, 'paid_allowance_exhausted', '${E}');`);
await db.exec("ROLLBACK");

const [fx] = await db.query<{ n: number; labelled: number }>(
  `SELECT count(*) AS n,
          count(*) FILTER (WHERE NOT is_sellable AND price_minor IS NULL AND name ILIKE '%illustrative fixture%'
                             AND notes ILIKE 'ILLUSTRATIVE FIXTURE%') AS labelled
     FROM packages WHERE approval_status = 'fixture'`);
console.log(`seed: ${fx.n} fixture packages, ${fx.labelled} labelled illustrative / unpriced / not sellable`);
if (fx.n === 0 || fx.n !== fx.labelled) failures++;
await db.close();
if (failures) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("SQL validation passed");
