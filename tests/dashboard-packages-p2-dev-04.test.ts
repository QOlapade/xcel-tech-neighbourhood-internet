// P2-DEV-04: customer dashboard (trial-exhausted + paid fixture account states) and the
// illustrative package catalogue, tested at the HTTP contract level (the exact handlers the
// Next.js routes and server pages call) on a FRESH in-memory PostgreSQL. No network calls.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { createPgliteDb, type Db } from "../src/db/client.ts";
import { migrate } from "../src/db/migrate.ts";
import { registerDevice } from "../src/db/devices.ts";
import type { Package } from "../src/db/types.ts";
import { devFixturesEnabled } from "../src/customer/dev-fixtures.ts";
import { formatData, formatDuration, formatWat } from "../src/customer/format.ts";
import { ensureFixtureAccounts, FIXTURE_ACCOUNTS } from "../src/customer/fixtures.ts";
import {
  customerContext, handleCheckout, handleDashboard, handlePackages, type CustomerContext,
} from "../src/customer/handlers.ts";
import { toPackageView } from "../src/customer/packages.ts";
import { DevStubOtpProvider } from "../src/otp/dev-stub.ts";
import { normalizePhone } from "../src/portal/phone.ts";
import { createSessionToken, SESSION_COOKIE } from "../src/portal/session.ts";
import { count, createCustomer, freshDb, nextMac } from "./helpers.ts";

const SECRET = "test-only-session-secret";

function makeCtx(db: Db, env: Record<string, string | undefined> = { NODE_ENV: "development" }): CustomerContext {
  const stub = new DevStubOtpProvider({ exposeCode: true, log: () => {} });
  return customerContext({ db, otpProvider: () => stub, sessionSecret: () => SECRET, secureCookies: false }, env);
}

async function get(ctx: CustomerContext, path: string, cookie?: string) {
  const handler = path.startsWith("/api/packages") ? handlePackages : handleDashboard;
  const res = await handler(new Request(`http://portal.test${path}`, cookie ? { headers: { cookie } } : {}), ctx);
  return { status: res.status, body: await res.json() as any };
}

const PAYMENT_TABLES = ["payment_transactions", "payment_webhooks", "entitlements", "entitlement_ledger"];
async function paymentCounts(db: Db) {
  return Object.fromEntries(await Promise.all(PAYMENT_TABLES.map(async (t) => [t, await count(db, `SELECT count(*)::int AS n FROM ${t}`)])));
}

let realFetch: typeof fetch;
before(() => {
  realFetch = globalThis.fetch;
  globalThis.fetch = (() => { throw new Error("network call attempted during dashboard tests"); }) as typeof fetch;
});
after(() => { globalThis.fetch = realFetch; });

