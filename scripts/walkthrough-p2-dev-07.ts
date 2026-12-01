// Recorded walkthrough for P2-DEV-07 (private admin console and operations controls).
//
//   npm run walkthrough:p2dev07
//
// Runs through the SAME HTTP handlers the /api/admin/* Next.js routes use, on a FRESH in-memory
// PGlite database (all migrations + the illustrative seed + the local-dev admin fixtures built
// through the real contracts). The admin is created by the bootstrap helper from walkthrough-only
// values that exist only in this process (never committed as real credentials).
// globalThis.fetch is trapped: any network call aborts the walkthrough. No live payments, no
// RADIUS / Omada, no deploy.
//
// Steps: admin login -> unauthenticated + customer session refused -> overview figures equal raw
// SQL -> create draft package (fixtures stay non-sellable, checkout closed) -> suspend + unsuspend
// customer -> remove device -> reconcile flagged test payment + record reversal (D7) -> disconnect
// stub -> bandwidth settings -> usage report = raw SQL -> audit log has every admin action.
import { createPgliteDb, type Db } from "../src/db/client.ts";
import { migrate, seed } from "../src/db/migrate.ts";
import { ingestPaymentWebhook } from "../src/db/payments.ts";
import { handleCheckout } from "../src/customer/handlers.ts";
import { FIXTURE_ACCOUNTS, PAID_FIXTURE_PACKAGE_CODE } from "../src/customer/fixtures.ts";
import { createSessionToken, SESSION_COOKIE } from "../src/portal/session.ts";
import { ensureBootstrapAdmin, type AdminContext } from "../src/admin/auth.ts";
import { ADMIN_FIXTURE_PHONE, ADMIN_FIXTURE_REFERENCE } from "../src/admin/dev-seed.ts";
import { StubDisconnectHook } from "../src/admin/disconnect-hook.ts";
import * as H from "../src/admin/handlers.ts";
import { NoopMfaHook } from "../src/admin/mfa-hook.ts";

globalThis.fetch = (() => { throw new Error("NETWORK CALL attempted during the P2-DEV-07 walkthrough"); }) as typeof fetch;

const ADMIN_SECRET = "walkthrough-only-admin-session-secret-0123456789";
const CUSTOMER_SECRET = "walkthrough-only-customer-session-secret";
const EMAIL = "walkthrough-admin@xceltech.local";
const PASSWORD = "walkthrough-only-password-local";
let checks = 0;

function check(label: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    console.error(`  FAIL  ${label}\n        expected ${e}\n        actual   ${a}`);
    process.exit(1);
  }
  checks += 1;
  console.log(`  PASS  ${label} = ${a}`);
}
const section = (s: string) => console.log(`\n== ${s}`);
const n = async (db: Db, sql: string, params: unknown[] = []) => (await db.query<{ n: number }>(sql, params))[0].n;

