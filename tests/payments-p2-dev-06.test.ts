// P2-DEV-06: payment management service and Paystack TEST MODE.
//
// Every test runs on a FRESH in-memory PostgreSQL with the illustrative seed. Packages that
// CAN be paid for are TEST-ONLY rows (code TEST-ONLY-P2DEV06-*, fictional amounts) created
// inside these throwaway databases; db/seeds is never modified. globalThis.fetch is trapped
// for the whole file, so ANY real network call fails the suite: the local test double makes
// none, and the Paystack test-mode adapter is driven through an injected mock fetch.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { Db } from "../src/db/client.ts";
import type { AuditLog, Package, PaymentTransaction } from "../src/db/types.ts";
import { getAccountState } from "../src/db/entitlements.ts";
import { handleCheckout } from "../src/customer/handlers.ts";
import { createSessionToken, SESSION_COOKIE } from "../src/portal/session.ts";
import {
  computeWebhookSignature, createPaymentProvider, generateReference, isPaymentError, loadPaymentConfig,
  LocalTestDoublePaymentProvider, NoopLoggedAccessHook, PaymentService, PaystackTestModeProvider,
  type AccessAuthorisationEvent, type AccessAuthorisationHook, type FetchLike,
} from "../src/payments/index.ts";
import {
  handleInitializePayment, handlePaymentCallback, handlePaymentStatus, handlePaymentWebhook, type PaymentContext,
} from "../src/payments/handlers.ts";
import { count, createCustomer, customerAfterTrial, freshDb } from "./helpers.ts";

// Clearly fake test-only key material (never a real credential).
const FAKE_TEST_KEY = "sk_test_FAKEFORUNITTESTSONLY0000000000000000";
const FAKE_LIVE_KEY = "sk_live_FAKEFORUNITTESTSONLY0000000000000000";
const SESSION_SECRET = "test-only-session-secret-p2dev06";
const PRICE = 12345; // fictional kobo amount, test-only

let realFetch: typeof fetch;
before(() => {
  realFetch = globalThis.fetch;
  globalThis.fetch = (() => { throw new Error("REAL NETWORK CALL attempted during P2-DEV-06 tests"); }) as typeof fetch;
});
after(() => { globalThis.fetch = realFetch; });

let pkgN = 0;
async function testOnlySellablePackage(db: Db, opts: { price?: number; currency?: string } = {}): Promise<Package> {
  pkgN += 1;
  const [p] = await db.query<Package>(
    `INSERT INTO packages (code, name, package_type, time_allowance_seconds, validity_seconds, price_minor, currency,
                           approval_status, is_sellable, notes)
     VALUES ($1, $2, 'time', 3600, 86400, $3, $4, 'approved', true, 'TEST-ONLY FIXTURE (P2-DEV-06 tests) - not a tariff') RETURNING *`,
    [`TEST-ONLY-P2DEV06-${pkgN}`, `Test-only package ${pkgN}`, opts.price ?? PRICE, opts.currency ?? "NGN"]);
  return p;
}

class RecordingHook implements AccessAuthorisationHook {
  readonly calls: AccessAuthorisationEvent[] = [];
  private readonly inner: NoopLoggedAccessHook;
  constructor(db: Db) { this.inner = new NoopLoggedAccessHook(db); }
  async authoriseAccess(e: AccessAuthorisationEvent) { this.calls.push(e); return this.inner.authoriseAccess(e); }
}

function setup(db: Db) {
  const provider = new LocalTestDoublePaymentProvider({ signingSecret: "local_test_double_whsec_UNIT_TESTS_ONLY" });
  const hook = new RecordingHook(db);
  const service = new PaymentService({ db, provider, accessHook: hook });
  return { provider, hook, service };
}

const audits = (db: Db, action: string) => db.query<AuditLog>("SELECT * FROM audit_logs WHERE action = $1 ORDER BY id", [action]);
const paidEntitlements = (db: Db, customerId: string) =>
  count(db, "SELECT count(*)::int AS n FROM entitlements WHERE customer_id = $1 AND source_type = 'paid'", [customerId]);
const credits = (db: Db, paymentId: string) =>
  count(db, "SELECT count(*)::int AS n FROM entitlement_ledger WHERE payment_transaction_id = $1 AND entry_type = 'credit'", [paymentId]);
const paymentRow = async (db: Db, id: string) =>
  (await db.query<PaymentTransaction>("SELECT * FROM payment_transactions WHERE id = $1", [id]))[0];

