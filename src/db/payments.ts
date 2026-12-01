// Payment contract: server-priced intents, idempotent webhook ingestion with independent
// server verification, transactional crediting, and append-only reversals.
// Provider integration (Paystack test mode, signature checking) lives in src/payments/
// (P2-DEV-06): PaymentService checks the HMAC signature, then calls ingestPaymentWebhook with
// `signatureValid` and a PaymentVerifier backed by the provider's server-side verify call.
import { createHash } from "node:crypto";
import type { Db, Queryable } from "./client.ts";
import { pgError } from "./client.ts";
import { ContractError, lockCustomer, writeAudit } from "./common.ts";
import { syncTrialStatus } from "./entitlements.ts";
import type {
  Entitlement, Json, LedgerEntry, Package, PaymentMode, PaymentProvider, PaymentTransaction, TrialStatus,
  WebhookResult,
} from "./types.ts";

/** What the server independently confirmed with the provider (never the browser redirect). */
export interface VerifiedPayment {
  status: "success" | "failed" | "abandoned" | "pending";
  reference: string;
  amountMinor: number;
  currency: string;
}
export type PaymentVerifier = (provider: PaymentProvider, reference: string) => Promise<VerifiedPayment>;

const REFERENCE_CONSTRAINTS = new Set(["payment_transactions_reference_unique", "payment_transactions_reference_global"]);

function rethrowDuplicateReference(err: unknown, reference: string): never {
  const e = pgError(err);
  if (e.code === "23505" && e.constraint && REFERENCE_CONSTRAINTS.has(e.constraint)) {
    throw new ContractError("duplicate_payment_reference", `payment reference ${reference} already exists`);
  }
  throw err;
}

// ---- intent ----------------------------------------------------------------------------

/**
 * Records a pending charge. The amount and currency come ONLY from the packages row; the
 * caller never supplies an amount. Live mode needs an approved, sellable package. Test mode
 * also accepts fixture packages, which never collect real money.
 */
export async function createPayment(
  db: Db,
  input: { customerId: string; packageId: string; provider: PaymentProvider; mode: PaymentMode; reference: string },
): Promise<PaymentTransaction> {
  const [pkg] = await db.query<Package>("SELECT * FROM packages WHERE id = $1", [input.packageId]);
  if (!pkg || pkg.price_minor === null) {
    throw new ContractError("package_not_payable", "package has no price in data (prices are set by Quadri, D9)");
  }
  const payable = pkg.is_sellable || (input.mode === "test" && pkg.approval_status === "fixture");
  if (!payable) throw new ContractError("package_not_payable", `package ${pkg.code} is not payable in ${input.mode} mode`);
  try {
    const [payment] = await db.query<PaymentTransaction>(
      `INSERT INTO payment_transactions
         (customer_id, package_id, provider, provider_mode, provider_reference, amount_minor, currency, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending') RETURNING *`,
      [input.customerId, pkg.id, input.provider, input.mode, input.reference, pkg.price_minor, pkg.currency]);
    return payment;
  } catch (err) {
    rethrowDuplicateReference(err, input.reference);
  }
}

// ---- webhook ---------------------------------------------------------------------------

export interface WebhookInput {
  provider: PaymentProvider;
  eventType: string;
  reference: string;
  /** Server-computed, e.g. `${provider}:${event}:${reference}`. */
  idempotencyKey: string;
  /** Result of the provider signature check (implemented in P2-DEV-06). */
  signatureValid: boolean;
  payload: Json;
}

/** Why a verified (signed) webhook did not credit. Checked in this order. */
export type VerificationRejection =
  | "reference_mismatch" | "provider_failed" | "provider_abandoned" | "provider_pending"
  | "currency_mismatch" | "amount_mismatch";

export interface WebhookOutcome {
  webhookId: number;
  result: WebhookResult;
  paymentId: string | null;
  entitlementId: string | null;
  trialStatus: TrialStatus | null;
  /** Set only when result = 'rejected_verification'. */
  rejection?: VerificationRejection;
}