async function main() {
  const db = await createPgliteDb("memory://");
  await migrate(db);
  await seed(db);
  const hook = new StubDisconnectHook();
  const ctx: AdminContext = {
    db, sessionSecret: () => ADMIN_SECRET, secureCookies: false, mfaHook: new NoopMfaHook(), disconnectHook: hook, devSeed: true,
  };
  type Fn = (r: Request, c: AdminContext, ...p: string[]) => Promise<Response>;
  let cookie = "";
  const call = async (fn: Fn, method: string, path: string, body?: unknown, opts: { cookie?: string; params?: string[] } = {}) => {
    const c = opts.cookie ?? cookie;
    const res = await fn(new Request(`http://walkthrough.local${path}`, {
      method, headers: { "content-type": "application/json", ...(c ? { cookie: c } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), ctx, ...(opts.params ?? []));
    return { status: res.status, body: await res.json() as Record<string, any>, setCookie: res.headers.get("set-cookie") };
  };

  section("1. Admin login (bootstrap helper, scrypt hash, isolated HttpOnly SameSite=Strict cookie)");
  check("bootstrap admin", (await ensureBootstrapAdmin(db, { ADMIN_BOOTSTRAP_EMAIL: EMAIL, ADMIN_BOOTSTRAP_PASSWORD: PASSWORD })).status, "created");
  const [hash] = await db.query<{ password_hash: string }>("SELECT password_hash FROM admin_users WHERE email = $1", [EMAIL]);
  check("password stored as scrypt hash only", hash.password_hash.startsWith("scrypt$N=16384,r=8,p=1$") && !hash.password_hash.includes(PASSWORD), true);
  const wrong = await call(H.handleAdminLogin, "POST", "/api/admin/login", { email: EMAIL, password: "definitely-not-it" });
  check("wrong password -> HTTP", wrong.status, 401);
  const login = await call(H.handleAdminLogin, "POST", "/api/admin/login", { email: EMAIL, password: PASSWORD });
  check("login -> HTTP", login.status, 200);
  check("cookie flags", /^xt_admin_session=.*; Path=\/; HttpOnly; SameSite=Strict; Max-Age=28800$/.test(login.setCookie ?? ""), true);
  check("MFA status (open decision for Quadri)", login.body.mfa.status, "not_configured");
  cookie = login.setCookie!.split(";")[0];

  section("2. Access control");
  check("GET /api/admin/overview unauthenticated -> HTTP", (await call(H.handleOverview, "GET", "/api/admin/overview", undefined, { cookie: "" })).status, 401);
  await H.maybeSeedDevFixtures(ctx); // local-dev fixture accounts built through the real contracts
  const [customerC] = await db.query<{ id: string }>("SELECT id FROM customers WHERE phone_e164 = $1", [ADMIN_FIXTURE_PHONE]);
  const customerCookie = `${SESSION_COOKIE}=${encodeURIComponent(createSessionToken(customerC.id, CUSTOMER_SECRET))}`;
  const refused = await call(H.handleOverview, "GET", "/api/admin/overview", undefined, { cookie: customerCookie });
  check("customer portal session on /api/admin/overview -> HTTP", [refused.status, refused.body.error], [403, "customer_session_refused"]);

  section("3. Overview figures = raw SQL over recorded rows");
  const o = (await call(H.handleOverview, "GET", "/api/admin/overview")).body;
  check("active customers", o.activeCustomers, await n(db, "SELECT count(*)::int AS n FROM customers WHERE account_status = 'active'"));
  check("registered devices", o.devices.registeredActive, await n(db, "SELECT count(*)::int AS n FROM registered_devices WHERE status = 'active'"));
  check("devices with an open RADIUS session", o.devices.connectedNow, await n(db, "SELECT count(DISTINCT device_id)::int AS n FROM radius_sessions WHERE status <> 'stopped'"));
  check("data consumed (decimal bytes)", o.dataConsumed.total.bytes, await n(db, "SELECT (-sum(data_bytes_delta))::bigint AS n FROM entitlement_ledger WHERE entry_type = 'debit_data'"));
  check("data consumed label (D8: 750,000,000 bytes)", o.dataConsumed.total.label, "750 MB");
  check("today's revenue (net minor units)", o.revenue.today.netMinor, await n(db,
    "SELECT (COALESCE(sum(amount_minor) FILTER (WHERE kind='charge'),0) - COALESCE(sum(amount_minor) FILTER (WHERE kind='reversal'),0))::bigint AS n FROM payment_transactions WHERE status='success' AND settled_at >= $1 AND settled_at < $2",
    [o.today.startUtc, o.today.endUtc]));
  check("revenue label", o.revenue.label, "CONFIRMED BANK TRANSFERS + TEST PAYMENTS — CARD PAYMENTS (PAYSTACK) CLOSED");
  check("open payment flags", o.openPaymentFlags, 1);

  section("4. Package create (draft + price; seeded fixtures stay non-sellable; checkout closed)");
  const created = await call(H.handleCreatePackage, "POST", "/api/admin/packages", {
    code: "DRAFT-WALK-WEEKLY", name: "Weekly (walkthrough draft)", packageType: "combined", timeAllowanceSeconds: 36000,
    dataAllowanceBytes: 5_000_000_000, validitySeconds: 604800, priceMinor: 150000, notes: "Walkthrough draft - not a tariff",
  });
  check("POST /api/admin/packages -> HTTP", created.status, 201);
  check("draft package state", [created.body.package.approvalStatus, created.body.package.isSellable, created.body.package.priceSource], ["draft", false, "DRAFT PRICE — NOT APPROVED"]);
  const approve = await call(H.handleUpdatePackage, "PATCH", "/api/admin/packages/x", { approvalStatus: "approved" }, { params: [created.body.package.id] });
  check("approve tariff from admin -> HTTP", [approve.status, approve.body.error], [403, "tariff_approval_gate_closed"]);
  check("sellable packages in DB", await n(db, "SELECT count(*)::int AS n FROM packages WHERE is_sellable"), 0);
  check("seeded fixtures non-sellable and unpriced", await n(db, "SELECT count(*)::int AS n FROM packages WHERE approval_status = 'fixture' AND (is_sellable OR price_minor IS NOT NULL)"), 0);
  check("POST /api/packages/checkout -> HTTP", handleCheckout().status, 403);

  section("5. Customer suspend / unsuspend (audited reason)");
  const trialFixture = (await db.query<{ id: string }>("SELECT id FROM customers WHERE phone_e164 = $1", [FIXTURE_ACCOUNTS["trial-exhausted"].phoneE164]))[0].id;
  const susp = await call(H.handleSuspendCustomer, "POST", "/x", { reason: "Walkthrough suspension" }, { params: [trialFixture] });
  check("suspend -> account_status", [susp.status, susp.body.accountStatus], [200, "suspended"]);
  check("active customers after suspend", (await call(H.handleOverview, "GET", "/x")).body.activeCustomers, o.activeCustomers - 1);
  const uns = await call(H.handleUnsuspendCustomer, "POST", "/x", { reason: "Walkthrough unsuspension" }, { params: [trialFixture] });
  check("unsuspend -> account_status", [uns.status, uns.body.accountStatus], [200, "active"]);

  section("6. Remove a registered device");
  const inspect = (await call(H.handleInspectCustomer, "GET", "/x", undefined, { params: [trialFixture] })).body;
  check("inspect: devices before", inspect.activeDeviceCount, 2);
  const dev = inspect.devices.find((d: any) => d.slot === 2);
  const removed = await call(H.handleRemoveDevice, "DELETE", "/x", { reason: "Walkthrough device removal" }, { params: [trialFixture, dev.id] });
  check("remove device -> status", [removed.status, removed.body.status], [200, "removed"]);
  check("device_events 'removed' row", await n(db, "SELECT count(*)::int AS n FROM device_events WHERE device_id = $1 AND event_type = 'removed'", [dev.id]), 1);

  section("7. Reconcile the flagged test payment, then record a reversal (append-only, D7)");
  const pays = (await call(H.handleListPayments, "GET", "/api/admin/payments")).body;
  const flagged = pays.payments.find((p: any) => p.reference === ADMIN_FIXTURE_REFERENCE);
  check("flagged payment", [flagged.status, flagged.flags], ["pending", ["payment.amount_mismatch"]]);
  const before = JSON.stringify((await db.query("SELECT * FROM payment_transactions WHERE id = $1", [flagged.id]))[0]);
  const rec = await call(H.handleReconcilePayment, "POST", "/x", { resolution: "reviewed_no_credit", note: "Verified amount differs; nothing credited (walkthrough)" }, { params: [flagged.id] });
  check("reconcile -> HTTP / credited / row modified", [rec.status, rec.body.credited, rec.body.paymentRowModified], [200, false, false]);
  check("payment row unchanged after reconcile", JSON.stringify((await db.query("SELECT * FROM payment_transactions WHERE id = $1", [flagged.id]))[0]), before);
  check("open payment flags after reconcile", (await call(H.handleOverview, "GET", "/x")).body.openPaymentFlags, 0);

  // A settled successful test charge (fixture package, test_stub, nominal 1 kobo, no money) to reverse.
  const [pkg] = await db.query<{ id: string }>("SELECT id FROM packages WHERE code = $1", [PAID_FIXTURE_PACKAGE_CODE]);
  await db.query(`INSERT INTO payment_transactions (customer_id, package_id, provider, provider_mode, provider_reference, amount_minor, currency, status)
    VALUES ($1, $2, 'test_stub', 'test', 'FIXTURE-ADMIN-WALK-REVERSE-0001', 1, 'NGN', 'pending')`, [customerC.id, pkg.id]);
  await ingestPaymentWebhook(db, { provider: "test_stub", eventType: "charge.success", reference: "FIXTURE-ADMIN-WALK-REVERSE-0001",
    idempotencyKey: "test_stub:charge.success:FIXTURE-ADMIN-WALK-REVERSE-0001", signatureValid: true, payload: { fixture: true } },
  async (_p, reference) => ({ status: "success", reference, amountMinor: 1, currency: "NGN" }));
  const [charge] = await db.query<{ id: string }>("SELECT id FROM payment_transactions WHERE provider_reference = 'FIXTURE-ADMIN-WALK-REVERSE-0001'");
  const trialsBefore = await n(db, "SELECT count(*)::int AS n FROM trial_cycles WHERE customer_id = $1", [customerC.id]);
  const chargeBefore = JSON.stringify((await db.query("SELECT * FROM payment_transactions WHERE id = $1", [charge.id]))[0]);
  const rev = await call(H.handleReversePayment, "POST", "/x", { reason: "Walkthrough reversal" }, { params: [charge.id] });
  check("reverse -> HTTP / provider refund called", [rev.status, rev.body.providerRefundCalled], [200, false]);
  check("original charge unchanged", JSON.stringify((await db.query("SELECT * FROM payment_transactions WHERE id = $1", [charge.id]))[0]), chargeBefore);
  check("entitlement revoked", (await db.query<{ status: string }>("SELECT status FROM entitlements WHERE payment_transaction_id = $1", [charge.id]))[0].status, "revoked");
  check("D7: no trial earned from a reversal", await n(db, "SELECT count(*)::int AS n FROM trial_cycles WHERE customer_id = $1", [customerC.id]), trialsBefore);
  check("second reversal -> HTTP", (await call(H.handleReversePayment, "POST", "/x", { reason: "again" }, { params: [charge.id] })).status, 409);

  section("8. Disconnect customer (stub hook until P2-DEV-08)");
  const sessionsBefore = await n(db, "SELECT count(*)::int AS n FROM radius_sessions WHERE customer_id = $1 AND status = 'active'", [customerC.id]);
  const disc = await call(H.handleDisconnectCustomer, "POST", "/x", { reason: "Walkthrough disconnect" }, { params: [customerC.id] });
  check("disconnect -> mode / sent / queued", [disc.status, disc.body.mode, disc.body.sent, disc.body.queuedForRadius], [200, "stub_noop", false, false]);
  check("sessions targeted", disc.body.activeSessionIds.length, sessionsBefore);
  check("radius_sessions untouched (nothing was sent)", await n(db, "SELECT count(*)::int AS n FROM radius_sessions WHERE customer_id = $1 AND status = 'active'", [customerC.id]), sessionsBefore);
  check("network_events rows (no Disconnect-Request sent)", await n(db, "SELECT count(*)::int AS n FROM network_events"), 0);

  section("9. Bandwidth settings (persisted config only, no live push)");
  const bw = await call(H.handlePutBandwidth, "PUT", "/api/admin/settings/bandwidth",
    { defaultDownloadKbps: 5000, defaultUploadKbps: 2000, trialDownloadKbps: 2000, trialUploadKbps: 1000, fairUseNote: "Draft fair-use note (walkthrough)" });
  check("PUT bandwidth -> HTTP / livePush", [bw.status, bw.body.livePush], [200, false]);
  const bwRead = (await call(H.handleGetBandwidth, "GET", "/api/admin/settings/bandwidth")).body;
  check("bandwidth read back", [bwRead.defaults.defaultDownloadKbps, bwRead.defaults.trialUploadKbps], [5000, 1000]);

  section("10. Usage report = raw SQL; audit log has every admin action");
  const usage = (await call(H.handleUsageReport, "GET", "/api/admin/reports/usage")).body;
  check("connected seconds charged", usage.charged.totalSeconds, await n(db, "SELECT (-sum(time_seconds_delta))::bigint AS n FROM entitlement_ledger WHERE entry_type = 'debit_time'"));
  check("data charged (bytes)", usage.charged.total.bytes, await n(db, "SELECT COALESCE(-sum(data_bytes_delta), 0)::bigint AS n FROM entitlement_ledger WHERE entry_type = 'debit_data'"));
  check("accounting rows", usage.accounting.rows, await n(db, "SELECT count(*)::int AS n FROM usage_records"));
  const audit = (await call(H.handleAuditLogs, "GET", "/api/admin/audit-logs")).body.logs as { action: string; actorType: string }[];
  const adminActions = new Set(audit.filter((l) => l.actorType === "admin").map((l) => l.action));
  for (const a of ["admin.login_failed", "admin.login", "admin.package_created", "admin.customer_suspended", "admin.customer_unsuspended",
    "admin.device_removed", "admin.payment_reconciled", "payment.reversed", "admin.customer_disconnect_requested", "admin.bandwidth_settings_updated"]) {
    check(`audit_logs has ${a} (actor admin)`, adminActions.has(a), true);
  }
  check("audit newest first", audit[0].action, "admin.bandwidth_settings_updated");

  const out = await call(H.handleAdminLogout, "POST", "/api/admin/logout");
  check("logout -> HTTP", out.status, 200);
  check("old cookie after logout -> HTTP", (await call(H.handleOverview, "GET", "/x")).status, 401);

  await db.close();
  console.log(`\nALL CHECKS PASSED (${checks} checks, zero network calls, zero live charges)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
