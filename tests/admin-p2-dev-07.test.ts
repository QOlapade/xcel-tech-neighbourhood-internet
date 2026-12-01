// P2-DEV-07: private admin console and operations controls, tested at the HTTP contract level
// (the exact handlers the /api/admin/* Next.js routes call) on a FRESH in-memory PostgreSQL per
// suite with the illustrative seed. globalThis.fetch is trapped for the whole file: the
// disconnect stub, bandwidth settings and every other admin action must make ZERO network calls.
// Test payments are test_stub rows on FICTIONAL test packages inside throwaway databases.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import type { Db } from "../src/db/client.ts";
import { writeAudit } from "../src/db/common.ts";
import { registerDevice } from "../src/db/devices.ts";
import { recordUsage } from "../src/db/entitlements.ts";
import { ingestPaymentWebhook } from "../src/db/payments.ts";
import type { Package, PaymentTransaction } from "../src/db/types.ts";
import { recordAccountingTick, startDeviceSession } from "../src/engine/engine.ts";
import { handleCheckout, loadCatalogue, customerContext } from "../src/customer/handlers.ts";
import { createSessionToken, SESSION_COOKIE } from "../src/portal/session.ts";
import { createAdminUser, ensureBootstrapAdmin, type AdminContext } from "../src/admin/auth.ts";
import { ADMIN_FIXTURE_PHONE, ADMIN_FIXTURE_REFERENCE, adminDevSeedEnabled, ensureAdminDevFixtures } from "../src/admin/dev-seed.ts";
import { StubDisconnectHook } from "../src/admin/disconnect-hook.ts";
import { watDayBounds } from "../src/admin/figures.ts";
import * as H from "../src/admin/handlers.ts";
import { MFA_OPEN_DECISION_NOTE, NoopMfaHook } from "../src/admin/mfa-hook.ts";
import { hashAdminPassword, verifyAdminPassword } from "../src/admin/password.ts";
import { ADMIN_SESSION_COOKIE, adminSessionSecret, createAdminSessionToken } from "../src/admin/session.ts";
import { count, createCustomer, createTestPackage, customerAfterTrial, freshDb, nextMac, stubVerifier, success } from "./helpers.ts";

const ADMIN_SECRET = "test-only-admin-session-secret-p2dev07-0123456789";
const CUSTOMER_SECRET = "test-only-customer-session-secret-p2dev07";
const ADMIN_EMAIL = "owner@xceltech.test";
const ADMIN_PASSWORD = "correct horse battery staple";
const BASE = "http://admin.test";

let realFetch: typeof fetch;
before(() => {
  realFetch = globalThis.fetch;
  globalThis.fetch = (() => { throw new Error("NETWORK CALL attempted during P2-DEV-07 admin tests"); }) as typeof fetch;
});
after(() => { globalThis.fetch = realFetch; });

interface Harness { db: Db; ctx: AdminContext; hook: StubDisconnectHook; adminId: string }

async function harness(opts: { secureCookies?: boolean; now?: () => Date } = {}): Promise<Harness> {
  const db = await freshDb();
  const hook = new StubDisconnectHook();
  const ctx: AdminContext = {
    db, sessionSecret: () => ADMIN_SECRET, secureCookies: opts.secureCookies ?? false, mfaHook: new NoopMfaHook(),
    disconnectHook: hook, devSeed: false, now: opts.now,
  };
  const admin = await createAdminUser(db, { email: ADMIN_EMAIL, password: ADMIN_PASSWORD, displayName: "Test owner", role: "owner" });
  return { db, ctx, hook, adminId: admin.id };
}

type Handler = (r: Request, c: AdminContext, ...p: string[]) => Promise<Response>;