describe("P2-DEV-06 payment config: live-payments gate closed", () => {
  it("defaults to the zero-network local test double when no key is configured", () => {
    for (const env of [{}, { PAYMENT_PROVIDER: "" }, { PAYMENT_PROVIDER: "local_test_double" }]) {
      const c = loadPaymentConfig(env);
      assert.equal(c.provider, "local_test_double");
      assert.equal(c.mode, "test");
      assert.equal(c.livePaymentsEnabled, false);
      assert.ok(createPaymentProvider(c) instanceof LocalTestDoublePaymentProvider);
    }
  });

  it("selects Paystack test mode only for an sk_test_ key", () => {
    const c = loadPaymentConfig({ PAYSTACK_SECRET_KEY: FAKE_TEST_KEY });
    assert.equal(c.provider, "paystack_test");
    assert.equal(c.paystackWebhookSecret, FAKE_TEST_KEY, "Paystack signs webhooks with the secret key");
    assert.equal(c.paystackApiBaseUrl, "https://api.paystack.co");
    assert.ok(createPaymentProvider(c) instanceof PaystackTestModeProvider);
    assert.equal(loadPaymentConfig({ PAYMENT_PROVIDER: "paystack_test", PAYSTACK_SECRET_KEY: FAKE_TEST_KEY }).provider, "paystack_test");
  });

  it("refuses sk_live_ / pk_live_ keys and live provider names with live_payments_closed", () => {
    const refused = [
      { PAYSTACK_SECRET_KEY: FAKE_LIVE_KEY },
      { PAYMENT_PROVIDER: "paystack_test", PAYSTACK_SECRET_KEY: FAKE_LIVE_KEY },
      { PAYMENT_PROVIDER: "local_test_double", PAYSTACK_SECRET_KEY: FAKE_LIVE_KEY },
      { PAYSTACK_PUBLIC_KEY: "pk_live_FAKE000" },
      { PAYSTACK_SECRET_KEY: FAKE_TEST_KEY, PAYSTACK_WEBHOOK_SECRET: FAKE_LIVE_KEY },
      { PAYMENT_PROVIDER: "paystack_test" },                                  // no key
      { PAYMENT_PROVIDER: "paystack_test", PAYSTACK_SECRET_KEY: "pk_test_ABC" }, // not a secret test key
      { PAYMENT_PROVIDER: "paystack_test", PAYSTACK_SECRET_KEY: "random-secret" },
      { PAYSTACK_SECRET_KEY: "whatever" },
      { PAYMENT_PROVIDER: "paystack_live" },
      { PAYMENT_PROVIDER: "paystack" },
      { PAYMENT_PROVIDER: "live" },
    ];
    for (const env of refused) {
      assert.throws(() => loadPaymentConfig(env), (e) => isPaymentError(e, "live_payments_closed"), JSON.stringify(env));
    }
    assert.throws(() => loadPaymentConfig({ PAYMENT_PROVIDER: "flutterwave" }), (e) => isPaymentError(e, "payment_config_invalid"));
    assert.throws(() => loadPaymentConfig({ PAYSTACK_API_BASE_URL: "http://api.paystack.co" }), (e) => isPaymentError(e, "payment_config_invalid"));
  });

  it("the Paystack adapter refuses live / non-test keys for API calls AND webhook verification", () => {
    for (const secretKey of [FAKE_LIVE_KEY, "", "pk_test_X", "sk_xxx"]) {
      assert.throws(() => new PaystackTestModeProvider({ secretKey, fetch: async () => { throw new Error("no"); } }),
        (e) => isPaymentError(e, "live_payments_closed"), secretKey);
    }
    assert.throws(() => new PaystackTestModeProvider({ secretKey: FAKE_TEST_KEY, webhookSecret: FAKE_LIVE_KEY }),
      (e) => isPaymentError(e, "live_payments_closed"));
  });

  it("references are unique, prefixed XCEL-TEST- and cryptographically random", () => {
    const refs = new Set(Array.from({ length: 500 }, () => generateReference()));
    assert.equal(refs.size, 500);
    for (const r of refs) assert.match(r, /^XCEL-TEST-\d{8}-[0-9A-F]{24}$/);
  });
});