describe("P2-DEV-04 dashboard: trial-exhausted fixture account", () => {
  let db: Db; let ctx: CustomerContext; let body: any;
  before(async () => {
    db = await freshDb(); ctx = makeCtx(db);
    const res = await get(ctx, "/api/dashboard?fixture=trial-exhausted");
    assert.equal(res.status, 200);
    body = res.body;
  });
  after(() => db.close());

  it("is labelled as ILLUSTRATIVE FIXTURE DATA from the fixture viewer", () => {
    assert.equal(body.source, "fixture");
    assert.equal(body.fixture.key, "trial-exhausted");
    assert.equal(body.fixture.label, "ILLUSTRATIVE FIXTURE DATA");
    assert.equal(body.fixtureViewer.label, "LOCAL DEVELOPMENT FIXTURE VIEWER");
  });

  it("shows trial exhausted with 0 minutes, 0 MB and no active package", () => {
    assert.equal(body.account.trialStatus, "payment_required");
    assert.equal(body.status.code, "trial_exhausted");
    assert.equal(body.status.headline, "Trial exhausted");
    assert.equal(body.remainingMinutes, 0);
    assert.equal(body.remainingMinutesLabel, "0 min");
    assert.equal(body.remainingDataMb, 0);
    assert.equal(body.remainingDataLabel, "0 MB");
    assert.equal(body.activePackage, null);
    assert.equal(body.packageExpiryLabel, "No active package");
    assert.equal(body.trial.cycleCount, 1);
  });

  it("lists at most two registered devices with an unwrapped X / 2 counter", () => {
    assert.ok(body.devices.registered <= 2);
    assert.equal(body.devices.registered, 2);
    assert.equal(body.devices.counterLabel, "2 / 2");
    assert.deepEqual(body.devices.list.map((d: any) => d.macAddress), FIXTURE_ACCOUNTS["trial-exhausted"].devices.map((d) => d.mac));
    for (const d of body.devices.list) assert.equal(d.status, "active");
  });

  it("has trial history from the ledger, every row marked ILLUSTRATIVE FIXTURE, and no payments", () => {
    const types = body.transactions.map((t: any) => t.type).sort();
    // Per-minute debits are rolled up into "usage" rows (one per day per grant), never listed one by one.
    assert.equal(types.filter((t: string) => t === "credit").length, 1);
    assert.ok(types.includes("usage"));
    assert.ok(!types.some((t: string) => t.startsWith("debit_")));
    assert.ok(body.transactions.every((t: any) => t.isFixture && t.fixtureLabel === "ILLUSTRATIVE FIXTURE"));
    assert.equal(body.transactions.filter((t: any) => t.kind === "payment").length, 0);
  });

  it("includes the three DRAFT PLACEHOLDER COPY sections and keeps payments / access off", () => {
    assert.deepEqual(body.placeholders.map((p: any) => p.key), ["network_status", "support_contact", "terms"]);
    assert.ok(body.placeholders.every((p: any) => p.copyStatus === "DRAFT PLACEHOLDER COPY"));
    assert.equal(body.livePaymentsEnabled, false);
    assert.equal(body.liveAccessEnabled, false);
  });
});

describe("P2-DEV-04 dashboard: paid fixture account", () => {
  let db: Db; let ctx: CustomerContext; let body: any;
  before(async () => {
    db = await freshDb(); ctx = makeCtx(db);
    const res = await get(ctx, "/api/dashboard?fixture=paid-active");
    assert.equal(res.status, 200);
    body = res.body;
  });
  after(() => db.close());

  it("shows an active ILLUSTRATIVE FIXTURE package with positive minutes and data", () => {
    assert.equal(body.fixture.label, "ILLUSTRATIVE FIXTURE DATA");
    assert.equal(body.account.trialStatus, "paid_access");
    assert.equal(body.status.code, "paid_active");
    assert.equal(body.status.headline, "Active fixture package");
    assert.equal(body.remainingMinutes, 225); // 6 h fixture − 2 h 15 min used
    assert.equal(body.remainingDataMb, 1250); // 2 GB fixture − 750 MB used
    assert.equal(body.remainingDataLabel, "1.25 GB");
    assert.equal(body.activePackage.code, "FIXTURE-COMBINED");
    assert.equal(body.activePackage.priceSource, "illustrative_fixture");
    assert.match(body.activePackage.priceSourceLabel, /ILLUSTRATIVE FIXTURE/);
  });

  it("has a valid expiry in the future, shown in WAT", () => {
    const expires = new Date(body.activePackage.expiresAt);
    assert.ok(expires.getTime() > Date.now());
    assert.ok(expires.getTime() <= Date.now() + 7 * 86400_000 + 60_000);
    assert.match(body.activePackage.expiresAtLabel, / WAT$/);
    assert.equal(body.packageExpiryLabel, `Expires ${body.activePackage.expiresAtLabel}`);
  });

  it("has two devices sharing the balance", () => {
    assert.equal(body.devices.registered, 2);
    assert.equal(body.devices.counterLabel, "2 / 2");
  });

  it("shows fixture transaction history: test-stub payment (no amount shown), credits and debits", () => {
    const payments = body.transactions.filter((t: any) => t.kind === "payment");
    assert.equal(payments.length, 1);
    assert.equal(payments[0].type, "charge:success");
    assert.match(payments[0].detail, /test_stub \(test mode\)/);
    assert.equal(payments[0].amountLabel, "No money collected (test stub, not a price)");
    assert.doesNotMatch(JSON.stringify(body.transactions), /₦/);
    const ledger = body.transactions.filter((t: any) => t.kind === "ledger").map((t: any) => t.type).sort();
    assert.equal(ledger.filter((t: string) => t === "credit").length, 2);
    assert.ok(ledger.includes("usage"));
    assert.ok(!ledger.some((t: string) => t.startsWith("debit_")), "no per-minute rows");
    const usage = body.transactions.filter((t: any) => t.type === "usage");
    assert.ok(usage.every((u: any) => /^−/.test(u.change)), "usage rows show the summed amount used");
    assert.ok(body.transactions.every((t: any) => t.fixtureLabel === "ILLUSTRATIVE FIXTURE"));
  });

  it("re-viewing is idempotent (no extra payments, ledger rows or device events)", async () => {
    const before1 = await paymentCounts(db);
    const events = await count(db, "SELECT count(*)::int AS n FROM device_events");
    await get(ctx, "/api/dashboard?fixture=paid-active");
    await get(ctx, "/api/dashboard?fixture=trial-exhausted");
    await Promise.all([ensureFixtureAccounts(db), ensureFixtureAccounts(db)]);
    assert.deepEqual(await paymentCounts(db), before1);
    assert.equal(await count(db, "SELECT count(*)::int AS n FROM device_events"), events);
  });

  it("fixture phones cannot be used to sign in through the portal", () => {
    for (const a of Object.values(FIXTURE_ACCOUNTS)) assert.equal(normalizePhone(a.phoneE164).ok, false);
  });
});

