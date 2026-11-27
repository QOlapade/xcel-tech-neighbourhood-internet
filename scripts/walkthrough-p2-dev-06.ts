// Recorded walkthrough for P2-DEV-06 (payment management service, Paystack TEST MODE seam).
//
//   npm run walkthrough:p2dev06
//
// Runs the full flow through the SAME HTTP handlers the Next.js routes use, on a FRESH
// in-memory PGlite database (all migrations + the illustrative seed), with the zero-network
// LOCAL TEST DOUBLE provider. The one payable package is a TEST-ONLY row (fictional amount)
// inserted only into this throwaway database. globalThis.fetch is trapped: any network call
// aborts the walkthrough. No keys, no Paystack account, no live charge, no RADIUS/Omada.
//
// Steps: initialize (DB price) -> redirect without verification stays pending -> invalid
// signature rejected -> amount mismatch rejected -> currency mismatch rejected -> failed
// payment rejected -> valid webhook verifies and credits once -> duplicate webhook idempotent
// -> no trial issued -> authoriseAccess stub logged -> sk_live_ refused. Exits 1 on failure.
import { createPgliteDb, type Db } from "../src/db/client.ts";
import { registerDevice } from "../src/db/devices.ts";
import { connectDevice, getAccountState, recordUsage } from "../src/db/entitlements.ts";
import { migrate, seed } from "../src/db/migrate.ts";
import type { Package } from "../src/db/types.ts";
import { handleCheckout } from "../src/customer/handlers.ts";
import { createSessionToken, SESSION_COOKIE } from "../src/portal/session.ts";
import {
  computeWebhookSignature, createPaymentProvider, isPaymentError, loadPaymentConfig, LocalTestDoublePaymentProvider,
  PaymentService, PaystackTestModeProvider,
} from "../src/payments/index.ts";
import {
  handleInitializePayment, handlePaymentCallback, handlePaymentStatus, handlePaymentWebhook, type PaymentContext,
} from "../src/payments/handlers.ts";

globalThis.fetch = (() => { throw new Error("NETWORK CALL attempted during the P2-DEV-06 walkthrough"); }) as typeof fetch;

const SESSION_SECRET = "walkthrough-only-session-secret";
const PRICE = 25000; // fictional kobo amount on a TEST-ONLY package (not a tariff)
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

let phone = 0;
async function customerAfterTrial(db: Db) {
  phone += 1;
  const [c] = await db.query<{ id: string }>(
    "INSERT INTO customers (phone_e164, phone_verified_at) VALUES ($1, now()) RETURNING id", [`+234000606${String(phone).padStart(4, "0")}`]);
  const reg = await registerDevice(db, { customerId: c.id, macAddress: `02:cc:06:00:00:${String(phone).padStart(2, "0")}` });
  if (!reg.ok) throw new Error(reg.reason);
  await connectDevice(db, { customerId: c.id, deviceId: reg.device.id });
  await recordUsage(db, { customerId: c.id, idempotencyKey: `walk06-trial-${c.id}`, connectedSeconds: 3600, dataBytes: 0 });
  return c.id;
}