describe("P2-DEV-06 payment service (local test double, zero network)", () => {
  let db: Db;
  before(async () => { db = await freshDb(); });
  after(() => db.close());

  it("happy path: DB-priced initialize -> signed webhook -> server verify -> credited once -> no trial -> hook audited", async () => {
    const { provider, hook, service } = setup(db);
    const { customer } = await customerAfterTrial(db);
    const pkg = await testOnlySellablePackage(db);
    const trialsBefore = await count(db, "SELECT count(*)::int AS n FROM trial_cycles WHERE customer_id = $1", [customer.id]);

    const init = await service.initializePayment({ customerId: customer.id, packageId: pkg.id });
    assert.equal(init.amountMinor, PRICE);
    assert.equal(init.currency, "NGN");
    assert.equal(init.mode, "test");
    assert.equal(init.provider, "local_test_double");
    assert.match(init.reference, /^XCEL-TEST-/);
    assert.equal(init.checkoutUrl, `/api/payments/callback?reference=${init.reference}&provider=local_test_double`);
    const row = await paymentRow(db, init.paymentId);
    assert.deepEqual([row.status, row.amount_minor, row.currency, row.provider, row.provider_mode], ["pending", PRICE, "NGN", "test_stub", "test"]);
    assert.equal(provider.recorded(init.reference)?.amountMinor, PRICE, "the provider received the DB amount");
    assert.equal((await audits(db, "payment.initialized")).at(-1)?.entity_id, init.paymentId);

    provider.simulate(init.reference, "success");
    const { rawBody, signature } = provider.buildWebhook(init.reference);
    const res = await service.handleWebhook({ rawBody, signatureHeader: signature });
    assert.equal(res.ok, true);
    assert.ok(res.ok && res.status === "credited");
    assert.equal(res.trialsIssuedByPayment, 0);
    assert.deepEqual(res.access, { authorised: false, mode: "stub_noop", reason: "radius_integration_not_built_p2_dev_08" });
    assert.deepEqual(provider.verifyCalls, [init.reference], "verified independently on the server");

    const settled = await paymentRow(db, init.paymentId);
    assert.deepEqual([settled.status, settled.verified_status, settled.verified_amount_minor, settled.verified_currency],
      ["success", "success", PRICE, "NGN"]);
    assert.equal(await paidEntitlements(db, customer.id), 1);
    assert.equal(await credits(db, init.paymentId), 1);
    const state = await getAccountState(db, customer.id);
    assert.equal(state.trial_status, "paid_access");
    assert.equal(state.trials.length, trialsBefore, "a payment never issues a trial");
    assert.equal(hook.calls.length, 1);
    assert.equal(hook.calls[0].entitlementId, res.entitlementId);
    const noop = (await audits(db, "access.authorise_hook_noop")).filter((a) => a.entity_id === customer.id);
    assert.equal(noop.length, 1);
    assert.equal((noop[0].after_state as any).authorised, false);
    assert.equal((noop[0].after_state as any).mode, "stub_noop");

    const status = await service.handleCallbackRedirect({ reference: init.reference });
    assert.deepEqual([status.status, status.verifiedByServer, status.entitlementCredited], ["settled", true, true]);
  });

  for (const outcome of ["failed", "abandoned"] as const) {
    it(`${outcome} payment: settled as ${outcome}, never credits, never calls authoriseAccess`, async () => {
      const { provider, hook, service } = setup(db);
      const { customer } = await customerAfterTrial(db);
      const pkg = await testOnlySellablePackage(db);
      const init = await service.initializePayment({ customerId: customer.id, packageId: pkg.id });
      provider.simulate(init.reference, outcome);
      const { rawBody, signature } = provider.buildWebhook(init.reference);
      const res = await service.handleWebhook({ rawBody, signatureHeader: signature });
      assert.ok(res.ok && res.status === "rejected_verification");
      assert.equal(res.rejection, outcome === "failed" ? "provider_failed" : "provider_abandoned");
      assert.equal((await paymentRow(db, init.paymentId)).status, outcome);
      assert.equal(await paidEntitlements(db, customer.id), 0);
      assert.equal(hook.calls.length, 0);
      assert.equal((await audits(db, `payment.${outcome}`)).filter((a) => a.entity_id === init.paymentId).length, 1);
      assert.equal((await getAccountState(db, customer.id)).trial_status, "payment_required");
      // A later "success" delivery for the same reference cannot resurrect it.
      provider.simulate(init.reference, "success");
      const again = await service.handleWebhook({ rawBody, signatureHeader: signature });
      assert.ok(again.ok && again.status === "duplicate_already_settled");
      assert.equal(await paidEntitlements(db, customer.id), 0);
    });
  }

  it("duplicate webhooks (replayed and concurrent) credit exactly once", async () => {
    const { provider, hook, service } = setup(db);
    const { customer } = await customerAfterTrial(db);
    const pkg = await testOnlySellablePackage(db);
    const init = await service.initializePayment({ customerId: customer.id, packageId: pkg.id });
    provider.simulate(init.reference, "success");
    const { rawBody, signature } = provider.buildWebhook(init.reference);

    const concurrent = await Promise.all(Array.from({ length: 6 }, () => service.handleWebhook({ rawBody, signatureHeader: signature })));
    const replay = await service.handleWebhook({ rawBody, signatureHeader: signature });
    const all = [...concurrent, replay];
    assert.equal(all.filter((r) => r.ok && r.status === "credited").length, 1);
    assert.equal(all.filter((r) => r.ok && r.status === "duplicate_already_settled").length, 6);
    assert.equal(await paidEntitlements(db, customer.id), 1);
    assert.equal(await credits(db, init.paymentId), 1);
    assert.equal(await count(db, "SELECT count(*)::int AS n FROM payment_webhooks WHERE provider_reference = $1", [init.reference]), 7);
    assert.equal(await count(db,
      "SELECT count(*)::int AS n FROM payment_webhooks WHERE provider_reference = $1 AND processing_result = 'credited'", [init.reference]), 1);
    assert.equal(hook.calls.length, 1, "authoriseAccess called once");
  });

  it("invalid webhook signatures (missing, bad hex, wrong secret, tampered body) are rejected, audited and never credit", async () => {
    const { provider, hook, service } = setup(db);
    const { customer } = await customerAfterTrial(db);
    const pkg = await testOnlySellablePackage(db);
    const init = await service.initializePayment({ customerId: customer.id, packageId: pkg.id });
    provider.simulate(init.reference, "success");
    const { rawBody, signature } = provider.buildWebhook(init.reference);
    const tampered = rawBody.replace(`"amount":${PRICE}`, `"amount":${PRICE * 100}`);
    assert.notEqual(tampered, rawBody);
    const before = (await audits(db, "payment.webhook_invalid_signature")).length;
    const cases: [string | Buffer, string | null, string][] = [
      [rawBody, null, "missing"],
      [rawBody, "", "missing"],
      [rawBody, "zz-not-hex", "malformed"],
      [rawBody, signature.slice(0, 64), "malformed"],
      [rawBody, computeWebhookSignature("some-other-secret", rawBody), "mismatch"],
      [rawBody, signature.replace(/.$/, (c) => (c === "0" ? "1" : "0")), "mismatch"],
      [tampered, signature, "mismatch"],
      [Buffer.from(rawBody + " "), signature, "mismatch"],
    ];
    for (const [body, header, reason] of cases) {
      const res = await service.handleWebhook({ rawBody: body, signatureHeader: header });
      assert.deepEqual([res.ok, !res.ok && res.code], [false, "invalid_webhook_signature"], `${reason}: ${header}`);
    }
    const logged = (await audits(db, "payment.webhook_invalid_signature")).slice(before);
    assert.deepEqual(logged.map((a) => (a.after_state as any).reason), cases.map((c) => c[2]));
    assert.equal(provider.verifyCalls.length, 0, "nothing is verified or parsed before the signature passes");
    assert.equal((await paymentRow(db, init.paymentId)).status, "pending");
    assert.equal(await paidEntitlements(db, customer.id), 0);
    assert.equal(hook.calls.length, 0);
    const stored = await db.query<{ signature_valid: boolean; processing_result: string; payload: any }>(
      "SELECT signature_valid, processing_result, payload FROM payment_webhooks WHERE event_type = 'unverified' ORDER BY id DESC LIMIT 1");
    assert.deepEqual([stored[0].signature_valid, stored[0].processing_result, stored[0].payload.unparsed], [false, "rejected_signature", true]);
  });

  for (const [outcome, rejection, action] of [
    ["amount_mismatch_low", "amount_mismatch", "payment.amount_mismatch"],
    ["amount_mismatch_high", "amount_mismatch", "payment.amount_mismatch"],
    ["currency_mismatch", "currency_mismatch", "payment.currency_mismatch"],
    ["reference_mismatch", "reference_mismatch", "payment.reference_mismatch"],
  ] as const) {
    it(`${outcome}: rejected, flagged in audit_logs (${action}), left pending for reconciliation, never credits`, async () => {
      const { provider, hook, service } = setup(db);
      const { customer } = await customerAfterTrial(db);
      const pkg = await testOnlySellablePackage(db);
      const init = await service.initializePayment({ customerId: customer.id, packageId: pkg.id });
      provider.simulate(init.reference, outcome);
      const { rawBody, signature } = provider.buildWebhook(init.reference);
      for (let i = 0; i < 2; i++) { // a retried delivery is re-verified and rejected again
        const res = await service.handleWebhook({ rawBody, signatureHeader: signature });
        assert.ok(res.ok && res.status === "rejected_verification");
        assert.equal(res.rejection, rejection);
      }
      const flagged = (await audits(db, action)).filter((a) => a.entity_id === init.paymentId);
      assert.equal(flagged.length, 2);
      assert.equal((flagged[0].after_state as any).credited, false);
      const row = await paymentRow(db, init.paymentId);
      assert.equal(row.status, "pending");
      assert.equal(row.settled_at, null);
      assert.equal(await paidEntitlements(db, customer.id), 0);
      assert.equal(hook.calls.length, 0);
      if (outcome === "currency_mismatch") assert.equal((flagged[0].after_state as any).verified.currency, "USD");
    });
  }

  it("browser redirect / callback without server webhook verification never credits", async () => {
    const { provider, hook, service } = setup(db);
    const { customer } = await customerAfterTrial(db);
    const pkg = await testOnlySellablePackage(db);
    const init = await service.initializePayment({ customerId: customer.id, packageId: pkg.id });
    provider.simulate(init.reference, "success"); // even if the provider WOULD say success
    for (let i = 0; i < 3; i++) {
      const s = await service.handleCallbackRedirect({ reference: init.reference });
      assert.deepEqual([s.status, s.verifiedByServer, s.entitlementCredited], ["pending", false, false]);
      assert.match(s.message, /does not credit/);
    }
    const ctx = paymentCtx(db, service);
    const http = await handlePaymentCallback(new Request(`http://portal.test/api/payments/callback?trxref=${init.reference}&reference=${init.reference}`), ctx);
    const body = await http.json() as any;
    assert.deepEqual([http.status, body.status, body.verifiedByServer, body.source], [200, "pending", false, "browser_redirect_read_only"]);
    assert.equal((await paymentRow(db, init.paymentId)).status, "pending");
    assert.equal(await paidEntitlements(db, customer.id), 0);
    assert.equal(provider.verifyCalls.length, 0, "the redirect does not even trigger verification");
    assert.equal(hook.calls.length, 0);
    assert.equal(await count(db, "SELECT count(*)::int AS n FROM payment_webhooks WHERE provider_reference = $1", [init.reference]), 0);
    await assert.rejects(service.handleCallbackRedirect({ reference: "XCEL-TEST-UNKNOWN" }), (e) => isPaymentError(e, "payment_not_found"));
  });

  it("illustrative / unpriced / draft / non-NGN packages are refused; caller amounts and currencies are never trusted", async () => {
    const { service } = setup(db);
    const customer = await createCustomer(db);
    const fixtures = await db.query<Package>("SELECT * FROM packages WHERE code LIKE 'FIXTURE-%'");
    assert.equal(fixtures.length, 6);
    for (const f of fixtures) {
      await assert.rejects(service.initializePayment({ customerId: customer.id, packageId: f.id }),
        (e) => isPaymentError(e, "package_not_sellable"), f.code);
    }
    const [draft] = await db.query<Package>(
      `INSERT INTO packages (code, name, package_type, time_allowance_seconds, validity_seconds, price_minor, approval_status, is_sellable, notes)
       VALUES ('TEST-ONLY-DRAFT', 'Draft', 'time', 60, 60, 500, 'draft', false, 'TEST-ONLY') RETURNING *`);
    await assert.rejects(service.initializePayment({ customerId: customer.id, packageId: draft.id }), (e) => isPaymentError(e, "package_not_sellable"));
    const usd = await testOnlySellablePackage(db, { currency: "USD" });
    await assert.rejects(service.initializePayment({ customerId: customer.id, packageId: usd.id }), (e) => isPaymentError(e, "package_not_sellable"));
    await assert.rejects(service.initializePayment({ customerId: customer.id, packageId: "00000000-0000-0000-0000-000000000000" }),
      (e) => isPaymentError(e, "package_not_found"));

    const pkg = await testOnlySellablePackage(db);
    for (const key of ["amount", "amountMinor", "currency", "price_minor"]) {
      await assert.rejects(service.initializePayment({ customerId: customer.id, packageId: pkg.id, [key]: key === "currency" ? "USD" : 1 } as any),
        (e) => isPaymentError(e, "caller_amount_rejected"), key);
    }
    const unverified = await createCustomer(db, { verified: false });
    await assert.rejects(service.initializePayment({ customerId: unverified.id, packageId: pkg.id }), (e) => isPaymentError(e, "customer_not_eligible"));
    await assert.rejects(service.initializePayment({ customerId: customer.id, packageId: pkg.id, callbackUrl: "https://evil.example/steal" }),
      (e) => isPaymentError(e, "callback_url_rejected"));
    assert.equal(await count(db, "SELECT count(*)::int AS n FROM payment_transactions WHERE customer_id = $1", [customer.id]), 0,
      "no refused request wrote a payment row");
    const ok = await service.initializePayment({ customerId: customer.id, packageId: pkg.id });
    assert.equal(ok.amountMinor, PRICE);
  });

  it("webhook for an unknown reference is acknowledged but credits nothing", async () => {
    const { provider, service } = setup(db);
    const rawBody = JSON.stringify({ event: "charge.success", data: { reference: "XCEL-TEST-NEVER-INITIALISED", amount: 1, currency: "NGN" } });
    const res = await service.handleWebhook({ rawBody, signatureHeader: provider.sign(rawBody) });
    assert.ok(res.ok && res.status === "no_matching_transaction" && !res.credited);
  });
});