describe("P2-DEV-04 dashboard: signed-in customer and viewer gating", () => {
  let db: Db;
  before(async () => { db = await freshDb(); });
  after(() => db.close());

  it("shows a signed-in portal customer's own state (new customer, eligible for the first trial)", async () => {
    const customer = await createCustomer(db);
    const reg = await registerDevice(db, { customerId: customer.id, macAddress: nextMac(), label: "My phone" });
    assert.ok(reg.ok);
    const cookie = `${SESSION_COOKIE}=${encodeURIComponent(createSessionToken(customer.id, SECRET))}`;
    const { status, body } = await get(makeCtx(db), "/api/dashboard", cookie);
    assert.equal(status, 200);
    assert.equal(body.source, "customer");
    assert.equal(body.authenticated, true);
    assert.equal(body.fixture, null);
    assert.equal(body.status.code, "new_customer");
    assert.equal(body.status.headline, "Eligible for first 60-minute free trial");
    assert.equal(body.devices.counterLabel, "1 / 2");
    assert.equal(body.remainingMinutes, 0);
    assert.equal(body.activePackage, null);
  });

  it("returns authenticated:false without a session", async () => {
    const { status, body } = await get(makeCtx(db), "/api/dashboard");
    assert.equal(status, 200);
    assert.equal(body.authenticated, false);
  });

  it("rejects unknown fixtures and disables the viewer under production without opt-in", async () => {
    assert.equal((await get(makeCtx(db), "/api/dashboard?fixture=vip")).status, 404);
    const prod = makeCtx(db, { NODE_ENV: "production" });
    const res = await get(prod, "/api/dashboard?fixture=paid-active");
    assert.equal(res.status, 403);
    assert.equal(res.body.error, "fixture_viewer_disabled");
    assert.equal(devFixturesEnabled({ NODE_ENV: "production", DEV_FIXTURE_VIEWER: "1" }), true);
    assert.equal(devFixturesEnabled({ NODE_ENV: "development" }), true);
  });
});