/** Specific audit action written (next to payment.verification_rejected) for each rejection. */
export const REJECTION_AUDIT_ACTIONS: Record<VerificationRejection, string> = {
  reference_mismatch: "payment.reference_mismatch",
  provider_failed: "payment.failed",
  provider_abandoned: "payment.abandoned",
  provider_pending: "payment.verification_pending",
  currency_mismatch: "payment.currency_mismatch",
  amount_mismatch: "payment.amount_mismatch",
};

/** null = every check matched exactly (status success, reference, currency, amount). */
export function verificationRejection(p: PaymentTransaction, v: VerifiedPayment): VerificationRejection | null {
  if (v.reference !== p.provider_reference) return "reference_mismatch";
  if (v.status === "failed") return "provider_failed";
  if (v.status === "abandoned") return "provider_abandoned";
  if (v.status !== "success") return "provider_pending";
  if (v.currency !== p.currency) return "currency_mismatch";
  if (v.amountMinor !== p.amount_minor) return "amount_mismatch";
  return null;
}

/**
 * Stores a delivery whose signature did NOT verify, without parsing it: only the SHA-256 and
 * length of the raw body are kept (never the unauthenticated content), and nothing else runs.
 */
export async function recordUnverifiedWebhook(
  db: Queryable,
  input: { provider: PaymentProvider; rawBodySha256: string; rawBodyLength: number; reason: string },
): Promise<number> {
  const [hook] = await db.query<{ id: number }>(
    `INSERT INTO payment_webhooks
       (provider, event_type, provider_reference, idempotency_key, signature_valid, payload, payload_sha256,
        processing_result, processed_at)
     VALUES ($1, 'unverified', NULL, $2, false, $3, $4, 'rejected_signature', now()) RETURNING id`,
    [input.provider, `${input.provider}:unverified:${input.rawBodySha256}`,
      { unparsed: true, reason: input.reason, raw_body_sha256: input.rawBodySha256, raw_body_length: input.rawBodyLength },
      input.rawBodySha256]);
  return hook.id;
}

async function finishWebhook(tx: Queryable, id: number, result: WebhookResult, paymentId: string | null) {
  await tx.query(
    `UPDATE payment_webhooks SET processing_result = $2, payment_transaction_id = $3, processed_at = now()
      WHERE id = $1`, [id, result, paymentId]);
}

/**
 * Stores every delivery (duplicates included), then credits at most once:
 *   bad signature -> rejected_signature; unknown reference -> no_matching_transaction;
 *   already settled -> duplicate_ignored; verification mismatch -> rejected_verification;
 *   verified success -> ONE transaction: payment success + paid entitlement + ledger credit
 *   + webhook credited + trial status. A payment never issues a trial.
 */
