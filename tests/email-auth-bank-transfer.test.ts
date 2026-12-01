// E-mail + password accounts and manual bank transfers confirmed by an admin (migration 0011).
// Fresh in-memory PostgreSQL per test; fetch is trapped so any network call fails the suite.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import type { Db } from "../src/db/client.ts";
import type { Customer, Package, PaymentTransaction } from "../src/db/types.ts";
import { registerDevice } from "../src/db/devices.ts";
import * as P from "../src/portal/handlers.ts";
import type { PortalContext } from "../src/portal/handlers.ts";
import { createSessionToken, SESSION_COOKIE } from "../src/portal/session.ts";
import { verifyCustomerPassword } from "../src/portal/password.ts";
import * as Pay from "../src/payments/handlers.ts";
import type { PaymentContext } from "../src/payments/handlers.ts";
import { loadBankTransferConfig, MAX_PENDING_TRANSFERS } from "../src/payments/bank-transfer.ts";
import type { AccessAuthorisationEvent, AccessAuthorisationHook } from "../src/payments/access-hook.ts";
import { createAdminUser, type AdminContext } from "../src/admin/auth.ts";
import { StubDisconnectHook } from "../src/admin/disconnect-hook.ts";
import * as H from "../src/admin/handlers.ts";
import { NoopMfaHook } from "../src/admin/mfa-hook.ts";
import { parseNairaToMinor } from "../src/admin/payments.ts";
import { customerContext, loadCatalogue } from "../src/customer/handlers.ts";
import { count, freshDb, nextMac } from "./helpers.ts";

const CUSTOMER_SECRET = "test-only-customer-secret-email-auth-0123456789";
const ADMIN_SECRET = "test-only-admin-secret-email-auth-0123456789abcd";
const ADMIN_EMAIL = "owner@xceltech.test";
const ADMIN_PASSWORD = "correct horse battery staple";
const BANK = { BANK_TRANSFER_BANK_NAME: "Test Bank", BANK_TRANSFER_ACCOUNT_NUMBER: "0000000000", BANK_TRANSFER_ACCOUNT_NAME: "Excel Palace Global Concept" };

const realFetch = globalThis.fetch;
before(() => { globalThis.fetch = (async () => { throw new Error("network call attempted in a test"); }) as typeof fetch; });
after(() => { globalThis.fetch = realFetch; });

class RecordingAccessHook implements AccessAuthorisationHook {
  events: AccessAuthorisationEvent[] = [];
  async authoriseAccess(e: AccessAuthorisationEvent) {
    this.events.push(e);
    return { authorised: true, mode: "radius" as const, reason: "test" };
  }
}

interface Harness { db: Db; portal: PortalContext; pay: PaymentContext; admin: AdminContext; hook: RecordingAccessHook }

async function harness(bank: Record<string, string> = BANK): Promise<Harness> {
  const db = await freshDb();
  const hook = new RecordingAccessHook();
  const portal: PortalContext = { db, otpProvider: () => { throw new Error("no OTP in these tests"); }, sessionSecret: () => CUSTOMER_SECRET, secureCookies: false };
  const pay: PaymentContext = {
    db, sessionSecret: () => CUSTOMER_SECRET, paymentService: () => { throw new Error("no Paystack here"); },
    bankTransfer: () => loadBankTransferConfig(bank),
  };
  const admin: AdminContext = {
    db, sessionSecret: () => ADMIN_SECRET, secureCookies: false, mfaHook: new NoopMfaHook(), disconnectHook: new StubDisconnectHook(),
    devSeed: false, accessHook: hook,
  };
  await createAdminUser(db, { email: ADMIN_EMAIL, password: ADMIN_PASSWORD, displayName: "Owner", role: "owner" });
  return { db, portal, pay, admin, hook };
}