async function main() {
  const db = await createPgliteDb("memory://");
  await migrate(db);
  await seed(db);

  const config = loadPaymentConfig({}); // blank env -> local test double
  const provider = createPaymentProvider(config) as LocalTestDoublePaymentProvider;
  const service = new PaymentService({ db, provider });
  const ctx: PaymentContext = { db, sessionSecret: () => SESSION_SECRET, paymentService: () => service };
  const cookie = (id: string) => ({ cookie: `${SESSION_COOKIE}=${encodeURIComponent(createSessionToken(id, SESSION_SECRET))}` });
  const post = (path: string, body: string, headers: Record<string, string>) =>
    new Request(`http://walkthrough.local${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
  const webhook = async (rawBody: string, signature: string | null) => {
    const res = await handlePaymentWebhook(post("/api/payments/webhook", rawBody, signature ? { "x-paystack-signature": signature } : {}), ctx);
    return { http: res.status, body: await res.json() as Record<string, unknown> };
  };
  const initialize = async (customerId: string, body: Record<string, unknown>) => {
    const res = await handleInitializePayment(post("/api/payments/initialize", JSON.stringify(body), cookie(customerId)), ctx);
    return { http: res.status, body: await res.json() as Record<string, any> };
  };

  section("0. Configuration: blank env -> zero-network local test double, test mode, live payments closed");
  check("provider / mode / livePaymentsEnabled", [config.provider, config.mode, config.livePaymentsEnabled], ["local_test_double", "test", false]);

  const [pkg] = await db.query<Package>(
    `INSERT INTO packages (code, name, package_type, time_allowance_seconds, validity_seconds, price_minor, currency,
                           approval_status, is_sellable, notes)
     VALUES ('TEST-ONLY-WALK06', 'Test-only walkthrough package', 'time', 7200, 86400, $1, 'NGN', 'approved', true,
             'TEST-ONLY FIXTURE (P2-DEV-06 walkthrough database only) - not a tariff') RETURNING *`, [PRICE]);
  const [fixture] = await db.query<Package>("SELECT * FROM packages WHERE code = 'FIXTURE-STARTER'");
  const customerId = await customerAfterTrial(db);
  check("customer starts at payment_required (first trial used)", (await getAccountState(db, customerId)).trial_status, "payment_required");

  section("1. Initialize: amount and currency come only from the DB package row");
  const refusedFixture = await initialize(customerId, { packageId: fixture.id });
  check("illustrative fixture package refused", [refusedFixture.http, refusedFixture.body.error], [403, "package_not_sellable"]);
  const refusedAmount = await initialize(customerId, { packageId: pkg.id, amount: 1, currency: "USD" });
  check("caller-supplied amount/currency refused", [refusedAmount.http, refusedAmount.body.error], [400, "caller_amount_rejected"]);
  const init = await initialize(customerId, { packageId: pkg.id });
  const ref = init.body.reference as string;
  check("initialize -> 201, DB amount, NGN, test mode, local double",
    [init.http, init.body.amountMinor, init.body.currency, init.body.mode, init.body.provider], [201, PRICE, "NGN", "test", "local_test_double"]);
  console.log(`        reference ${ref}\n        checkout  ${init.body.checkoutUrl}`);
  check("pending payment row", await db.query("SELECT status, amount_minor, provider_mode FROM payment_transactions WHERE provider_reference = $1", [ref]),
    [{ status: "pending", amount_minor: PRICE, provider_mode: "test" }]);

  section("2. Browser redirect without server verification: stays pending, nothing credited");
  provider.simulate(ref, "success"); // even though the provider would now say "success"
  const cb = await handlePaymentCallback(new Request(`http://walkthrough.local/api/payments/callback?trxref=${ref}&reference=${ref}`), ctx);
  const cbBody = await cb.json() as Record<string, unknown>;
  check("callback -> pending, verifiedByServer false, entitlementCredited false",
    [cb.status, cbBody.status, cbBody.verifiedByServer, cbBody.entitlementCredited], [200, "pending", false, false]);
  check("paid entitlements after redirect", await n(db, "SELECT count(*)::int AS n FROM entitlements WHERE customer_id = $1 AND source_type = 'paid'", [customerId]), 0);
  check("provider verify calls after redirect (redirect never verifies or credits)", provider.verifyCalls.length, 0);

  section("3. Invalid webhook signatures: rejected (401) and audited, never parsed");
  const good = provider.buildWebhook(ref);
  const tampered = good.rawBody.replace(`"amount":${PRICE}`, `"amount":${PRICE * 10}`);
  for (const [label, body, sig] of [
    ["missing header", good.rawBody, null], ["bad hex", good.rawBody, "not-a-signature"],
    ["wrong secret", good.rawBody, computeWebhookSignature("attacker-secret", good.rawBody)], ["tampered body", tampered, good.signature],
  ] as const) {
    const r = await webhook(body, sig);
    check(`invalid signature (${label}) -> 401 invalid_webhook_signature`, [r.http, r.body.error, r.body.credited], [401, "invalid_webhook_signature", false]);
  }
  check("payment.webhook_invalid_signature audit rows", await n(db, "SELECT count(*)::int AS n FROM audit_logs WHERE action = 'payment.webhook_invalid_signature'"), 4);

  section("4-6. Signed webhooks whose server-side verification does not match: never credit");
  for (const [outcome, rejection, action] of [
    ["amount_mismatch_low", "amount_mismatch", "payment.amount_mismatch"],
    ["currency_mismatch", "currency_mismatch", "payment.currency_mismatch"],
  ] as const) {
    provider.simulate(ref, outcome);
    const r = await webhook(good.rawBody, good.signature);
    check(`${outcome} -> 200 rejected_verification, credited false`, [r.http, r.body.status, r.body.credited], [200, "rejected_verification", false]);
    check(`${action} audit row (flagged; payment left pending for reconciliation)`,
      [await n(db, "SELECT count(*)::int AS n FROM audit_logs WHERE action = $1", [action]),
        (await db.query<{ status: string }>("SELECT status FROM payment_transactions WHERE provider_reference = $1", [ref]))[0].status], [1, "pending"]);
  }
  const failedCustomer = await customerAfterTrial(db);
  const failedInit = await initialize(failedCustomer, { packageId: pkg.id });
  provider.simulate(failedInit.body.reference, "failed");
  const failedHook = provider.buildWebhook(failedInit.body.reference);
  const failed = await webhook(failedHook.rawBody, failedHook.signature);
  check("failed payment -> rejected, payment settled as failed, no entitlement, still payment_required",
    [failed.body.status, (await db.query<{ status: string }>("SELECT status FROM payment_transactions WHERE provider_reference = $1", [failedInit.body.reference]))[0].status,
      await n(db, "SELECT count(*)::int AS n FROM entitlements WHERE customer_id = $1 AND source_type = 'paid'", [failedCustomer]),
      (await getAccountState(db, failedCustomer)).trial_status], ["rejected_verification", "failed", 0, "payment_required"]);
  check("access hook never called for rejected payments", await n(db, "SELECT count(*)::int AS n FROM audit_logs WHERE action = 'access.authorise_hook_noop'"), 0);

  section("7. Valid webhook: server verifies status/reference/currency/amount, credits exactly once");
  provider.simulate(ref, "success");
  const credited = await webhook(good.rawBody, good.signature);
  check("valid webhook -> 200 credited", [credited.http, credited.body.status, credited.body.credited], [200, "credited", true]);
  check("payment row verified + settled", await db.query(
    "SELECT status, verified_status, verified_amount_minor, verified_currency FROM payment_transactions WHERE provider_reference = $1", [ref]),
    [{ status: "success", verified_status: "success", verified_amount_minor: PRICE, verified_currency: "NGN" }]);

  section("8. Duplicate webhook: idempotent, never double-credits");
  const dup1 = await webhook(good.rawBody, good.signature);
  const dup2 = await webhook(good.rawBody, good.signature);
  check("replays -> duplicate_already_settled", [dup1.body.status, dup2.body.status], ["duplicate_already_settled", "duplicate_already_settled"]);
  check("paid entitlements / credit ledger entries for this payment",
    [await n(db, "SELECT count(*)::int AS n FROM entitlements e JOIN payment_transactions p ON p.id = e.payment_transaction_id WHERE p.provider_reference = $1", [ref]),
      await n(db, "SELECT count(*)::int AS n FROM entitlement_ledger l JOIN payment_transactions p ON p.id = l.payment_transaction_id WHERE p.provider_reference = $1 AND l.entry_type = 'credit'", [ref])], [1, 1]);

  section("9. No trial issued by the payment");
  const state = await getAccountState(db, customerId);
  check("trial_status / trials / trial_cycle_count", [state.trial_status, state.trials.length, state.trial_cycle_count], ["paid_access", 1, 1]);

  section("10. authoriseAccess hook: logged no-op stub (no internet switched on, RADIUS is P2-DEV-08)");
  const [noop] = await db.query<{ entity_id: string; after_state: Record<string, unknown> }>(
    "SELECT entity_id, after_state FROM audit_logs WHERE action = 'access.authorise_hook_noop'");
  check("one access.authorise_hook_noop row for this customer, authorised false, stub_noop",
    [noop.entity_id === customerId, noop.after_state.authorised, noop.after_state.mode, noop.after_state.reason],
    [true, false, "stub_noop", "radius_integration_not_built_p2_dev_08"]);
  const st = await handlePaymentStatus(new Request("http://walkthrough.local/x", { headers: cookie(customerId) }), ctx, ref);
  check("owner status lookup -> settled, verifiedByServer", await st.json().then((b: any) => [b.status, b.verifiedByServer]), ["settled", true]);

  section("11. Live keys refused (live-payments gate closed)");
  for (const env of [{ PAYSTACK_SECRET_KEY: "sk_live_FAKEWALKTHROUGH000" }, { PAYMENT_PROVIDER: "paystack_live" }, { PAYSTACK_PUBLIC_KEY: "pk_live_FAKE" }]) {
    let code = "accepted";
    try { loadPaymentConfig(env); } catch (e) { code = isPaymentError(e) ? e.code : String(e); }
    check(`config ${Object.keys(env)[0]}=${Object.values(env)[0]}`, code, "live_payments_closed");
  }
  let adapter = "accepted";
  try { new PaystackTestModeProvider({ secretKey: "sk_live_FAKEWALKTHROUGH000" }); } catch (e) { adapter = isPaymentError(e) ? e.code : String(e); }
  check("PaystackTestModeProvider(sk_live_...)", adapter, "live_payments_closed");
  const checkout = handleCheckout();
  check("POST /api/packages/checkout still refused", [checkout.status, (await checkout.json() as any).error], [403, "live_payments_closed"]);
  check("network calls made by the local test double", provider.networkCalls, 0);

  await db.close();
  console.log(`\nALL CHECKS PASSED (${checks} checks) — zero network calls, zero live charges`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