// ---- HTTP contract ----------------------------------------------------------------------

function paymentCtx(db: Db, service: PaymentService | (() => PaymentService)): PaymentContext {
  return { db, sessionSecret: () => SESSION_SECRET, paymentService: typeof service === "function" ? service : () => service };
}
const cookieFor = (customerId: string) => `${SESSION_COOKIE}=${encodeURIComponent(createSessionToken(customerId, SESSION_SECRET))}`;
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`http://portal.test${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body) });

describe("P2-DEV-06 payment HTTP handlers", () => {
  let db: Db;
  before(async () => { db = await freshDb(); });
  after(() => db.close());

  it("initialize: signed-out 401, caller amount 400, fixture 403 package_not_sellable, live key 403 live_payments_closed", async () => {
    const { service } = setup(db);
    const ctx = paymentCtx(db, service);
    const { customer } = await customerAfterTrial(db);
    const [fixture] = await db.query<Package>("SELECT * FROM packages WHERE code = 'FIXTURE-STARTER'");
    const pkg = await testOnlySellablePackage(db);

    assert.equal((await handleInitializePayment(post("/api/payments/initialize", { packageId: pkg.id }), ctx)).status, 401);
    const cookie = { cookie: cookieFor(customer.id) };
    for (const extra of [{ amount: 1 }, { amountMinor: 1 }, { currency: "USD" }, { price: 100 }]) {
      const r = await handleInitializePayment(post("/api/payments/initialize", { packageId: pkg.id, ...extra }, cookie), ctx);
      assert.equal(r.status, 400);
      assert.equal(((await r.json()) as any).error, "caller_amount_rejected");
    }
    const notSellable = await handleInitializePayment(post("/api/payments/initialize", { packageId: fixture.id }, cookie), ctx);
    assert.equal(notSellable.status, 403);
    assert.equal(((await notSellable.json()) as any).error, "package_not_sellable");

    const liveCtx = paymentCtx(db, () => new PaymentService({ db, provider: createPaymentProvider(loadPaymentConfig({ PAYSTACK_SECRET_KEY: FAKE_LIVE_KEY })) }));
    const live = await handleInitializePayment(post("/api/payments/initialize", { packageId: pkg.id }, cookie), liveCtx);
    assert.equal(live.status, 403);
    assert.equal(((await live.json()) as any).error, "live_payments_closed");
    const liveHook = await handlePaymentWebhook(post("/api/payments/webhook", "{}", { "x-paystack-signature": "00" }), liveCtx);
    assert.equal(liveHook.status, 403);

    const ok = await handleInitializePayment(post("/api/payments/initialize", { packageId: pkg.id }, cookie), ctx);
    const body = await ok.json() as any;
    assert.equal(ok.status, 201);
    assert.deepEqual([body.amountMinor, body.currency, body.mode, body.livePaymentsEnabled], [PRICE, "NGN", "test", false]);

    // Owner-only status lookup.
    const mine = await handlePaymentStatus(new Request("http://portal.test/x", { headers: cookie }), ctx, body.reference);
    assert.equal(mine.status, 200);
    const other = await createCustomer(db);
    const theirs = await handlePaymentStatus(new Request("http://portal.test/x", { headers: { cookie: cookieFor(other.id) } }), ctx, body.reference);
    assert.equal(theirs.status, 404);
    assert.equal((await handlePaymentStatus(new Request("http://portal.test/x"), ctx, body.reference)).status, 401);
  });

  it("webhook: 401 for a bad signature, 200 + credited for a valid one, 200 duplicate afterwards", async () => {
    const { provider, service } = setup(db);
    const ctx = paymentCtx(db, service);
    const { customer } = await customerAfterTrial(db);
    const pkg = await testOnlySellablePackage(db);
    const init = await service.initializePayment({ customerId: customer.id, packageId: pkg.id });
    provider.simulate(init.reference, "success");
    const { rawBody, signature } = provider.buildWebhook(init.reference);
    const bad = await handlePaymentWebhook(post("/api/payments/webhook", rawBody, { "x-paystack-signature": "ab".repeat(64) }), ctx);
    assert.equal(bad.status, 401);
    const good = await handlePaymentWebhook(post("/api/payments/webhook", rawBody, { "x-paystack-signature": signature }), ctx);
    assert.deepEqual([good.status, ((await good.json()) as any).status], [200, "credited"]);
    const dup = await handlePaymentWebhook(post("/api/payments/webhook", rawBody, { "x-paystack-signature": signature }), ctx);
    assert.deepEqual([dup.status, ((await dup.json()) as any).status], [200, "duplicate_already_settled"]);
    assert.equal(await paidEntitlements(db, customer.id), 1);
  });

  it("POST /api/packages/checkout still answers 403 live_payments_closed", async () => {
    const res = handleCheckout();
    assert.equal(res.status, 403);
    assert.equal(((await res.json()) as any).error, "live_payments_closed");
  });
});

// ---- Paystack test-mode adapter (mock fetch, zero network) ------------------------------

interface Captured { url: string; method: string; headers: Record<string, string>; body?: string }
function mockPaystack(verifyData: (ref: string) => Record<string, unknown>) {
  const calls: Captured[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    if (url.endsWith("/transaction/initialize")) {
      const b = JSON.parse(init.body ?? "{}");
      return { ok: true, status: 200, json: async () => ({ status: true, message: "Authorization URL created",
        data: { authorization_url: `https://checkout.paystack.com/TESTACCESS${b.reference.slice(-6)}`, access_code: "TESTACCESS", reference: b.reference } }) };
    }
    const m = url.match(/\/transaction\/verify\/(.+)$/);
    if (m) return { ok: true, status: 200, json: async () => ({ status: true, message: "Verification successful", data: verifyData(decodeURIComponent(m[1])) }) };
    return { ok: false, status: 404, json: async () => ({ status: false, message: "not found" }) };
  };
  return { calls, fetchImpl };
}