function req(path: string, method = "GET", body?: unknown, cookie?: string) {
  return new Request(`http://portal.test${path}`, {
    method, headers: { "content-type": "application/json", host: "portal.test", ...(cookie ? { cookie } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function run(p: Promise<Response> | Response) {
  const res = await p;
  return { status: res.status, body: (await res.json()) as any, cookie: res.headers.get("set-cookie")?.split(";")[0] ?? "" };
}

async function adminCookie(h: Harness) {
  const r = await run(H.handleAdminLogin(req("/api/admin/login", "POST", { email: ADMIN_EMAIL, password: ADMIN_PASSWORD }), h.admin));
  assert.equal(r.status, 200);
  return r.cookie;
}

async function signup(h: Harness, email = "ada@example.com", password = "s3cret-pass") {
  return run(P.handleSignup(req("/api/portal/signup", "POST", { email, password, displayName: "Ada Obi" }), h.portal));
}

async function onSalePackage(db: Db, priceMinor = 150_000): Promise<Package> {
  const [p] = await db.query<Package>(
    `INSERT INTO packages (code, name, package_type, time_allowance_seconds, validity_seconds, price_minor, approval_status, is_sellable)
     VALUES ('WEEK-TEST', 'Weekly test', 'time', 25200, 604800, $1, 'approved', true) RETURNING *`, [priceMinor]);
  return p;
}

describe("e-mail + password accounts", () => {
  let h: Harness;
  beforeEach(async () => { h = await harness(); });

  it("signs up with e-mail + password: account created, password hashed, session cookie, no phone needed", async () => {
    const r = await signup(h, "  Ada@Example.COM ");
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.match(r.cookie, new RegExp(`^${SESSION_COOKIE}=`));
    assert.equal(r.body.customer.email, "ada@example.com");
    assert.equal(r.body.customer.phoneDisplay, "ada@example.com");
    assert.equal(r.body.trial.status, "new_customer");
    const [c] = await h.db.query<Customer>("SELECT * FROM customers WHERE email = 'ada@example.com'");
    assert.equal(c.phone_e164, null);
    assert.ok(c.identity_verified_at, "identity_verified_at is set from password_set_at");
    assert.match(c.password_hash ?? "", /^scrypt\$/);
    assert.ok(!c.password_hash!.includes("s3cret-pass"));
    assert.ok(verifyCustomerPassword("s3cret-pass", c.password_hash));
  });

  it("refuses bad e-mails, short passwords, a taken e-mail and a taken phone", async () => {
    assert.equal((await signup(h, "not-an-email")).body.error, "invalid_email");
    assert.equal((await signup(h, "a@b.co", "short")).body.error, "weak_password");
    assert.equal((await signup(h)).status, 201);
    const dup = await signup(h, "ADA@example.com");
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error, "email_taken");
    const withPhone = await run(P.handleSignup(req("/x", "POST", { email: "b@example.com", password: "s3cret-pass", phone: "0803 123 4567" }), h.portal));
    assert.equal(withPhone.status, 201);
    assert.equal(withPhone.body.customer.phoneE164, "+2348031234567");
    const phoneDup = await run(P.handleSignup(req("/x", "POST", { email: "c@example.com", password: "s3cret-pass", phone: "+2348031234567" }), h.portal));
    assert.equal(phoneDup.body.error, "phone_taken");
  });

  it("logs in with the right password, refuses a wrong one the same way as an unknown e-mail, and locks after 5 failures", async () => {
    await signup(h);
    const ok = await run(P.handleLogin(req("/x", "POST", { email: "ADA@example.com", password: "s3cret-pass" }), h.portal));
    assert.equal(ok.status, 200);
    assert.ok(ok.cookie);
    const wrong = await run(P.handleLogin(req("/x", "POST", { email: "ada@example.com", password: "nope-nope" }), h.portal));
    const unknown = await run(P.handleLogin(req("/x", "POST", { email: "who@example.com", password: "nope-nope" }), h.portal));
    assert.deepEqual([wrong.status, wrong.body.error], [401, "invalid_credentials"]);
    assert.deepEqual([unknown.status, unknown.body.error, unknown.body.message], [401, "invalid_credentials", wrong.body.message]);
    for (let i = 0; i < 4; i++) await run(P.handleLogin(req("/x", "POST", { email: "ada@example.com", password: "nope-nope" }), h.portal));
    const locked = await run(P.handleLogin(req("/x", "POST", { email: "ada@example.com", password: "s3cret-pass" }), h.portal));
    assert.equal(locked.status, 429);
  });

  it("a signed-up customer can register two devices; suspended accounts cannot sign in", async () => {
    const s = await signup(h);
    for (const label of ["Phone", "Laptop"]) {
      const d = await run(P.handleRegisterDevice(req("/x", "POST", { macAddress: nextMac(), label }), h.portal).catch((e) => { throw e; }));
      assert.equal(d.status, 401, "no cookie -> not signed in");
      const ok = await run(P.handleRegisterDevice(req("/x", "POST", { macAddress: nextMac(), label }, s.cookie), h.portal));
      assert.equal(ok.status, 201, JSON.stringify(ok.body));
    }
    const third = await run(P.handleRegisterDevice(req("/x", "POST", { macAddress: nextMac() }, s.cookie), h.portal));
    assert.equal(third.status, 409);
    await h.db.query("UPDATE customers SET account_status = 'suspended' WHERE email = 'ada@example.com'");
    const login = await run(P.handleLogin(req("/x", "POST", { email: "ada@example.com", password: "s3cret-pass" }), h.portal));
    assert.equal(login.status, 403);
  });

  it("changes the password (needs the current one) and an admin reset gives a one-time temporary password", async () => {
    const s = await signup(h);
    const bad = await run(P.handleChangePassword(req("/x", "POST", { currentPassword: "wrong", newPassword: "another-pass" }, s.cookie), h.portal));
    assert.equal(bad.status, 401);
    const good = await run(P.handleChangePassword(req("/x", "POST", { currentPassword: "s3cret-pass", newPassword: "another-pass" }, s.cookie), h.portal));
    assert.equal(good.status, 200);
    const [c] = await h.db.query<Customer>("SELECT * FROM customers WHERE email = 'ada@example.com'");
    const cookie = await adminCookie(h);
    const reset = await run(H.handleResetCustomerPassword(req("/x", "POST", { reason: "forgot password" }, cookie), h.admin, c.id));
    assert.equal(reset.status, 200, JSON.stringify(reset.body));
    assert.match(reset.body.temporaryPassword, /^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/);
    const login = await run(P.handleLogin(req("/x", "POST", { email: "ada@example.com", password: reset.body.temporaryPassword }), h.portal));
    assert.equal(login.status, 200);
    const [audit] = await h.db.query<{ after_state: any }>("SELECT after_state FROM audit_logs WHERE action = 'admin.customer_password_reset'");
    assert.ok(!JSON.stringify(audit.after_state).includes(reset.body.temporaryPassword), "the temporary password is never logged");
  });

  it("legacy phone + OTP routes are off by default", () => {
    assert.equal(P.phoneOtpEnabled({}), false);
    assert.equal(P.phoneOtpEnabled({ PHONE_OTP_ENABLED: "1" }), true);
    assert.equal(P.phoneOtpDisabledResponse().status, 410);
  });
});

describe("one device belongs to one account (0012)", () => {
  let h: Harness;
  beforeEach(async () => { h = await harness(); });
  const addDevice = (cookie: string, macAddress: string) =>
    run(P.handleRegisterDevice(req("/x", "POST", { macAddress, label: "Phone" }, cookie), h.portal));

  it("a MAC registered by one e-mail account can never be added to a second account, even after removal", async () => {
    const a = (await signup(h, "a@example.com")).cookie;
    const b = (await signup(h, "b@example.com")).cookie;
    const mac = nextMac();
    const first = await addDevice(a, mac);
    assert.equal(first.status, 201);

    const whileActive = await addDevice(b, mac);
    assert.deepEqual([whileActive.status, whileActive.body.error], [409, "mac_bound_to_other_account"]);
    assert.doesNotMatch(whileActive.body.message, /a@example\.com/, "the other account is never revealed");

    // Account A removes it; B still cannot take it.
    await h.db.query("UPDATE registered_devices SET status = 'removed', removed_at = now() WHERE id = $1", [first.body.device.id]);
    const afterRemoval = await addDevice(b, mac);
    assert.equal(afterRemoval.body.error, "mac_bound_to_other_account");
    assert.equal(await count(h.db, "SELECT count(*)::int AS n FROM audit_logs WHERE action = 'device.mac_bound_to_other_account'"), 2);

    // The owner can add it back.
    const again = await addDevice(a, mac);
    assert.equal(again.status, 201, JSON.stringify(again.body));
  });

  it("the database refuses it too, whatever path inserts the row", async () => {
    await signup(h, "a@example.com"); await signup(h, "b@example.com");
    const [ca] = await h.db.query<Customer>("SELECT * FROM customers WHERE email = 'a@example.com'");
    const [cb] = await h.db.query<Customer>("SELECT * FROM customers WHERE email = 'b@example.com'");
    const mac = nextMac();
    await registerDevice(h.db, { customerId: ca.id, macAddress: mac });
    await h.db.query("UPDATE registered_devices SET status = 'removed', removed_at = now() WHERE mac_address = $1", [mac]);
    await assert.rejects(
      h.db.query("INSERT INTO registered_devices (customer_id, slot, mac_address) VALUES ($1, 1, $2)", [cb.id, mac]),
      /mac_bound_to_other_account/);
    await assert.rejects(h.db.query("DELETE FROM device_mac_bindings"), /append-only|not allowed|forbid|mutation/i);
  });

  it("an admin release (after removing the device) lets the next account own it; the attempt list shows who tried", async () => {
    const a = (await signup(h, "a@example.com")).cookie;
    const b = (await signup(h, "b@example.com")).cookie;
    const mac = nextMac();
    const dev = (await addDevice(a, mac)).body.device;
    await addDevice(b, mac);
    const admin = await adminCookie(h);
    const rel = (body: unknown) => run(H.handleReleaseDeviceMac(req("/x", "POST", body, admin), h.admin));
    assert.equal((await rel({ macAddress: mac })).body.error, "reason_required");
    const stillActive = await rel({ macAddress: mac, reason: "sold" });
    assert.deepEqual([stillActive.status, stillActive.body.error], [409, "device_still_active"]);
    const [ca] = await h.db.query<Customer>("SELECT * FROM customers WHERE email = 'a@example.com'");
    await run(H.handleRemoveDevice(req("/x", "DELETE", { reason: "sold" }, admin), h.admin, ca.id, dev.id));
    const ok = await rel({ macAddress: mac.toUpperCase(), reason: "Phone sold to b@example.com" });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((await addDevice(b, mac)).status, 201);
    assert.equal((await addDevice(a, mac)).body.error, "mac_bound_to_other_account", "now B owns it");
    const { listForeignDeviceAttempts } = await import("../src/admin/customers.ts");
    const attempts = await listForeignDeviceAttempts(h.db);
    assert.ok(attempts.some((x) => x.triedBy === "b@example.com" && x.owner === "a@example.com"));
  });
});

describe("manual bank transfer", () => {
  let h: Harness;
  let cookie: string;
  let pkg: Package;
  beforeEach(async () => {
    h = await harness();
    cookie = (await signup(h)).cookie;
    pkg = await onSalePackage(h.db);
  });

  const start = (body: unknown, c = cookie, ctx = h.pay) => run(Pay.handleCreateBankTransfer(req("/api/payments/bank-transfer", "POST", body, c), ctx));

  it("is off until the bank details are configured", async () => {
    const off = await harness({});
    const c = (await signup(off, "z@example.com")).cookie;
    const r = await start({ packageId: (await onSalePackage(off.db)).id }, c, off.pay);
    assert.equal(r.status, 503);
    assert.equal(r.body.error, "bank_transfer_not_configured");
  });

  it("opens a pending transfer priced from the package row, with bank details and a short reference", async () => {
    const r = await start({ packageId: pkg.id, payerName: "Ada O." });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.match(r.body.transfer.reference, /^XT-[A-Z2-9]{6}$/);
    assert.equal(r.body.transfer.amountMinor, 150_000);
    assert.equal(r.body.transfer.status, "pending");
    assert.equal(r.body.bank.accountNumber, "0000000000");
    const [p] = await h.db.query<PaymentTransaction>("SELECT * FROM payment_transactions WHERE provider_reference = $1", [r.body.transfer.reference]);
    assert.deepEqual([p.provider, p.provider_mode, p.status, Number(p.amount_minor)], ["bank_transfer", "live", "pending", 150_000]);
    const list = await run(Pay.handleListBankTransfers(req("/x", "GET", undefined, cookie), h.pay));
    assert.equal(list.body.transfers.length, 1);
  });

  it("refuses: signed out, a caller amount, a draft / fixture package, and more than 3 pending transfers", async () => {
    assert.equal((await start({ packageId: pkg.id }, "")).status, 401);
    assert.equal((await start({ packageId: pkg.id, amount: 1 })).body.error, "caller_amount_rejected");
    const [fixture] = await h.db.query<Package>("SELECT * FROM packages WHERE approval_status = 'fixture' LIMIT 1");
    assert.equal((await start({ packageId: fixture.id })).body.error, "package_not_sellable");
    for (let i = 0; i < MAX_PENDING_TRANSFERS; i++) assert.equal((await start({ packageId: pkg.id })).status, 201);
    const tooMany = await start({ packageId: pkg.id });
    assert.equal(tooMany.status, 429);
    assert.equal(tooMany.body.error, "too_many_pending_transfers");
  });

  it("admin CONFIRMS the exact amount: package credited once, access hook called, final and audited", async () => {
    const t = (await start({ packageId: pkg.id })).body.transfer;
    const admin = await adminCookie(h);
    const short = await run(H.handleConfirmTransfer(req("/x", "POST", { amountReceived: "1000", note: "saw 1000" }, admin), h.admin, t.id));
    assert.equal(short.status, 422);
    assert.equal(short.body.error, "amount_mismatch");
    const noNote = await run(H.handleConfirmTransfer(req("/x", "POST", { amountReceived: "1500" }, admin), h.admin, t.id));
    assert.equal(noNote.body.error, "reason_required");

    const ok = await run(H.handleConfirmTransfer(req("/x", "POST", { amountReceived: "₦1,500", note: "Seen in bank app" }, admin), h.admin, t.id));
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.decision, "confirmed");
    assert.equal(ok.body.trialStatus, "paid_access");
    assert.equal(h.hook.events.length, 1);
    assert.equal(h.hook.events[0].paymentId, t.id);

    const [p] = await h.db.query<PaymentTransaction>("SELECT * FROM payment_transactions WHERE id = $1", [t.id]);
    assert.equal(p.status, "success");
    assert.equal(await count(h.db, "SELECT count(*)::int AS n FROM entitlements WHERE payment_transaction_id = $1 AND source_type = 'paid'", [t.id]), 1);
    assert.equal(await count(h.db, "SELECT count(*)::int AS n FROM entitlement_ledger WHERE payment_transaction_id = $1 AND entry_type = 'credit'", [t.id]), 1);
    assert.equal(await count(h.db, "SELECT count(*)::int AS n FROM audit_logs WHERE action = 'payment.bank_transfer_confirmed' AND entity_id = $1", [t.id]), 1);

    const again = await run(H.handleConfirmTransfer(req("/x", "POST", { amountReceived: "1500", note: "twice" }, admin), h.admin, t.id));
    assert.equal(again.status, 409);
    const reject = await run(H.handleRejectTransfer(req("/x", "POST", { note: "changed mind" }, admin), h.admin, t.id));
    assert.equal(reject.status, 409);

    const mine = await run(Pay.handleListBankTransfers(req("/x", "GET", undefined, cookie), h.pay));
    assert.equal(mine.body.transfers[0].status, "confirmed");

    // A wrong confirmation is undone with a reversal (revokes what is left).
    const rev = await run(H.handleReversePayment(req("/x", "POST", { reason: "confirmed by mistake" }, admin), h.admin, t.id));
    assert.equal(rev.status, 200, JSON.stringify(rev.body));
    assert.ok(rev.body.revokedEntitlementId);
  });

  it("admin REJECTS: nothing credited, the customer sees the reason", async () => {
    const t = (await start({ packageId: pkg.id })).body.transfer;
    const admin = await adminCookie(h);
    const r = await run(H.handleRejectTransfer(req("/x", "POST", { note: "No transfer received" }, admin), h.admin, t.id));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(await count(h.db, "SELECT count(*)::int AS n FROM entitlements WHERE payment_transaction_id = $1", [t.id]), 0);
    const mine = await run(Pay.handleListBankTransfers(req("/x", "GET", undefined, cookie), h.pay));
    assert.deepEqual([mine.body.transfers[0].status, mine.body.transfers[0].adminNote], ["rejected", "No transfer received"]);
    assert.equal(h.hook.events.length, 0);
  });

  it("the database refuses to mark a bank transfer successful without an admin confirmation", async () => {
    const t = (await start({ packageId: pkg.id })).body.transfer;
    await assert.rejects(h.db.query(
      `UPDATE payment_transactions SET status = 'success', verified_status = 'success', verified_amount_minor = amount_minor,
              verified_currency = currency, verified_at = now(), settled_at = now() WHERE id = $1`, [t.id]),
      /needs an admin confirmation/);
  });

  it("admin payments list shows pending transfers first; the customer catalogue shows only packages on sale", async () => {
    await start({ packageId: pkg.id, payerName: "Ada O." });
    const admin = await adminCookie(h);
    const list = await run(H.handleListPayments(req("/x", "GET", undefined, admin), h.admin));
    assert.equal(list.body.pendingBankTransfers, 1);
    assert.equal(list.body.payments[0].bankTransfer.payerName, "Ada O.");
    assert.equal(list.body.payments[0].customerLabel, "ada@example.com");
    const live = await loadCatalogue(customerContext(h.portal, { NODE_ENV: "production" }));
    assert.deepEqual(live.packages.map((p) => p.code), ["WEEK-TEST"]);
    assert.equal(live.packages[0].checkout.enabled, true);
  });

  it("parses naira amounts typed by an admin", () => {
    assert.equal(parseNairaToMinor("1500"), 150000);
    assert.equal(parseNairaToMinor("₦1,500.50"), 150050);
    assert.equal(parseNairaToMinor(1500), 150000);
    assert.equal(parseNairaToMinor("abc"), null);
    assert.equal(parseNairaToMinor("0"), null);
  });
});

