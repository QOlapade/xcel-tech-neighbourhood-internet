import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Db } from "../src/db/client.ts";
import { ContractError } from "../src/db/common.ts";
import { getAccountState } from "../src/db/entitlements.ts";
import { createPayment, ingestPaymentWebhook, recordPaymentReversal } from "../src/db/payments.ts";
import type { Customer, LedgerEntry, Package, PaymentTransaction } from "../src/db/types.ts";
import { count, createCustomer, createTestPackage, customerAfterTrial, freshDb, stubVerifier, success, webhook } from "./helpers.ts";

const isCode = (code: string) => (err: unknown) => err instanceof ContractError && err.code === code;

describe("payments, webhooks and reversals", () => {
  let db: Db;
  let pkg: Package;
  before(async () => {
    db = await freshDb();
    pkg = await createTestPackage(db, { timeSeconds: 3600, priceMinor: 12345 });
  });
  after(() => db.close());

  async function paymentRequiredCustomer(): Promise<Customer> {
    const { customer } = await customerAfterTrial(db);
    assert.equal((await getAccountState(db, customer.id)).trial_status, "payment_required");
    return customer;
  }
  const pay = (customerId: string, reference: string, packageId = pkg.id) =>
    createPayment(db, { customerId, packageId, provider: "test_stub", mode: "test", reference });

  it("takes the amount from the package row, never from the caller", async () => {
    const c = await paymentRequiredCustomer();
    const p = await pay(c.id, "REF-PRICE-1");
    assert.equal(p.amount_minor, 12345);
    assert.equal(p.currency, "NGN");
    assert.equal(p.status, "pending");
  });

  it("refuses to take payment for an unpriced (seeded illustrative) package", async () => {
    const c = await paymentRequiredCustomer();
    const [starter] = await db.query<Package>("SELECT * FROM packages WHERE code = 'FIXTURE-STARTER'");
    await assert.rejects(pay(c.id, "REF-UNPRICED", starter.id), isCode("package_not_payable"));
    await assert.rejects(
      createPayment(db, { customerId: c.id, packageId: pkg.id, provider: "test_stub", mode: "live", reference: "REF-LIVE" }),
      isCode("package_not_payable"));
  });

  it("rejects a duplicate payment reference (same and different provider)", async () => {
    const c = await paymentRequiredCustomer();
    await pay(c.id, "REF-DUP-1");
    await assert.rejects(pay(c.id, "REF-DUP-1"), isCode("duplicate_payment_reference"));
    await assert.rejects(
      createPayment(db, { customerId: c.id, packageId: pkg.id, provider: "paystack", mode: "test", reference: "REF-DUP-1" }),
      isCode("duplicate_payment_reference"));
    assert.equal(await count(db, "SELECT count(*) AS n FROM payment_transactions WHERE provider_reference = 'REF-DUP-1'"), 1);
  });

  it("an unverified payment cannot credit an entitlement", async () => {
    const c = await paymentRequiredCustomer();
    const refs = ["REF-BADSIG", "REF-FAILED", "REF-AMOUNT", "REF-CURRENCY", "REF-PENDING"];
    for (const r of refs) await pay(c.id, r);
    const verify = stubVerifier({
      "REF-FAILED": { status: "failed", reference: "REF-FAILED", amountMinor: 12345, currency: "NGN" },
      "REF-AMOUNT": success("REF-AMOUNT", 100),
      "REF-CURRENCY": success("REF-CURRENCY", 12345, "USD"),
      "REF-PENDING": { status: "pending", reference: "REF-PENDING", amountMinor: 12345, currency: "NGN" },
    });

    const badSig = await ingestPaymentWebhook(db, { ...webhook("REF-BADSIG"), signatureValid: false }, verify);
    assert.equal(badSig.result, "rejected_signature");
    for (const r of refs.slice(1)) {
      assert.equal((await ingestPaymentWebhook(db, webhook(r), verify)).result, "rejected_verification", r);
    }
    const unknown = await ingestPaymentWebhook(db, webhook("REF-NOT-INITIALISED"), verify);
    assert.equal(unknown.result, "no_matching_transaction");

    assert.equal(await count(db, "SELECT count(*) AS n FROM entitlements WHERE customer_id = $1 AND source_type = 'paid'", [c.id]), 0);
    assert.equal(await count(db, "SELECT count(*) AS n FROM entitlement_ledger WHERE customer_id = $1 AND payment_transaction_id IS NOT NULL", [c.id]), 0);
    const statuses = await db.query<{ provider_reference: string; status: string }>(
      "SELECT provider_reference, status FROM payment_transactions WHERE customer_id = $1 ORDER BY provider_reference", [c.id]);
    assert.deepEqual(Object.fromEntries(statuses.map((s) => [s.provider_reference, s.status])), {
      "REF-AMOUNT": "pending", "REF-BADSIG": "pending", "REF-CURRENCY": "pending", "REF-FAILED": "failed", "REF-PENDING": "pending",
    });
    assert.equal((await getAccountState(db, c.id)).trial_status, "payment_required");
  });

  it("a verified payment credits exactly once; duplicate webhooks never double-credit", async () => {
    const c = await paymentRequiredCustomer();
    const p = await pay(c.id, "REF-OK-1");
    const verify = stubVerifier({ "REF-OK-1": success("REF-OK-1") });

    const first = await ingestPaymentWebhook(db, webhook("REF-OK-1"), verify);
    assert.equal(first.result, "credited");
    assert.equal(first.trialStatus, "paid_access");
    const again = await ingestPaymentWebhook(db, webhook("REF-OK-1"), verify);
    const otherKey = await ingestPaymentWebhook(db, webhook("REF-OK-1", "test_stub:retry:REF-OK-1"), verify);
    assert.equal(again.result, "duplicate_ignored");
    assert.equal(otherKey.result, "duplicate_ignored");

    assert.equal(await count(db, "SELECT count(*) AS n FROM entitlements WHERE payment_transaction_id = $1", [p.id]), 1);
    assert.equal(await count(db, "SELECT count(*) AS n FROM entitlement_ledger WHERE payment_transaction_id = $1 AND entry_type = 'credit'", [p.id]), 1);
    assert.equal(await count(db, "SELECT count(*) AS n FROM payment_webhooks WHERE provider_reference = 'REF-OK-1'"), 3);
    assert.equal(verify.calls.length, 1, "already-settled payments are not re-verified");
    // The schema backstop: a second 'credited' row for the same key is impossible.
    await assert.rejects(db.query(
      "UPDATE payment_webhooks SET processing_result = 'credited' WHERE id = $1", [again.webhookId]),
      /payment_webhooks_single_credit/);
  });

  it("a payment never issues a trial", async () => {
    const c = await paymentRequiredCustomer();
    await pay(c.id, "REF-NOTRIAL");
    await ingestPaymentWebhook(db, webhook("REF-NOTRIAL"), stubVerifier({ "REF-NOTRIAL": success("REF-NOTRIAL") }));
    const state = await getAccountState(db, c.id);
    assert.equal(state.trial_status, "paid_access");
    assert.equal(state.trials.length, 1, "only the original first trial exists");
    assert.equal(state.trial_cycle_count, 1);
    assert.deepEqual(state.trials.map((t) => [t.issued_reason, t.status]), [["first_registration", "exhausted"]]);
    assert.deepEqual(state.entitlements.map((e) => [e.source_type, e.status]), [["trial", "exhausted"], ["paid", "active"]]);
  });

  it("settled payments are append-only; a reversal is a new row and revokes the remaining allowance", async () => {
    const c = await paymentRequiredCustomer();
    const p = await pay(c.id, "REF-REV-1");
    const credited = await ingestPaymentWebhook(db, webhook("REF-REV-1"), stubVerifier({ "REF-REV-1": success("REF-REV-1") }));

    await assert.rejects(db.query("UPDATE payment_transactions SET status = 'failed' WHERE id = $1", [p.id]), /append-only/);
    await assert.rejects(db.query("UPDATE payment_transactions SET amount_minor = 1 WHERE id = $1", [p.id]), /append-only/);
    await assert.rejects(db.query("DELETE FROM payment_transactions WHERE id = $1", [p.id]), /never deleted/);
    const [before] = await db.query<PaymentTransaction>("SELECT * FROM payment_transactions WHERE id = $1", [p.id]);

    const rev = await recordPaymentReversal(db, { chargeId: p.id, reference: "REV-REF-REV-1", reason: "test refund" });
    assert.equal(rev.reversal.kind, "reversal");
    assert.equal(rev.reversal.reverses_transaction_id, p.id);
    assert.equal(rev.reversal.amount_minor, 12345);
    assert.equal(rev.revokedEntitlementId, credited.entitlementId);
    assert.equal(rev.trialStatus, "payment_required", "D7: a reversal never creates trial eligibility");

    const [afterRow] = await db.query<PaymentTransaction>("SELECT * FROM payment_transactions WHERE id = $1", [p.id]);
    assert.deepEqual(afterRow, before, "the original settled charge is untouched");
    const ledger = await db.query<LedgerEntry>(
      "SELECT * FROM entitlement_ledger WHERE entitlement_id = $1 ORDER BY id", [credited.entitlementId]);
    assert.deepEqual(ledger.map((l) => [l.entry_type, l.time_seconds_delta]), [["credit", 3600], ["reversal", -3600]]);
    assert.equal(ledger[1].reverses_entry_id, ledger[0].id);
    await assert.rejects(db.query("UPDATE payment_transactions SET status = 'failed' WHERE id = $1", [rev.reversal.id]), /append-only/);
    await assert.rejects(recordPaymentReversal(db, { chargeId: p.id, reference: "REV-REF-REV-1b", reason: "again" }),
      /payment_transactions_one_reversal_per_charge/);
    await assert.rejects(recordPaymentReversal(db, { chargeId: rev.reversal.id, reference: "REV-OF-REV", reason: "x" }),
      isCode("payment_not_reversible"));
  });

  it("entitlement crediting is transactional: a failure part-way rolls everything back", async () => {
    // An unverified-phone account cannot hold paid_access (customers CHECK), so the final
    // step of crediting fails after the payment, entitlement and ledger rows were written.
    const c = await createCustomer(db, { verified: false });
    const p = await pay(c.id, "REF-ROLLBACK");
    await assert.rejects(
      ingestPaymentWebhook(db, webhook("REF-ROLLBACK"), stubVerifier({ "REF-ROLLBACK": success("REF-ROLLBACK") })),
      /customers_verified_before_access/);

    const [row] = await db.query<PaymentTransaction>("SELECT * FROM payment_transactions WHERE id = $1", [p.id]);
    assert.equal(row.status, "pending");
    assert.equal(row.settled_at, null);
    assert.equal(await count(db, "SELECT count(*) AS n FROM entitlements WHERE customer_id = $1", [c.id]), 0);
    assert.equal(await count(db, "SELECT count(*) AS n FROM entitlement_ledger WHERE customer_id = $1", [c.id]), 0);
    assert.equal(await count(db, "SELECT count(*) AS n FROM audit_logs WHERE entity_id = $1", [p.id]), 0);
    const [hook] = await db.query<{ processing_result: string }>(
      "SELECT processing_result FROM payment_webhooks WHERE provider_reference = 'REF-ROLLBACK'");
    assert.equal(hook.processing_result, "error", "the delivery itself is kept for audit");
  });
});