describe("P2-DEV-06 Paystack test-mode HTTP adapter (mocked fetch)", () => {
  let db: Db;
  before(async () => { db = await freshDb(); });
  after(() => db.close());

  it("initialize + webhook + verify through PaystackTestModeProvider credits once with Bearer sk_test_ and HMAC-SHA512", async () => {
    let verifyAmount = PRICE;
    let verifyCurrency = "NGN";
    const { calls, fetchImpl } = mockPaystack((reference) => ({
      id: 4242, domain: "test", status: "success", reference, amount: verifyAmount, currency: verifyCurrency,
    }));
    const provider = new PaystackTestModeProvider({ secretKey: FAKE_TEST_KEY, fetch: fetchImpl });
    const hook = new RecordingHook(db);
    const service = new PaymentService({ db, provider, accessHook: hook, callbackBaseUrl: "http://localhost:3000" });
    const { customer } = await customerAfterTrial(db);
    const pkg = await testOnlySellablePackage(db);

    const init = await service.initializePayment({ customerId: customer.id, packageId: pkg.id });
    assert.equal(init.provider, "paystack_test");
    assert.match(init.checkoutUrl, /^https:\/\/checkout\.paystack\.com\//);
    assert.equal(calls[0].url, "https://api.paystack.co/transaction/initialize");
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].headers.authorization, `Bearer ${FAKE_TEST_KEY}`);
    const sent = JSON.parse(calls[0].body!);
    assert.deepEqual([sent.amount, sent.currency, sent.reference, sent.callback_url], [String(PRICE), "NGN", init.reference, "http://localhost:3000/api/payments/callback"]);
    assert.match(sent.email, /@example\.com$/);
    assert.equal(sent.metadata.xcel_mode, "test");
    assert.equal((await paymentRow(db, init.paymentId)).provider, "paystack");

    const rawBody = JSON.stringify({ event: "charge.success", data: { reference: init.reference, amount: PRICE, currency: "NGN", status: "success" } });
    const signature = computeWebhookSignature(FAKE_TEST_KEY, rawBody);
    assert.equal(provider.verifyWebhookSignature(rawBody, signature), true);
    assert.equal(provider.verifyWebhookSignature(rawBody, computeWebhookSignature("sk_test_OTHER", rawBody)), false);

    verifyAmount = PRICE - 1; // provider says a different amount: rejected
    const mismatch = await service.handleWebhook({ rawBody, signatureHeader: signature });
    assert.ok(mismatch.ok && mismatch.status === "rejected_verification" && mismatch.rejection === "amount_mismatch");
    verifyAmount = PRICE;
    verifyCurrency = "USD";
    const cur = await service.handleWebhook({ rawBody, signatureHeader: signature });
    assert.ok(cur.ok && cur.status === "rejected_verification" && cur.rejection === "currency_mismatch");
    verifyCurrency = "NGN";
    const res = await service.handleWebhook({ rawBody, signatureHeader: signature });
    assert.ok(res.ok && res.status === "credited");
    const verifyCalls = calls.filter((c) => c.url.includes("/transaction/verify/"));
    assert.equal(verifyCalls.length, 3);
    assert.equal(verifyCalls[0].url, `https://api.paystack.co/transaction/verify/${init.reference}`);
    assert.equal(verifyCalls[0].method, "GET");
    assert.ok(verifyCalls.every((c) => c.headers.authorization === `Bearer ${FAKE_TEST_KEY}`));
    assert.equal(await paidEntitlements(db, customer.id), 1);
    assert.equal(hook.calls.length, 1);
    assert.ok(calls.every((c) => c.url.startsWith("https://api.paystack.co/")));
  });

  it("maps Paystack statuses and refuses a verify response from the live domain", async () => {
    const statuses: Record<string, string> = { success: "success", failed: "failed", abandoned: "abandoned", ongoing: "pending", reversed: "pending", queued: "pending" };
    for (const [paystack, mapped] of Object.entries(statuses)) {
      const { fetchImpl } = mockPaystack((reference) => ({ id: 1, domain: "test", status: paystack, reference, amount: 1, currency: "NGN" }));
      const v = await new PaystackTestModeProvider({ secretKey: FAKE_TEST_KEY, fetch: fetchImpl }).verifyTransaction("R1");
      assert.equal(v.status, mapped, paystack);
    }
    const { fetchImpl } = mockPaystack((reference) => ({ id: 1, domain: "live", status: "success", reference, amount: PRICE, currency: "NGN" }));
    const provider = new PaystackTestModeProvider({ secretKey: FAKE_TEST_KEY, fetch: fetchImpl });
    await assert.rejects(provider.verifyTransaction("R1"), (e) => isPaymentError(e, "live_payments_closed"));

    const service = new PaymentService({ db, provider });
    const { customer } = await customerAfterTrial(db);
    const pkg = await testOnlySellablePackage(db);
    const init = await service.initializePayment({ customerId: customer.id, packageId: pkg.id });
    const rawBody = JSON.stringify({ event: "charge.success", data: { reference: init.reference } });
    const res = await service.handleWebhook({ rawBody, signatureHeader: computeWebhookSignature(FAKE_TEST_KEY, rawBody) });
    assert.deepEqual([res.ok, !res.ok && res.code], [false, "provider_verification_error"]);
    assert.equal(await paidEntitlements(db, customer.id), 0);
    assert.equal((await paymentRow(db, init.paymentId)).status, "pending");
  });
});