export async function ingestPaymentWebhook(db: Db, input: WebhookInput, verify: PaymentVerifier): Promise<WebhookOutcome> {
  const [hook] = await db.query<{ id: number }>(
    `INSERT INTO payment_webhooks
       (provider, event_type, provider_reference, idempotency_key, signature_valid, payload, payload_sha256)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [input.provider, input.eventType, input.reference, input.idempotencyKey, input.signatureValid, input.payload,
      createHash("sha256").update(JSON.stringify(input.payload)).digest("hex")]);
  const outcome = (result: WebhookResult, paymentId: string | null = null, entitlementId: string | null = null,
    trialStatus: TrialStatus | null = null): WebhookOutcome => ({ webhookId: hook.id, result, paymentId, entitlementId, trialStatus });

  try {
    if (!input.signatureValid) {
      await finishWebhook(db, hook.id, "rejected_signature", null);
      return outcome("rejected_signature");
    }
    const [known] = await db.query<PaymentTransaction>(
      "SELECT * FROM payment_transactions WHERE provider = $1 AND provider_reference = $2 AND kind = 'charge'",
      [input.provider, input.reference]);
    if (!known) {
      await finishWebhook(db, hook.id, "no_matching_transaction", null);
      return outcome("no_matching_transaction");
    }
    if (known.settled_at) {
      await finishWebhook(db, hook.id, "duplicate_ignored", known.id);
      return outcome("duplicate_ignored", known.id);
    }

    const verified = await verify(input.provider, input.reference);

    return await db.transaction(async (tx) => {
      const [payment] = await tx.query<PaymentTransaction>(
        "SELECT * FROM payment_transactions WHERE id = $1 FOR UPDATE", [known.id]);
      if (payment.settled_at) {
        await finishWebhook(tx, hook.id, "duplicate_ignored", payment.id);
        return outcome("duplicate_ignored", payment.id);
      }

      const rejection = verificationRejection(payment, verified);
      if (rejection) {
        // A confirmed failure/abandonment settles the charge (no access). Any other mismatch
        // (amount, currency, reference, still pending) leaves it pending and FLAGGED in
        // audit_logs for reconciliation: it can never be credited, because every later
        // delivery is re-verified with the provider and must match exactly.
        if (rejection === "provider_failed" || rejection === "provider_abandoned") {
          await tx.query(
            `UPDATE payment_transactions
                SET status = $2, verified_status = $2, verified_amount_minor = $3, verified_currency = $4,
                    verified_at = now(), settled_at = now()
              WHERE id = $1`, [payment.id, verified.status, verified.amountMinor, verified.currency]);
        }
        await writeAudit(tx, {
          actor_type: "payment_webhook", action: "payment.verification_rejected", entity_type: "payment_transactions",
          entity_id: payment.id, after_state: { verified: { ...verified }, rejection },
        });
        await writeAudit(tx, {
          actor_type: "payment_webhook", action: REJECTION_AUDIT_ACTIONS[rejection], entity_type: "payment_transactions",
          entity_id: payment.id,
          before_state: { reference: payment.provider_reference, amount_minor: payment.amount_minor, currency: payment.currency },
          after_state: { verified: { ...verified }, rejection, credited: false },
        });
        await finishWebhook(tx, hook.id, "rejected_verification", payment.id);
        return { ...outcome("rejected_verification", payment.id), rejection };
      }

      const { entitlement: ent, pkg } = await creditVerifiedPaymentTx(tx, payment, verified);
      await finishWebhook(tx, hook.id, "credited", payment.id);
      await writeAudit(tx, {
        actor_type: "payment_webhook", action: "payment.credited", entity_type: "payment_transactions",
        entity_id: payment.id, after_state: { entitlement_id: ent.id, package_code: pkg.code },
      });
      const trialStatus = await syncTrialStatus(tx, payment.customer_id);
      return outcome("credited", payment.id, ent.id, trialStatus);
    });
  } catch (err) {
    await finishWebhook(db, hook.id, "error", null);
    throw err;
  }
}

// ---- crediting (shared by the Paystack webhook and admin-confirmed bank transfers) --------

/**
 * Inside the caller's transaction: marks a pending charge 'success' with what was verified,
 * creates its paid entitlement (validity starts now) and the ledger 'credit' row. The caller
 * has already checked that `verified` matches the charge exactly. Never issues a trial.
 */
export async function creditVerifiedPaymentTx(
  tx: Queryable, payment: PaymentTransaction, verified: { amountMinor: number; currency: string },
): Promise<{ entitlement: Entitlement; pkg: Package }> {
  await lockCustomer(tx, payment.customer_id);
  await tx.query(
    `UPDATE payment_transactions
        SET status = 'success', verified_status = 'success', verified_amount_minor = $2,
            verified_currency = $3, verified_at = now(), settled_at = now()
      WHERE id = $1`, [payment.id, verified.amountMinor, verified.currency]);
  const [pkg] = await tx.query<Package>("SELECT * FROM packages WHERE id = $1", [payment.package_id]);
  const [entitlement] = await tx.query<Entitlement>(
    `INSERT INTO entitlements
       (customer_id, source_type, payment_transaction_id, package_id, time_allowance_seconds,
        data_allowance_bytes, valid_until)
     VALUES ($1, 'paid', $2, $3, $4, $5, now() + make_interval(secs => $6)) RETURNING *`,
    [payment.customer_id, payment.id, pkg.id, pkg.time_allowance_seconds, pkg.data_allowance_bytes,
      pkg.validity_seconds]);
  await tx.query(
    `INSERT INTO entitlement_ledger
       (entitlement_id, customer_id, entry_type, time_seconds_delta, data_bytes_delta, payment_transaction_id, idempotency_key)
     VALUES ($1, $2, 'credit', $3, $4, $5, $6)`,
    [entitlement.id, payment.customer_id, pkg.time_allowance_seconds ?? 0, pkg.data_allowance_bytes ?? 0, payment.id,
      `credit:payment:${payment.id}`]);
  return { entitlement, pkg };
}

// ---- reversal --------------------------------------------------------------------------

export interface ReversalOutcome {
  reversal: PaymentTransaction;
  revokedEntitlementId: string | null;
  trialStatus: TrialStatus;
}

/**
 * Records a refund/correction as a NEW settled 'reversal' row; the original charge is never
 * edited. Any remaining allowance on the charge's entitlement is revoked with a ledger
 * 'reversal' entry pointing at the original credit. D7: a reversal never creates a trial.
 */
export function recordPaymentReversal(
  db: Db,
  input: { chargeId: string; reference: string; reason: string; amountMinor?: number; adminUserId?: string },
): Promise<ReversalOutcome> {
  return db.transaction(async (tx) => {
    const [charge] = await tx.query<PaymentTransaction>(
      "SELECT * FROM payment_transactions WHERE id = $1 FOR UPDATE", [input.chargeId]);
    if (!charge) throw new ContractError("payment_not_found", `payment ${input.chargeId} not found`);
    if (charge.kind !== "charge" || charge.status !== "success") {
      throw new ContractError("payment_not_reversible", "only a settled successful charge can be reversed");
    }
    await lockCustomer(tx, charge.customer_id);
    const amount = input.amountMinor ?? charge.amount_minor;

    let reversal: PaymentTransaction;
    try {
      [reversal] = await tx.query<PaymentTransaction>(
        `INSERT INTO payment_transactions
           (customer_id, kind, reverses_transaction_id, provider, provider_mode, provider_reference,
            amount_minor, currency, status, verified_status, verified_amount_minor, verified_currency,
            verified_at, settled_at)
         VALUES ($1, 'reversal', $2, $3, $4, $5, $6, $7, 'success', 'success', $6, $7, now(), now())
         RETURNING *`,
        [charge.customer_id, charge.id, charge.provider, charge.provider_mode, input.reference, amount, charge.currency]);
    } catch (err) {
      rethrowDuplicateReference(err, input.reference);
    }

    let revokedEntitlementId: string | null = null;
    const [ent] = await tx.query<Entitlement>(
      "SELECT * FROM entitlements WHERE payment_transaction_id = $1 FOR UPDATE", [charge.id]);
    if (ent?.status === "active") {
      const [credit] = await tx.query<LedgerEntry>(
        "SELECT * FROM entitlement_ledger WHERE payment_transaction_id = $1 AND entry_type = 'credit'", [charge.id]);
      await tx.query(
        `UPDATE entitlements SET status = 'revoked', ended_at = now(), ended_reason = 'reversed' WHERE id = $1`, [ent.id]);
      await tx.query(
        `INSERT INTO entitlement_ledger
           (entitlement_id, customer_id, entry_type, time_seconds_delta, data_bytes_delta, payment_transaction_id,
            reverses_entry_id, idempotency_key, note)
         VALUES ($1, $2, 'reversal', $3, $4, $5, $6, $7, $8)`,
        [ent.id, ent.customer_id,
          ent.time_allowance_seconds === null ? 0 : -(ent.time_allowance_seconds - ent.time_used_seconds),
          ent.data_allowance_bytes === null ? 0 : -(ent.data_allowance_bytes - ent.data_used_bytes),
          reversal.id, credit.id, `reversal:${reversal.id}`, input.reason]);
      revokedEntitlementId = ent.id;
    }

    await writeAudit(tx, {
      actor_type: input.adminUserId ? "admin" : "system", admin_user_id: input.adminUserId ?? null,
      action: "payment.reversed", entity_type: "payment_transactions", entity_id: charge.id,
      after_state: { reversal_id: reversal.id, amount_minor: amount, reason: input.reason, revoked_entitlement_id: revokedEntitlementId },
    });
    return { reversal, revokedEntitlementId, trialStatus: await syncTrialStatus(tx, charge.customer_id) };
  });
}
