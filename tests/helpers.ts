// Test helpers. Every test file gets a FRESH in-memory PGlite database with all migrations
// and the illustrative seed applied. Customers use +234 000… numbers (not real). Test
// packages are FICTIONAL TEST DATA with made-up amounts, inserted only inside test databases.
import { createPgliteDb, type Db } from "../src/db/client.ts";
import { registerDevice } from "../src/db/devices.ts";
import { connectDevice, recordUsage } from "../src/db/entitlements.ts";
import { migrate, seed } from "../src/db/migrate.ts";
import type { PaymentVerifier, VerifiedPayment } from "../src/db/payments.ts";
import type { Customer, Package, PackageType } from "../src/db/types.ts";

export async function freshDb(): Promise<Db> {
  const db = await createPgliteDb("memory://");
  await migrate(db);
  await seed(db);
  return db;
}

let phoneCounter = 0;
export async function createCustomer(db: Db, opts: { verified?: boolean } = {}): Promise<Customer> {
  phoneCounter += 1;
  const phone = `+234000${String(phoneCounter).padStart(7, "0")}`;
  const [c] = await db.query<Customer>(
    "INSERT INTO customers (phone_e164, phone_verified_at) VALUES ($1, $2) RETURNING *",
    [phone, opts.verified === false ? null : new Date()]);
  return c;
}

let packageCounter = 0;
export async function createTestPackage(
  db: Db,
  opts: { type?: PackageType; timeSeconds?: number | null; dataBytes?: number | null; priceMinor?: number | null; validitySeconds?: number } = {},
): Promise<Package> {
  packageCounter += 1;
  const type = opts.type ?? "time";
  const time = opts.timeSeconds !== undefined ? opts.timeSeconds : type === "data" ? null : 3600;
  const data = opts.dataBytes !== undefined ? opts.dataBytes : type === "time" ? null : 1_000_000_000;
  const [p] = await db.query<Package>(
    `INSERT INTO packages (code, name, package_type, time_allowance_seconds, data_allowance_bytes, validity_seconds,
                           price_minor, approval_status, is_sellable, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'fixture', false, 'FICTIONAL TEST DATA - not a tariff') RETURNING *`,
    [`TEST-FICTIONAL-${packageCounter}`, `Fictional test package ${packageCounter}`, type, time, data,
      opts.validitySeconds ?? 86400, opts.priceMinor === undefined ? 12345 : opts.priceMinor]);
  return p;
}

/** Stub provider verification: returns whatever the test registered for a reference. */
export function stubVerifier(results: Record<string, VerifiedPayment>): PaymentVerifier & { calls: string[] } {
  const calls: string[] = [];
  const fn = async (_provider: string, reference: string) => {
    calls.push(reference);
    const r = results[reference];
    if (!r) throw new Error(`stub verifier has no result for ${reference}`);
    return r;
  };
  return Object.assign(fn, { calls });
}

export const success = (reference: string, amountMinor = 12345, currency = "NGN"): VerifiedPayment =>
  ({ status: "success", reference, amountMinor, currency });

export function webhook(reference: string, key = `test_stub:charge.success:${reference}`) {
  return {
    provider: "test_stub" as const,
    eventType: "charge.success",
    reference,
    idempotencyKey: key,
    signatureValid: true,
    payload: { event: "charge.success", data: { reference } },
  };
}

export async function count(db: Db, sql: string, params: unknown[] = []): Promise<number> {
  const [row] = await db.query<{ n: number }>(sql, params);
  return row.n;
}

/** Drives a new customer through the real contract to `payment_required` (first trial used up). */
export async function customerAfterTrial(db: Db): Promise<{ customer: Customer; deviceId: string }> {
  const customer = await createCustomer(db);
  const reg = await registerDevice(db, { customerId: customer.id, macAddress: nextMac() });
  if (!reg.ok) throw new Error(reg.reason);
  await connectDevice(db, { customerId: customer.id, deviceId: reg.device.id });
  await recordUsage(db, { customerId: customer.id, idempotencyKey: `trial-${customer.id}`, connectedSeconds: 3600, dataBytes: 0 });
  return { customer, deviceId: reg.device.id };
}

let macCounter = 0;
export function nextMac(): string {
  macCounter += 1;
  const hex = macCounter.toString(16).padStart(6, "0");
  return `02:aa:00:${hex.slice(0, 2)}:${hex.slice(2, 4)}:${hex.slice(4, 6)}`;
}