// ---- Secrets never reach the frontend ---------------------------------------------------

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

describe("P2-DEV-06 secrets stay on the server", () => {
  const SECRET_PATTERNS = [/sk_(test|live)_[A-Za-z0-9]{6,}/, /PAYSTACK_SECRET_KEY/, /PAYSTACK_WEBHOOK_SECRET/, /local_test_double_whsec_/];

  it("no client component imports the payment layer and no NEXT_PUBLIC_ payment variable exists", () => {
    for (const file of walk("src").filter((f) => /\.(ts|tsx)$/.test(f))) {
      const src = readFileSync(file, "utf8");
      if (/^\s*["']use client["']/m.test(src)) {
        assert.doesNotMatch(src, /(from|import)\s*\(?\s*["'][^"']*\/payments\//, `${file} is a client component importing src/payments`);
      }
      assert.doesNotMatch(src, /NEXT_PUBLIC_[A-Z_]*(PAYSTACK|PAYMENT|SECRET)/, file);
    }
    const tracked = readFileSync(".env.example", "utf8");
    for (const line of tracked.split("\n").filter((l) => /^[A-Z_]+=/.test(l))) {
      assert.match(line, /^[A-Z_]+=$/, `.env.example must stay blank: ${line}`);
    }
  });

  it("built .next/static bundles contain no secret key strings (skipped until `npm run build`)", (t) => {
    if (!existsSync(".next/static")) { t.skip("no build yet"); return; }
    const files = walk(".next/static").filter((f) => /\.(js|css|html|json|map)$/.test(f));
    assert.ok(files.length > 0);
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      for (const re of SECRET_PATTERNS) assert.doesNotMatch(text, re, `${f} matches ${re}`);
    }
  });
});