function req(path: string, method = "GET", body?: unknown, cookie?: string, headers: Record<string, string> = {}) {
  return new Request(`${BASE}${path}`, {
    method, headers: { "content-type": "application/json", host: "admin.test", ...(cookie ? { cookie } : {}), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function call(h: Harness, fn: Handler, path: string, method = "GET", body?: unknown, cookie?: string, ...params: string[]) {
  const res = await fn(req(path, method, body, cookie), h.ctx, ...params);
  return { status: res.status, body: await res.json() as any, setCookie: res.headers.get("set-cookie") };
}

async function login(h: Harness, email = ADMIN_EMAIL, password = ADMIN_PASSWORD) {
  const r = await call(h, H.handleAdminLogin, "/api/admin/login", "POST", { email, password });
  return { ...r, cookie: r.setCookie ? r.setCookie.split(";")[0] : "" };
}

const customerCookie = (customerId: string) => `${SESSION_COOKIE}=${encodeURIComponent(createSessionToken(customerId, CUSTOMER_SECRET))}`;

const UUID0 = "00000000-0000-4000-8000-000000000000";
const PROTECTED: [string, Handler, string, string[], unknown?][] = [
  ["GET /api/admin/session", H.handleAdminSession, "GET", []],
  ["GET /api/admin/overview", H.handleOverview, "GET", []],
  ["GET /api/admin/customers", H.handleListCustomers, "GET", []],
  ["GET /api/admin/customers/:id", H.handleInspectCustomer, "GET", [UUID0]],
  ["POST /api/admin/customers/:id/suspend", H.handleSuspendCustomer, "POST", [UUID0], { reason: "x" }],
  ["POST /api/admin/customers/:id/unsuspend", H.handleUnsuspendCustomer, "POST", [UUID0], { reason: "x" }],
  ["DELETE /api/admin/customers/:id/devices/:deviceId", H.handleRemoveDevice, "DELETE", [UUID0, UUID0], { reason: "x" }],
  ["POST /api/admin/customers/:id/disconnect", H.handleDisconnectCustomer, "POST", [UUID0], { reason: "x" }],
  ["GET /api/admin/packages", H.handleListPackages, "GET", []],
  ["POST /api/admin/packages", H.handleCreatePackage, "POST", [], { code: "X" }],
  ["PATCH /api/admin/packages/:id", H.handleUpdatePackage, "PATCH", [UUID0], { name: "x" }],
  ["GET /api/admin/payments", H.handleListPayments, "GET", []],
  ["POST /api/admin/payments/:id/reconcile", H.handleReconcilePayment, "POST", [UUID0], { resolution: "note_only", note: "x" }],
  ["POST /api/admin/payments/:id/reverse", H.handleReversePayment, "POST", [UUID0], { reason: "x" }],
  ["POST /api/admin/payments/:id/confirm-transfer", H.handleConfirmTransfer, "POST", [UUID0], { amountReceived: "1", note: "x" }],
  ["POST /api/admin/payments/:id/reject-transfer", H.handleRejectTransfer, "POST", [UUID0], { note: "x" }],
  ["POST /api/admin/customers/:id/reset-password", H.handleResetCustomerPassword, "POST", [UUID0], { reason: "x" }],
  ["POST /api/admin/devices/release", H.handleReleaseDeviceMac, "POST", [], { macAddress: "02:00:00:00:00:01", reason: "x" }],
  ["GET /api/admin/settings/bandwidth", H.handleGetBandwidth, "GET", []],
  ["PUT /api/admin/settings/bandwidth", H.handlePutBandwidth, "PUT", [], {}],
  ["GET /api/admin/reports/usage", H.handleUsageReport, "GET", []],
  ["GET /api/admin/audit-logs", H.handleAuditLogs, "GET", []],
];

/** Pending test_stub charge on a FICTIONAL test package, then a signed webhook verified by a stub. */
async function testPayment(db: Db, customerId: string, pkg: Package, reference: string, verified = success(reference, pkg.price_minor ?? 12345)) {
  await db.query(
    `INSERT INTO payment_transactions (customer_id, package_id, provider, provider_mode, provider_reference, amount_minor, currency, status)
     VALUES ($1, $2, 'test_stub', 'test', $3, $4, 'NGN', 'pending')`, [customerId, pkg.id, reference, pkg.price_minor]);
  const out = await ingestPaymentWebhook(db, {
    provider: "test_stub", eventType: "charge.success", reference, idempotencyKey: `test_stub:charge.success:${reference}`,
    signatureValid: true, payload: { test: true, reference },
  }, stubVerifier({ [reference]: verified }));
  const [p] = await db.query<PaymentTransaction>("SELECT * FROM payment_transactions WHERE provider_reference = $1", [reference]);
  return { outcome: out, payment: p };
}

const auditActions = async (db: Db) => (await db.query<{ action: string }>("SELECT action FROM audit_logs ORDER BY id")).map((r) => r.action);

// ---------------------------------------------------------------------------------------------

describe("P2-DEV-07 access control and admin authentication", () => {
  let h: Harness;
  before(async () => { h = await harness(); });

  it("every protected /api/admin/* route returns 401 without an admin session", async () => {
    for (const [label, fn, method, params, body] of PROTECTED) {
      const r = await call(h, fn, "/x", method, body, undefined, ...params);
      assert.equal(r.status, 401, label);
      assert.equal(r.body.error, "admin_auth_required", label);
    }
  });

  it("a valid customer portal session is refused (403) on every protected route", async () => {
    const c = await createCustomer(h.db);
    for (const [label, fn, method, params, body] of PROTECTED) {
      const r = await call(h, fn, "/x", method, body, customerCookie(c.id), ...params);
      assert.equal(r.status, 403, label);
      assert.equal(r.body.error, "customer_session_refused", label);
    }
    // A customer token copied into the admin cookie name does not verify either.
    const forged = `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(createSessionToken(c.id, ADMIN_SECRET))}`;
    assert.equal((await call(h, H.handleOverview, "/x", "GET", undefined, forged)).status, 401);
  });

  it("wrong password and unknown e-mail return 401 and are audited", async () => {
    const wrong = await login(h, ADMIN_EMAIL, "not the password at all");
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.error, "invalid_credentials");
    assert.equal(wrong.setCookie, null);
    const unknown = await login(h, "nobody@xceltech.test", ADMIN_PASSWORD);
    assert.equal(unknown.status, 401);
    const rows = await h.db.query<{ actor_type: string; admin_user_id: string | null; after_state: any }>(
      "SELECT actor_type, admin_user_id, after_state FROM audit_logs WHERE action = 'admin.login_failed' ORDER BY id");
    assert.equal(rows.length, 2);
    assert.deepEqual([rows[0].actor_type, rows[0].admin_user_id, rows[0].after_state.reason], ["admin", h.adminId, "wrong_password"]);
    assert.deepEqual([rows[1].actor_type, rows[1].admin_user_id, rows[1].after_state.reason], ["system", null, "unknown_email"]);
    assert.ok(!JSON.stringify(rows).includes("nobody@xceltech.test"), "unknown e-mail is not stored in clear");
  });

  it("valid login sets an HttpOnly SameSite=Strict admin cookie; logout clears it and revokes the token", async () => {
    const ok = await login(h);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.admin.email, ADMIN_EMAIL);
    assert.equal(ok.body.mfa.status, "not_configured");
    assert.equal(ok.body.mfa.note, MFA_OPEN_DECISION_NOTE);
    assert.match(ok.setCookie!, /^xt_admin_session=/);
    assert.match(ok.setCookie!, /; HttpOnly/);
    assert.match(ok.setCookie!, /; SameSite=Strict/);
    assert.match(ok.setCookie!, /; Path=\//);
    assert.doesNotMatch(ok.setCookie!, /Secure/); // secureCookies false in this harness (plain-http tests)
    const session = await call(h, H.handleAdminSession, "/api/admin/session", "GET", undefined, ok.cookie);
    assert.equal(session.status, 200);
    assert.equal(session.body.admin.role, "owner");
    assert.equal((await call(h, H.handleOverview, "/api/admin/overview", "GET", undefined, ok.cookie)).status, 200);

    const out = await call(h, H.handleAdminLogout, "/api/admin/logout", "POST", undefined, ok.cookie);
    assert.equal(out.status, 200);
    assert.equal(out.body.wasSignedIn, true);
    assert.match(out.setCookie!, /^xt_admin_session=; Path=\/; HttpOnly; SameSite=Strict; Max-Age=0/);
    // The old token is revoked server-side even if a client keeps sending it.
    assert.equal((await call(h, H.handleOverview, "/api/admin/overview", "GET", undefined, ok.cookie)).status, 401);
    const actions = await auditActions(h.db);
    assert.ok(actions.includes("admin.login") && actions.includes("admin.logout"));
    const [{ last_login_at }] = await h.db.query<{ last_login_at: Date | null }>("SELECT last_login_at FROM admin_users WHERE id = $1", [h.adminId]);
    assert.ok(last_login_at);
  });

  it("Secure cookie flag is set when secureCookies is on", async () => {
    const s = await harness({ secureCookies: true });
    assert.match((await login(s)).setCookie!, /; Secure$/);
  });

  it("five failed sign-ins lock the account's login (429) and the lockout is audited", async () => {
    const s = await harness();
    for (let i = 0; i < 5; i += 1) assert.equal((await login(s, ADMIN_EMAIL, `wrong-password-${i}`)).status, 401);
    const locked = await login(s);
    assert.equal(locked.status, 429);
    assert.equal(locked.body.error, "too_many_attempts");
    assert.ok((await auditActions(s.db)).includes("admin.login_locked"));
  });

  it("a viewer can read but not mutate; cross-origin mutations are refused", async () => {
    await createAdminUser(h.db, { email: "viewer@xceltech.test", password: ADMIN_PASSWORD, displayName: "Viewer", role: "viewer" });
    const v = await login(h, "viewer@xceltech.test");
    assert.equal((await call(h, H.handleListPackages, "/x", "GET", undefined, v.cookie)).status, 200);
    const create = await call(h, H.handleCreatePackage, "/x", "POST", { code: "DRAFT-VIEW" }, v.cookie);
    assert.equal(create.status, 403);
    assert.equal(create.body.error, "forbidden_role");
    const owner = await login(h);
    const res = await H.handleCreatePackage(req("/api/admin/packages", "POST", { code: "DRAFT-XO" }, owner.cookie, { origin: "http://evil.example" }), h.ctx);
    assert.equal(res.status, 403);
    assert.equal((await res.json() as any).error, "cross_origin_refused");
  });

  it("an expired or tampered admin token is refused", async () => {
    const { token } = createAdminSessionToken(h.adminId, ADMIN_SECRET, Date.now() - 9 * 3600 * 1000);
    assert.equal((await call(h, H.handleOverview, "/x", "GET", undefined, `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(token)}`)).status, 401);
    const good = await login(h);
    const tampered = good.cookie.replace(/.$/, (c) => (c === "A" ? "B" : "A"));
    assert.equal((await call(h, H.handleOverview, "/x", "GET", undefined, tampered)).status, 401);
  });

  it("passwords are scrypt hashes with a per-user salt; session secrets are isolated", () => {
    const a = hashAdminPassword(ADMIN_PASSWORD);
    const b = hashAdminPassword(ADMIN_PASSWORD);
    assert.match(a, /^scrypt\$N=16384,r=8,p=1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{86}$/);
    assert.notEqual(a, b);
    assert.ok(verifyAdminPassword(ADMIN_PASSWORD, a));
    assert.ok(!verifyAdminPassword("wrong", a));
    assert.throws(() => hashAdminPassword("short"));
    assert.throws(() => adminSessionSecret({ NODE_ENV: "production" }), /ADMIN_SESSION_SECRET must be set/);
    const same = "x".repeat(40);
    assert.throws(() => adminSessionSecret({ ADMIN_SESSION_SECRET: same, CUSTOMER_SESSION_SECRET: same }), /must differ/);
    assert.equal(adminSessionSecret({ ADMIN_SESSION_SECRET: ADMIN_SECRET }), ADMIN_SECRET);
  });

  it("bootstrap admin is created once from ADMIN_BOOTSTRAP_EMAIL / ADMIN_BOOTSTRAP_PASSWORD", async () => {
    const db = await freshDb();
    assert.equal((await ensureBootstrapAdmin(db, {})).status, "not_configured");
    const env = { ADMIN_BOOTSTRAP_EMAIL: "Boot@XcelTech.test", ADMIN_BOOTSTRAP_PASSWORD: "bootstrap-password-local-only" };
    assert.deepEqual(await ensureBootstrapAdmin(db, env), { status: "created", email: "boot@xceltech.test" });
    assert.deepEqual(await ensureBootstrapAdmin(db, { ...env, ADMIN_BOOTSTRAP_PASSWORD: "a-different-password" }), { status: "exists", email: "boot@xceltech.test" });
    const [u] = await db.query<{ role: string; password_hash: string }>("SELECT role, password_hash FROM admin_users");
    assert.equal(u.role, "owner");
    assert.ok(verifyAdminPassword(env.ADMIN_BOOTSTRAP_PASSWORD, u.password_hash), "existing password is not reset from env");
    assert.equal(await count(db, "SELECT count(*)::int AS n FROM audit_logs WHERE action = 'admin.bootstrap_created'"), 1);
    await assert.rejects(ensureBootstrapAdmin(await freshDb(), { ADMIN_BOOTSTRAP_EMAIL: "a@b.c", ADMIN_BOOTSTRAP_PASSWORD: "short" }));
  });
});

describe("P2-DEV-07 overview metrics come only from recorded rows", () => {
  it("an empty database shows zeros (no invented totals)", async () => {
    const h = await harness();
    const o = (await call(h, H.handleOverview, "/x", "GET", undefined, (await login(h)).cookie)).body;
    assert.equal(o.source, "recorded_database_rows");
    assert.equal(o.activeCustomers, 0);
    assert.equal(o.revenue.today.netMinor, 0);
    assert.equal(o.revenue.allTime.chargeCount, 0);
    assert.equal(o.devices.registeredActive, 0);
    assert.equal(o.devices.connectedNow, 0);
    assert.equal(o.dataConsumed.total.bytes, 0);
    assert.equal(o.revenue.label, "CONFIRMED BANK TRANSFERS + TEST PAYMENTS — CARD PAYMENTS (PAYSTACK) CLOSED");
    assert.equal(o.revenue.livePaymentsEnabled, false);
  });

  it("counts customers, devices, WAT-day revenue (charges minus reversals) and decimal data exactly", async () => {
    let clock = new Date();
    const h = await harness({ now: () => clock });
    const cookie = (await login(h)).cookie;
    const a = await customerAfterTrial(h.db);               // active, 1 device, trial used
    const b = await customerAfterTrial(h.db);               // will be suspended
    await createCustomer(h.db);                             // active, no device
    await registerDevice(h.db, { customerId: a.customer.id, macAddress: nextMac() }); // a: 2 devices
    await h.db.query("UPDATE customers SET account_status = 'suspended' WHERE id = $1", [b.customer.id]);
    const pkg = await createTestPackage(h.db, { type: "combined", timeSeconds: 7200, dataBytes: 2_000_000_000, priceMinor: 25000 });
    const p1 = await testPayment(h.db, a.customer.id, pkg, "XCEL-TEST-OV-1");
    const p2 = await testPayment(h.db, a.customer.id, pkg, "XCEL-TEST-OV-2");
    await testPayment(h.db, a.customer.id, pkg, "XCEL-TEST-OV-3", success("XCEL-TEST-OV-3", 1)); // amount mismatch: flagged, not revenue
    await recordUsage(h.db, { customerId: a.customer.id, idempotencyKey: "ov-u1", connectedSeconds: 600, dataBytes: 750_000_000 });
    const rev = await call(h, H.handleReversePayment, "/x", "POST", { reason: "test reversal" }, cookie, p2.payment.id);
    assert.equal(rev.status, 200);

    const o = (await call(h, H.handleOverview, "/x", "GET", undefined, cookie)).body;
    assert.equal(o.activeCustomers, 2);
    assert.equal(o.customers.suspended, 1);
    assert.equal(o.customers.total, 3);
    assert.equal(o.devices.registeredActive, 3);
    assert.equal(o.revenue.today.chargesMinor, 50000);
    assert.equal(o.revenue.today.reversalsMinor, 25000);
    assert.equal(o.revenue.today.netMinor, 25000);
    assert.equal(o.revenue.today.netLabel, "₦250");
    assert.equal(o.revenue.today.chargeCount, 2);
    assert.equal(o.revenue.livePaymentRows, 0);
    assert.equal(o.dataConsumed.total.bytes, 750_000_000);
    assert.equal(o.dataConsumed.total.mb, 750);
    assert.equal(o.dataConsumed.total.gb, 0.75);
    assert.equal(o.connectedTime.totalSeconds, 3600 * 2 + 600);
    assert.equal(o.openPaymentFlags, 1);
    // Cross-check every figure against raw SQL over the same rows.
    assert.equal(o.activeCustomers, await count(h.db, "SELECT count(*)::int AS n FROM customers WHERE account_status = 'active'"));
    assert.equal(o.devices.registeredActive, await count(h.db, "SELECT count(*)::int AS n FROM registered_devices WHERE status = 'active'"));
    assert.equal(o.dataConsumed.total.bytes, await count(h.db, "SELECT (-sum(data_bytes_delta))::int AS n FROM entitlement_ledger WHERE entry_type = 'debit_data'"));
    assert.ok(p1.outcome.result === "credited");

    // Tomorrow (WAT) nothing is "today", the all-time totals are unchanged.
    clock = new Date(Date.now() + 26 * 3600 * 1000);
    const later = (await call(h, H.handleOverview, "/x", "GET", undefined, cookie)).body;
    assert.equal(later.revenue.today.netMinor, 0);
    assert.equal(later.revenue.allTime.netMinor, 25000);
    assert.equal(later.dataConsumed.today.bytes, 0);
  });

  it("the WAT day boundary is Africa/Lagos midnight (UTC+1)", () => {
    const d = watDayBounds(new Date("2026-11-26T23:30:00Z")); // 00:30 WAT on 27 Nov
    assert.equal(d.dateWat, "2026-11-27");
    assert.equal(d.start.toISOString(), "2026-11-26T23:00:00.000Z");
    assert.equal(d.end.toISOString(), "2026-11-27T23:00:00.000Z");
    assert.equal(watDayBounds(new Date("2026-11-26T22:59:59Z")).dateWat, "2026-11-26");
  });
});

describe("P2-DEV-07 package management", () => {
  let h: Harness;
  let cookie: string;
  before(async () => { h = await harness(); cookie = (await login(h)).cookie; });

  it("creates a priced DRAFT package (persisted + audited); seeded fixtures stay non-sellable; checkout stays closed", async () => {
    const r = await call(h, H.handleCreatePackage, "/x", "POST", {
      code: "draft-weekly", name: "Weekly (draft)", packageType: "combined", timeAllowanceSeconds: 36000,
      dataAllowanceBytes: 5_000_000_000, validitySeconds: 604800, priceMinor: 150000, notes: "Draft for Quadri's review",
    }, cookie);
    assert.equal(r.status, 201);
    assert.equal(r.body.package.code, "DRAFT-WEEKLY");
    assert.equal(r.body.package.approvalStatus, "draft");
    assert.equal(r.body.package.isSellable, false);
    assert.equal(r.body.package.priceSource, "DRAFT PRICE — NOT APPROVED");
    const [row] = await h.db.query<Package>("SELECT * FROM packages WHERE code = 'DRAFT-WEEKLY'");
    assert.equal(row.price_minor, 150000);
    assert.equal(row.data_allowance_bytes, 5_000_000_000);
    const [audit] = await h.db.query<{ actor_type: string; admin_user_id: string; after_state: any }>(
      "SELECT * FROM audit_logs WHERE action = 'admin.package_created' AND entity_id = $1", [row.id]);
    assert.equal(audit.actor_type, "admin");
    assert.equal(audit.admin_user_id, h.adminId);
    assert.equal(audit.after_state.price_minor, 150000);

    assert.equal(await count(h.db, "SELECT count(*)::int AS n FROM packages WHERE approval_status = 'fixture' AND is_sellable"), 0);
    assert.equal(await count(h.db, "SELECT count(*)::int AS n FROM packages WHERE is_sellable"), 0);
    assert.equal(handleCheckout().status, 403);
    const catalogue = await loadCatalogue(customerContext({ db: h.db } as never, {}));
    const draft = catalogue.packages.find((p) => p.code === "DRAFT-WEEKLY")!;
    assert.equal(draft.isOfficialOffer, false);
    assert.equal(draft.checkout.enabled, false);
    assert.match(draft.priceLabel, /illustrative, not a real price/);
  });

  it("edits a package (persisted + audited with before/after) and can retire it", async () => {
    const [row] = await h.db.query<Package>("SELECT * FROM packages WHERE code = 'DRAFT-WEEKLY'");
    const r = await call(h, H.handleUpdatePackage, "/x", "PATCH", { name: "Weekly v2 (draft)", priceMinor: 120000 }, cookie, row.id);
    assert.equal(r.status, 200);
    assert.equal(r.body.package.name, "Weekly v2 (draft)");
    assert.equal(r.body.package.priceMinor, 120000);
    const [audit] = await h.db.query<{ before_state: any; after_state: any }>(
      "SELECT * FROM audit_logs WHERE action = 'admin.package_updated' AND entity_id = $1", [row.id]);
    assert.equal(audit.before_state.price_minor, 150000);
    assert.equal(audit.after_state.price_minor, 120000);
    const retired = await call(h, H.handleUpdatePackage, "/x", "PATCH", { active: false }, cookie, row.id);
    assert.equal(retired.body.package.approvalStatus, "retired");
    const catalogue = await loadCatalogue(customerContext({ db: h.db } as never, {}));
    assert.ok(!catalogue.packages.some((p) => p.code === "DRAFT-WEEKLY"), "retired packages are hidden from /packages");
  });

  it("refuses tariff approval, sellable flags, fixture pricing and malformed packages (non-owner admin)", async () => {
    await createAdminUser(h.db, { email: "staff@xceltech.test", password: ADMIN_PASSWORD, displayName: "Staff", role: "admin" });
    const cookie = (await login(h, "staff@xceltech.test")).cookie;
    const [fixture] = await h.db.query<Package>("SELECT * FROM packages WHERE code = 'FIXTURE-STARTER'");
    const cases: [Handler, unknown, string[], number, string][] = [
      [H.handleCreatePackage, { code: "LIVE-1", name: "x", packageType: "time", timeAllowanceSeconds: 60, validitySeconds: 60, approvalStatus: "approved" }, [], 403, "tariff_approval_gate_closed"],
      [H.handleCreatePackage, { code: "LIVE-2", name: "x", packageType: "time", timeAllowanceSeconds: 60, validitySeconds: 60, isSellable: true }, [], 403, "tariff_approval_gate_closed"],
      [H.handleUpdatePackage, { priceMinor: 10000 }, [fixture.id], 403, "fixture_locked"],
      [H.handleUpdatePackage, { approvalStatus: "draft" }, [fixture.id], 403, "fixture_locked"],
      [H.handleUpdatePackage, { isSellable: true }, [fixture.id], 403, "tariff_approval_gate_closed"],
      [H.handleCreatePackage, { code: "BAD-SHAPE", name: "x", packageType: "time", dataAllowanceBytes: 1000, validitySeconds: 60 }, [], 400, "invalid_package_shape"],
      [H.handleCreatePackage, { code: "FIXTURE-NEW", name: "x", packageType: "time", timeAllowanceSeconds: 60, validitySeconds: 60 }, [], 400, "reserved_code"],
      [H.handleCreatePackage, { code: "DRAFT-WEEKLY", name: "x", packageType: "time", timeAllowanceSeconds: 60, validitySeconds: 60 }, [], 409, "duplicate_code"],
    ];
    for (const [fn, body, params, status, error] of cases) {
      const r = await call(h, fn, "/x", fn === H.handleCreatePackage ? "POST" : "PATCH", body, cookie, ...params);
      assert.equal(r.status, status, JSON.stringify(body));
      assert.equal(r.body.error, error, JSON.stringify(body));
    }
    const [after] = await h.db.query<Package>("SELECT * FROM packages WHERE id = $1", [fixture.id]);
    assert.deepEqual([after.price_minor, after.approval_status, after.is_sellable], [null, "fixture", false]);
    const list = await call(h, H.handleListPackages, "/x", "GET", undefined, cookie);
    assert.ok(list.body.packages.filter((p: any) => p.isIllustrativeFixture).every((p: any) => p.priceSource === "ILLUSTRATIVE FIXTURE" && !p.isSellable && !p.checkoutOpen));
  });

  it("lets the OWNER approve a priced package and put it on sale; nobody can sell an unpriced or fixture package", async () => {
    const created = await call(h, H.handleCreatePackage, "/x", "POST",
      { code: "WEEK-1", name: "Weekly", packageType: "time", timeAllowanceSeconds: 7 * 3600, validitySeconds: 7 * 86400, priceMinor: 150000,
        approvalStatus: "approved", isSellable: "true" }, cookie);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.package.isSellable, true);
    assert.equal(created.body.package.checkoutOpen, true);
    assert.equal(created.body.package.priceSource, "APPROVED");
    const unpriced = await call(h, H.handleCreatePackage, "/x", "POST",
      { code: "WEEK-2", name: "x", packageType: "time", timeAllowanceSeconds: 60, validitySeconds: 60, approvalStatus: "approved", isSellable: true }, cookie);
    assert.equal(unpriced.status, 400);
    assert.equal(unpriced.body.error, "price_required");
    const [fixture] = await h.db.query<Package>("SELECT * FROM packages WHERE code = 'FIXTURE-STARTER'");
    const fx = await call(h, H.handleUpdatePackage, "/x", "PATCH", { approvalStatus: "approved", isSellable: true }, cookie, fixture.id);
    assert.equal(fx.status, 403);
    // retiring takes it off sale
    const retired = await call(h, H.handleUpdatePackage, "/x", "PATCH", { approvalStatus: "retired" }, cookie, created.body.package.id);
    assert.equal(retired.body.package.isSellable, false);
    // a non-owner cannot touch an approved package
    const again = await call(h, H.handleUpdatePackage, "/x", "PATCH", { approvalStatus: "approved", isSellable: true }, cookie, created.body.package.id);
    assert.equal(again.body.package.isSellable, true);
    await createAdminUser(h.db, { email: "staff2@xceltech.test", password: ADMIN_PASSWORD, displayName: "Staff", role: "admin" });
    const staff = (await login(h, "staff2@xceltech.test")).cookie;
    const denied = await call(h, H.handleUpdatePackage, "/x", "PATCH", { priceMinor: 100 }, staff, created.body.package.id);
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error, "tariff_approval_gate_closed");
  });
});

describe("P2-DEV-07 customer controls", () => {
  let h: Harness;
  let cookie: string;
  beforeEach(async () => { h = await harness(); cookie = (await login(h)).cookie; });

  it("inspects a customer: phone, status, trial status, entitlements, devices, payments", async () => {
    const { customer } = await customerAfterTrial(h.db);
    await registerDevice(h.db, { customerId: customer.id, macAddress: nextMac(), label: "Laptop" });
    const pkg = await createTestPackage(h.db);
    await testPayment(h.db, customer.id, pkg, "XCEL-TEST-INSPECT-1");
    const r = await call(h, H.handleInspectCustomer, "/x", "GET", undefined, cookie, customer.id);
    assert.equal(r.status, 200);
    assert.equal(r.body.customer.phoneE164, customer.phone_e164);
    assert.equal(r.body.customer.accountStatus, "active");
    assert.equal(r.body.customer.trialStatus, "paid_access");
    assert.equal(r.body.activeDeviceCount, 2);
    assert.equal(r.body.entitlements.filter((e: any) => e.status === "active").length, 1);
    assert.equal(r.body.recentPayments[0].reference, "XCEL-TEST-INSPECT-1");
    assert.equal((await call(h, H.handleInspectCustomer, "/x", "GET", undefined, cookie, UUID0)).status, 404);
    const list = await call(h, H.handleListCustomers, "/x", "GET", undefined, cookie);
    assert.equal(list.body.customers.length, 1);
  });

  it("suspends and unsuspends with an audited reason; invalid transitions are refused", async () => {
    const { customer } = await customerAfterTrial(h.db);
    assert.equal((await call(h, H.handleSuspendCustomer, "/x", "POST", {}, cookie, customer.id)).body.error, "reason_required");
    const s = await call(h, H.handleSuspendCustomer, "/x", "POST", { reason: "Abuse report (test)" }, cookie, customer.id);
    assert.equal(s.status, 200);
    assert.equal(s.body.accountStatus, "suspended");
    assert.equal(s.body.disconnect.mode, "stub_noop");
    assert.equal((await call(h, H.handleSuspendCustomer, "/x", "POST", { reason: "again" }, cookie, customer.id)).status, 409);
    const u = await call(h, H.handleUnsuspendCustomer, "/x", "POST", { reason: "Resolved (test)" }, cookie, customer.id);
    assert.equal(u.body.accountStatus, "active");
    assert.equal((await call(h, H.handleUnsuspendCustomer, "/x", "POST", { reason: "again" }, cookie, customer.id)).status, 409);
    const rows = await h.db.query<{ action: string; before_state: any; after_state: any; admin_user_id: string }>(
      "SELECT * FROM audit_logs WHERE entity_type = 'customers' AND entity_id = $1 ORDER BY id", [customer.id]);
    assert.deepEqual(rows.map((r) => r.action), ["admin.customer_suspended", "admin.customer_unsuspended"]);
    assert.deepEqual([rows[0].before_state.account_status, rows[0].after_state.account_status, rows[0].after_state.reason], ["active", "suspended", "Abuse report (test)"]);
    assert.ok(rows.every((r) => r.admin_user_id === h.adminId));
  });

  it("removes a registered device: slot freed, device_events + audit_logs rows written", async () => {
    const { customer, deviceId } = await customerAfterTrial(h.db);
    const second = await registerDevice(h.db, { customerId: customer.id, macAddress: nextMac() });
    assert.ok(second.ok);
    const third = await registerDevice(h.db, { customerId: customer.id, macAddress: nextMac() });
    assert.equal(third.ok, false);
    const other = await createCustomer(h.db);
    assert.equal((await call(h, H.handleRemoveDevice, "/x", "DELETE", { reason: "x" }, cookie, other.id, deviceId)).status, 404);
    const r = await call(h, H.handleRemoveDevice, "/x", "DELETE", { reason: "Lost phone (test)" }, cookie, customer.id, deviceId);
    assert.equal(r.status, 200);
    assert.equal(r.body.status, "removed");
    const [d] = await h.db.query<{ status: string; removed_at: Date | null }>("SELECT status, removed_at FROM registered_devices WHERE id = $1", [deviceId]);
    assert.equal(d.status, "removed");
    assert.ok(d.removed_at);
    const [ev] = await h.db.query<{ details: any }>("SELECT details FROM device_events WHERE device_id = $1 AND event_type = 'removed'", [deviceId]);
    assert.deepEqual([ev.details.reason, ev.details.removed_by], ["Lost phone (test)", "admin"]);
    assert.equal(await count(h.db, "SELECT count(*)::int AS n FROM audit_logs WHERE action = 'admin.device_removed' AND entity_id = $1", [deviceId]), 1);
    assert.ok((await registerDevice(h.db, { customerId: customer.id, macAddress: nextMac() })).ok, "freed slot can be used again");
    assert.equal((await call(h, H.handleRemoveDevice, "/x", "DELETE", { reason: "again" }, cookie, customer.id, deviceId)).status, 404);
  });

  it("disconnect customer calls the stub hook (no network call, sessions untouched) and is audited", async () => {
    const c = await createCustomer(h.db);
    const reg = await registerDevice(h.db, { customerId: c.id, macAddress: nextMac() });
    assert.ok(reg.ok);
    const start = await startDeviceSession(h.db, { customerId: c.id, deviceId: reg.device.id, acctSessionId: "ADM-DISC-1", at: new Date() });
    assert.ok(start.ok);
    const r = await call(h, H.handleDisconnectCustomer, "/x", "POST", { reason: "Operator test" }, cookie, c.id);
    assert.equal(r.status, 200);
    assert.equal(r.body.mode, "stub_noop");
    assert.equal(r.body.queuedForRadius, false);
    assert.equal(r.body.sent, false);
    assert.deepEqual(r.body.activeSessionIds, [start.session.id]);
    assert.equal(h.hook.calls.length, 1);
    assert.equal(h.hook.calls[0].trigger, "admin_disconnect");
    const [s] = await h.db.query<{ status: string; disconnect_result: string | null }>("SELECT status, disconnect_result FROM radius_sessions WHERE id = $1", [start.session.id]);
    assert.deepEqual([s.status, s.disconnect_result], ["active", null]);
    assert.equal(await count(h.db, "SELECT count(*)::int AS n FROM network_events"), 0);
    const [a] = await h.db.query<{ after_state: any; before_state: any }>(
      "SELECT * FROM audit_logs WHERE action = 'admin.customer_disconnect_requested' AND entity_id = $1", [c.id]);
    assert.equal(a.after_state.mode, "stub_noop");
    assert.equal(a.after_state.reason, "Operator test");
    assert.deepEqual(a.before_state.open_session_ids, [start.session.id]);
  });
});

describe("P2-DEV-07 payment reconciliation and reversal", () => {
  let h: Harness;
  let cookie: string;
  beforeEach(async () => { h = await harness(); cookie = (await login(h)).cookie; });

  it("lists a flagged amount-mismatch test payment and reconciles it without touching the payment row", async () => {
    const { customer } = await customerAfterTrial(h.db);
    const pkg = await createTestPackage(h.db, { priceMinor: 40000 });
    const { payment } = await testPayment(h.db, customer.id, pkg, "XCEL-TEST-MISMATCH-1", success("XCEL-TEST-MISMATCH-1", 39999));
    const list = await call(h, H.handleListPayments, "/x", "GET", undefined, cookie);
    const row = list.body.payments.find((p: any) => p.id === payment.id);
    assert.deepEqual(row.flags, ["payment.amount_mismatch"]);
    assert.equal(row.openFlags, 1);
    assert.equal(list.body.flags[0].action, "payment.amount_mismatch");
    assert.equal(list.body.label, "CONFIRMED BANK TRANSFERS + TEST PAYMENTS — CARD PAYMENTS (PAYSTACK) CLOSED");

    const before = (await h.db.query("SELECT * FROM payment_transactions WHERE id = $1", [payment.id]))[0];
    assert.equal((await call(h, H.handleReconcilePayment, "/x", "POST", { resolution: "bogus", note: "x" }, cookie, payment.id)).status, 400);
    const r = await call(h, H.handleReconcilePayment, "/x", "POST",
      { resolution: "reviewed_no_credit", note: "Provider amount differs; no credit (test)" }, cookie, payment.id);
    assert.equal(r.status, 200);
    assert.equal(r.body.paymentRowModified, false);
    assert.equal(r.body.credited, false);
    assert.equal(r.body.reconciledFlagIds.length, 1);
    const after = (await h.db.query("SELECT * FROM payment_transactions WHERE id = $1", [payment.id]))[0];
    assert.deepEqual(after, before, "payment row is byte-for-byte unchanged");
    assert.equal(await count(h.db, "SELECT count(*)::int AS n FROM entitlements WHERE payment_transaction_id = $1", [payment.id]), 0);
    const [audit] = await h.db.query<{ actor_type: string; after_state: any }>("SELECT * FROM audit_logs WHERE action = 'admin.payment_reconciled'");
    assert.equal(audit.actor_type, "admin");
    assert.equal(audit.after_state.resolution, "reviewed_no_credit");
    const again = await call(h, H.handleListPayments, "/x", "GET", undefined, cookie);
    assert.equal(again.body.payments.find((p: any) => p.id === payment.id).openFlags, 0);
    assert.equal(again.body.flags[0].reconciled, true);
  });

  it("reconciles a flag that has no payment row (invalid webhook signature) by audit id", async () => {
    await writeAudit(h.db, { actor_type: "payment_webhook", action: "payment.webhook_invalid_signature", entity_type: "payment_webhooks", entity_id: "1" });
    const [{ id }] = await h.db.query<{ id: number }>("SELECT id FROM audit_logs WHERE action = 'payment.webhook_invalid_signature'");
    const r = await call(h, H.handleReconcilePayment, "/x", "POST", { resolution: "note_only", note: "Unsigned probe (test)" }, cookie, `audit-${id}`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.reconciledFlagIds, [id]);
    assert.equal((await call(h, H.handleReconcilePayment, "/x", "POST", { resolution: "note_only", note: "x" }, cookie, "audit-999999")).status, 404);
  });

  it("records an append-only reversal: original charge untouched, allowance revoked, no trial earned (D7), audited", async () => {
    const { customer } = await customerAfterTrial(h.db);
    const pkg = await createTestPackage(h.db, { priceMinor: 30000 });
    const { payment, outcome } = await testPayment(h.db, customer.id, pkg, "XCEL-TEST-REV-1");
    assert.equal(outcome.result, "credited");
    const trialsBefore = await count(h.db, "SELECT count(*)::int AS n FROM trial_cycles WHERE customer_id = $1", [customer.id]);
    const before = (await h.db.query("SELECT * FROM payment_transactions WHERE id = $1", [payment.id]))[0];
    const r = await call(h, H.handleReversePayment, "/x", "POST", { reason: "Refund requested (test)" }, cookie, payment.id);
    assert.equal(r.status, 200);
    assert.equal(r.body.reversalReference, "XCEL-REV-XCEL-TEST-REV-1");
    assert.equal(r.body.amountMinor, 30000);
    assert.equal(r.body.providerRefundCalled, false);
    assert.equal(r.body.trialStatus, "payment_required");
    assert.deepEqual((await h.db.query("SELECT * FROM payment_transactions WHERE id = $1", [payment.id]))[0], before);
    const [rev] = await h.db.query<PaymentTransaction>("SELECT * FROM payment_transactions WHERE reverses_transaction_id = $1", [payment.id]);
    assert.equal(rev.kind, "reversal");
    const [ent] = await h.db.query<{ status: string; ended_reason: string }>("SELECT * FROM entitlements WHERE payment_transaction_id = $1", [payment.id]);
    assert.deepEqual([ent.status, ent.ended_reason], ["revoked", "reversed"]);
    assert.equal(await count(h.db, "SELECT count(*)::int AS n FROM entitlement_ledger WHERE entry_type = 'reversal' AND payment_transaction_id = $1", [rev.id]), 1);
    assert.equal(await count(h.db, "SELECT count(*)::int AS n FROM trial_cycles WHERE customer_id = $1", [customer.id]), trialsBefore, "D7: no trial from a reversal");
    const [a] = await h.db.query<{ actor_type: string; admin_user_id: string }>("SELECT * FROM audit_logs WHERE action = 'payment.reversed'");
    assert.deepEqual([a.actor_type, a.admin_user_id], ["admin", h.adminId]);
    const twice = await call(h, H.handleReversePayment, "/x", "POST", { reason: "again" }, cookie, payment.id);
    assert.equal(twice.status, 409);
    const notCharge = await call(h, H.handleReversePayment, "/x", "POST", { reason: "x" }, cookie, rev.id);
    assert.equal(notCharge.status, 409);
  });
});

describe("P2-DEV-07 bandwidth settings (persisted config only)", () => {
  it("saves, reads back and audits defaults and per-package caps with zero live push", async () => {
    const h = await harness();
    const cookie = (await login(h)).cookie;
    const initial = await call(h, H.handleGetBandwidth, "/x", "GET", undefined, cookie);
    assert.equal(initial.body.label, "PERSISTED CONFIG ONLY — NO LIVE OMADA / RADIUS PUSH");
    assert.equal(initial.body.livePush, false);
    assert.equal(initial.body.defaults.defaultDownloadKbps, null);
    const starter = initial.body.packages.find((p: any) => p.code === "FIXTURE-STARTER");
    assert.deepEqual([starter.downloadKbps, starter.uploadKbps, starter.illustrative], [5000, 2000, true]);

    const put = await call(h, H.handlePutBandwidth, "/x", "PUT", {
      defaultDownloadKbps: 8000, defaultUploadKbps: 3000, trialDownloadKbps: 2000, trialUploadKbps: 1000,
      fairUseNote: "Draft fair-use note (test)", packages: [{ packageId: starter.packageId, downloadKbps: 6000, uploadKbps: 2500 }],
    }, cookie);
    assert.equal(put.status, 200);
    const read = await call(h, H.handleGetBandwidth, "/x", "GET", undefined, cookie);
    assert.deepEqual(read.body.defaults, { defaultDownloadKbps: 8000, defaultUploadKbps: 3000, trialDownloadKbps: 2000, trialUploadKbps: 1000, fairUseNote: "Draft fair-use note (test)" });
    const s2 = read.body.packages.find((p: any) => p.code === "FIXTURE-STARTER");
    assert.deepEqual([s2.downloadKbps, s2.uploadKbps], [6000, 2500]);
    const [rule] = await h.db.query<{ rule_value: any }>("SELECT rule_value FROM package_rules WHERE package_id = $1 AND rule_key = 'bandwidth_down_kbps'", [starter.packageId]);
    assert.deepEqual([rule.rule_value.value, rule.rule_value.live_push], [6000, false]);

    // Partial update keeps the other fields.
    await call(h, H.handlePutBandwidth, "/x", "PUT", { trialDownloadKbps: 1500 }, cookie);
    const partial = await call(h, H.handleGetBandwidth, "/x", "GET", undefined, cookie);
    assert.equal(partial.body.defaults.trialDownloadKbps, 1500);
    assert.equal(partial.body.defaults.defaultDownloadKbps, 8000);
    assert.equal((await call(h, H.handlePutBandwidth, "/x", "PUT", { defaultDownloadKbps: 5 }, cookie)).status, 400);
    assert.equal((await call(h, H.handlePutBandwidth, "/x", "PUT", { defaultDownloadKbps: 1.5 }, cookie)).status, 400);
    const audits = await h.db.query<{ before_state: any; after_state: any }>(
      "SELECT * FROM audit_logs WHERE action = 'admin.bandwidth_settings_updated' ORDER BY id");
    assert.equal(audits.length, 2);
    assert.equal(audits[0].after_state.live_push, false);
    assert.equal(audits[1].before_state.settings.trialDownloadKbps, 2000);
    assert.equal(await count(h.db, "SELECT count(*)::int AS n FROM network_events"), 0);
  });
});

describe("P2-DEV-07 usage report", () => {
  it("totals match recorded ledger and accounting rows exactly (decimal D8 units, trial vs paid)", async () => {
    const h = await harness();
    const cookie = (await login(h)).cookie;
    const empty = await call(h, H.handleUsageReport, "/x", "GET", undefined, cookie);
    assert.equal(empty.body.charged.totalSeconds, 0);
    assert.equal(empty.body.accounting.rows, 0);

    const a = await customerAfterTrial(h.db);                       // 3600 s trial
    const pkg = await createTestPackage(h.db, { type: "combined", timeSeconds: 7200, dataBytes: 2_000_000_000 });
    await testPayment(h.db, a.customer.id, pkg, "XCEL-TEST-USAGE-1");
    await recordUsage(h.db, { customerId: a.customer.id, idempotencyKey: "use-1", connectedSeconds: 900, dataBytes: 750_000_000 });
    await recordUsage(h.db, { customerId: a.customer.id, idempotencyKey: "use-1", connectedSeconds: 900, dataBytes: 750_000_000 }); // duplicate: ignored
    // A second customer with a real accounting interval through the P2-DEV-05 engine.
    const b = await createCustomer(h.db);
    const reg = await registerDevice(h.db, { customerId: b.id, macAddress: nextMac() });
    assert.ok(reg.ok);
    const t0 = new Date(Date.now() - 120_000);
    const start = await startDeviceSession(h.db, { customerId: b.id, deviceId: reg.device.id, acctSessionId: "ADM-USAGE-1", at: t0 });
    assert.ok(start.ok);
    const tick = await recordAccountingTick(h.db, { acctUniqueId: start.session.acct_unique_id, kind: "interim", at: new Date(t0.getTime() + 120_000), inputOctets: 1_000_000, outputOctets: 2_500_000 });
    assert.equal(tick.status, "applied");

    const r = (await call(h, H.handleUsageReport, "/x", "GET", undefined, cookie)).body;
    assert.equal(r.source, "recorded_database_rows");
    assert.equal(r.charged.trial.seconds, 3600 + 120);
    assert.equal(r.charged.paid.seconds, 900);
    assert.equal(r.charged.paid.data.bytes, 750_000_000);
    assert.equal(r.charged.paid.data.mb, 750);
    assert.equal(r.charged.paid.data.gb, 0.75);
    assert.equal(r.charged.trial.data.bytes, 0, "trial entitlements are time-only");
    assert.equal(r.charged.totalSeconds, 4620);
    assert.equal(r.accounting.rows, 1);
    assert.equal(r.accounting.inputOctets + r.accounting.outputOctets, 3_500_000);
    assert.equal(r.accounting.total.mb, 3.5);
    assert.equal(r.accounting.accountConnectedSeconds, 120);
    const ra = r.perCustomer.find((c: any) => c.customerId === a.customer.id);
    assert.deepEqual([ra.trialSeconds, ra.paidSeconds, ra.paidBytes], [3600, 900, 750_000_000]);
    const rb = r.perCustomer.find((c: any) => c.customerId === b.id);
    assert.deepEqual([rb.trialSeconds, rb.accountingRows, rb.accountingOctets], [120, 1, 3_500_000]);
    // Raw SQL cross-checks.
    assert.equal(r.charged.totalSeconds, await count(h.db, "SELECT (-sum(time_seconds_delta))::int AS n FROM entitlement_ledger WHERE entry_type = 'debit_time'"));
    assert.equal(r.accounting.rows, await count(h.db, "SELECT count(*)::int AS n FROM usage_records"));
    assert.equal((await call(h, H.handleUsageReport, "/x?from=nonsense", "GET", undefined, cookie)).status, 400);
  });
});

describe("P2-DEV-07 audit log viewer", () => {
  it("returns every recorded admin action newest first, with an action filter and WAT timestamps", async () => {
    const h = await harness();
    const cookie = (await login(h)).cookie;
    const { customer } = await customerAfterTrial(h.db);
    await call(h, H.handleCreatePackage, "/x", "POST", { code: "DRAFT-AUDIT", name: "Audit draft", packageType: "time", timeAllowanceSeconds: 600, validitySeconds: 3600 }, cookie);
    await call(h, H.handleSuspendCustomer, "/x", "POST", { reason: "audit test" }, cookie, customer.id);
    await call(h, H.handleDisconnectCustomer, "/x", "POST", { reason: "audit test" }, cookie, customer.id);
    await call(h, H.handlePutBandwidth, "/x", "PUT", { defaultDownloadKbps: 4000 }, cookie);
    const r = await call(h, H.handleAuditLogs, "/x?action=admin", "GET", undefined, cookie);
    assert.equal(r.status, 200);
    assert.equal(r.body.order, "newest_first");
    assert.deepEqual(r.body.logs.map((l: any) => l.action), [
      "admin.bandwidth_settings_updated", "admin.customer_disconnect_requested", "admin.customer_suspended",
      "admin.package_created", "admin.login",
    ]);
    assert.ok(r.body.logs.every((l: any) => l.actorType === "admin" && l.adminEmail === ADMIN_EMAIL && / WAT$/.test(l.occurredAtWat)));
    const ids = r.body.logs.map((l: any) => l.id);
    assert.deepEqual(ids, [...ids].sort((x: number, y: number) => y - x));
    const all = await call(h, H.handleAuditLogs, "/x", "GET", undefined, cookie);
    assert.equal(all.body.logs.length, await count(h.db, "SELECT count(*)::int AS n FROM audit_logs"));
    // audit_logs is append-only at the database level.
    await assert.rejects(h.db.query("UPDATE audit_logs SET action = 'tampered'"), /append-only/);
    await assert.rejects(h.db.query("DELETE FROM audit_logs"), /append-only/);
  });
});

describe("P2-DEV-07 local-dev console fixtures and configuration", () => {
  it("are gated to local development and built idempotently through the real contracts", async () => {
    assert.equal(adminDevSeedEnabled({ NODE_ENV: "production" }), false);
    assert.equal(adminDevSeedEnabled({ NODE_ENV: "production", ADMIN_LOCAL_DEV_SEED: "1" }), true);
    assert.equal(adminDevSeedEnabled({ NODE_ENV: "development" }), true);
    const h = await harness();
    await ensureAdminDevFixtures(h.db);
    await ensureAdminDevFixtures(h.db);
    assert.equal(await count(h.db, "SELECT count(*)::int AS n FROM customers WHERE phone_e164 LIKE '+234000999%'"), 3);
    const [c] = await h.db.query<{ id: string; trial_status: string }>("SELECT * FROM customers WHERE phone_e164 = $1", [ADMIN_FIXTURE_PHONE]);
    assert.equal(c.trial_status, "free_trial");
    assert.equal(await count(h.db, "SELECT count(*)::int AS n FROM radius_sessions WHERE customer_id = $1 AND status = 'active'", [c.id]), 1);
    const [p] = await h.db.query<PaymentTransaction>("SELECT * FROM payment_transactions WHERE provider_reference = $1", [ADMIN_FIXTURE_REFERENCE]);
    assert.deepEqual([p.status, p.provider, p.provider_mode], ["pending", "test_stub", "test"]);
    assert.equal(await count(h.db, "SELECT count(*)::int AS n FROM audit_logs WHERE action = 'payment.amount_mismatch' AND entity_id = $1", [p.id]), 1);
    assert.equal(await count(h.db, "SELECT count(*)::int AS n FROM entitlements WHERE payment_transaction_id = $1", [p.id]), 0);
    assert.equal(await count(h.db, "SELECT count(*)::int AS n FROM packages WHERE is_sellable"), 0);
  });

  it("login answers 503 (not 500) when no admin session secret is configured", async () => {
    const h = await harness();
    h.ctx.sessionSecret = () => adminSessionSecret({ NODE_ENV: "production" });
    const r = await login(h);
    assert.equal(r.status, 503);
    assert.equal(r.body.error, "admin_not_configured");
    assert.equal((await call(h, H.handleOverview, "/x", "GET")).status, 401);
  });
});

describe("P2-DEV-07 brand kit", () => {
  it("public/brand/xceltech still matches SHA256SUMS byte-for-byte", () => {
    const pub = join(import.meta.dirname, "..", "public", "brand", "xceltech");
    const sums = readFileSync(join(pub, "SHA256SUMS"), "utf8").trim().split("\n");
    assert.equal(sums.length, 15);
    for (const line of sums) {
      const [hash, rel] = line.split(/\s+/);
      assert.equal(createHash("sha256").update(readFileSync(join(pub, rel))).digest("hex"), hash, rel);
    }
  });
});