describe("P2-DEV-04 package catalogue", () => {
  let db: Db; let ctx: CustomerContext;
  before(async () => { db = await freshDb(); ctx = makeCtx(db); });
  after(() => db.close());

  it("lists the six seeded fixtures, every one non-sellable and badged ILLUSTRATIVE FIXTURE", async () => {
    const { status, body } = await get(ctx, "/api/packages");
    assert.equal(status, 200);
    assert.equal(body.packages.length, 6);
    assert.equal(body.livePaymentsEnabled, false);
    assert.equal(body.allPricesApproved, false);
    assert.match(body.notice, /ILLUSTRATIVE FIXTURES/);
    for (const p of body.packages) {
      assert.equal(p.isSellable, false, p.code);
      assert.equal(p.priceSource, "illustrative_fixture", p.code);
      assert.equal(p.priceSourceLabel, "ILLUSTRATIVE FIXTURE — NOT LIVE", p.code);
      assert.equal(p.isOfficialOffer, false, p.code);
      assert.equal(p.priceMinor, null, p.code);
      assert.match(p.priceLabel, /^Price not set/, p.code);
      assert.equal(p.checkout.enabled, false, p.code);
      assert.equal(p.checkout.buttonLabel, "Checkout closed (development build)");
      assert.ok(p.durationLabel && p.dataAllowanceLabel && p.validityLabel, p.code);
    }
    const combined = body.packages.find((p: any) => p.code === "FIXTURE-COMBINED");
    assert.deepEqual([combined.durationLabel, combined.dataAllowanceLabel, combined.validityLabel],
      ["6 hours", "2 GB", "7 days from activation"]);
    const starter = body.packages.find((p: any) => p.code === "FIXTURE-STARTER");
    assert.deepEqual([starter.durationLabel, starter.dataAllowanceLabel, starter.validityLabel],
      ["1 hour", "Not data-limited", "24 hours from activation"]);
  });

  it("seeds the illustrative fixtures idempotently when the packages table is empty (local dev only)", async () => {
    const empty = await createPgliteDb("memory://");
    try {
      await migrate(empty);
      const prod = makeCtx(empty, { NODE_ENV: "production" });
      assert.equal((await get(prod, "/api/packages")).body.packages.length, 0, "no auto-seed under production");
      const dev = makeCtx(empty);
      assert.equal((await get(dev, "/api/packages")).body.packages.length, 6);
      assert.equal((await get(dev, "/api/packages")).body.packages.length, 6);
      assert.equal(await count(empty, "SELECT count(*)::int AS n FROM packages"), 6);
    } finally {
      await empty.close();
    }
  });

  it("an illustrative ₦100 / ₦300 / ₦500 tariff is never presented as an approved offer", () => {
    for (const price of [10000, 30000, 50000]) {
      const view = toPackageView({ id: "x", code: `TEST-${price}`, name: "Fictional", package_type: "time",
        time_allowance_seconds: 3600, data_allowance_bytes: null, validity_seconds: 86400, price_minor: price,
        currency: "NGN", approval_status: "fixture", is_sellable: false, notes: null,
        created_at: new Date(), updated_at: new Date() } satisfies Package);
      assert.equal(view.priceSource, "illustrative_fixture");
      assert.equal(view.isOfficialOffer, false);
      assert.match(view.priceLabel, /^₦\d00 \(illustrative, not a real price\)$/);
      assert.equal(view.priceSourceLabel, "ILLUSTRATIVE FIXTURE — NOT LIVE");
    }
  });

  it("checkout is closed: POST /api/packages/checkout is refused and writes nothing", async () => {
    const before1 = await paymentCounts(db);
    const res = handleCheckout();
    assert.equal(res.status, 403);
    const body = await res.json() as any;
    assert.equal(body.error, "live_payments_closed");
    assert.equal(body.livePaymentsEnabled, false);
    assert.deepEqual(await paymentCounts(db), before1);
  });

  it("formats durations, decimal data sizes and WAT times", () => {
    assert.equal(formatDuration(13500), "3 hours 45 min");
    assert.equal(formatDuration(604800), "7 days");
    assert.equal(formatData(1_250_000_000), "1.25 GB");
    assert.equal(formatData(0), "0 MB");
    assert.equal(formatWat(new Date("2026-12-03T23:17:00Z")), "4 Dec 2026, 00:17 WAT");
  });
});

describe("P2-DEV-04 brand kit", () => {
  it("public/brand/xceltech still matches SHA256SUMS byte-for-byte", () => {
    const pub = join(import.meta.dirname, "..", "public", "brand", "xceltech");
    const sums = readFileSync(join(pub, "SHA256SUMS"), "utf8").trim().split("\n");
    assert.ok(sums.length >= 10);
    for (const line of sums) {
      const [hash, rel] = line.split(/\s+/);
      assert.equal(createHash("sha256").update(readFileSync(join(pub, rel))).digest("hex"), hash, rel);
    }
  });
});
