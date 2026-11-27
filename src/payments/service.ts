// PaymentService — orchestrates the provider-independent payment flow (P2-DEV-06).
//
//   initializePayment     package row -> pending payment_transactions row -> provider checkout URL.
//                         Amount and currency come ONLY from the packages row (NGN, price_minor > 0,
//                         approved + sellable). Caller-supplied amounts/currencies are refused.
//   handleWebhook         HMAC-SHA512 signature on the exact raw body FIRST (nothing is parsed or
//                         acted on before that), then ingestPaymentWebhook (src/db/payments.ts):
//                         independent server-side verifyTransaction, exact status/reference/
//                         currency/amount match, ONE transaction that settles the payment and
//                         credits the paid entitlement exactly once. Never issues a trial. Only
//                         after the credit is committed is the access hook called (no-op stub).
//   handleCallbackRedirect  READ-ONLY status lookup for the browser return. Never settles, never
//                         credits, never calls the access hook.
import { createHash, randomBytes } from "node:crypto";
import type { Db } from "../db/client.ts";
import { writeAudit } from "../db/common.ts";
import { createPayment, ingestPaymentWebhook, recordUnverifiedWebhook, type VerificationRejection, type VerifiedPayment } from "../db/payments.ts";
import type { Customer, Package, PaymentStatus, PaymentTransaction } from "../db/types.ts";
import { NOOP_ACCESS_RESULT, NoopLoggedAccessHook, type AccessAuthorisationHook, type AccessAuthorisationResult } from "./access-hook.ts";
import { PaymentError } from "./errors.ts";
import type { PaymentProvider, VerifiedProviderTransaction } from "./provider.ts";

/** Body keys a caller may never use to influence the price. */
export const FORBIDDEN_CALLER_PRICE_KEYS = [
  "amount", "amountMinor", "amount_minor", "amountKobo", "price", "priceMinor", "price_minor", "currency",
] as const;

export const SELLABLE_CURRENCY = "NGN";

export interface InitializePaymentInput {
  customerId: string;
  packageId: string;
  /** Optional; must be same-origin with PAYMENT_CALLBACK_BASE_URL (no open redirects). */
  callbackUrl?: string | null;
}

export interface InitializePaymentResult {
  paymentId: string;
  reference: string;
  checkoutUrl: string;
  accessCode: string | null;
  amountMinor: number;
  currency: string;
  provider: PaymentProvider["providerName"];
  mode: "test";
}

export type WebhookResponse =
  | { ok: false; code: "invalid_webhook_signature"; credited: false; webhookId: number }
  | { ok: false; code: "malformed_payload"; credited: false }
  | { ok: false; code: "provider_verification_error"; credited: false; reference: string; message: string }
  | { ok: true; status: "no_matching_transaction"; credited: false; reference: string | null }
  | { ok: true; status: "duplicate_already_settled"; credited: false; reference: string; paymentId: string }
  | { ok: true; status: "rejected_verification"; credited: false; reference: string; paymentId: string; rejection: VerificationRejection }
  | {
      ok: true; status: "credited"; credited: true; reference: string; paymentId: string; entitlementId: string;
      /** Trials issued by this payment. Always 0: a payment never issues a trial. */
      trialsIssuedByPayment: number; access: AccessAuthorisationResult;
    };

export type DisplayStatus = "pending" | "settled" | "failed" | "abandoned";

export interface PaymentStatusView {
  ok: true;
  reference: string;
  status: DisplayStatus;
  dbStatus: PaymentStatus;
  /** True only when the server verified the payment with the provider and credited it. */
  verifiedByServer: boolean;
  entitlementCredited: boolean;
  amountMinor: number;
  currency: string;
  mode: "test" | "live";
  message: string;
}

export interface PaymentServiceOptions {
  db: Db;
  provider: PaymentProvider;
  accessHook?: AccessAuthorisationHook;
  callbackBaseUrl?: string | null;
  /** Override for deterministic tests only; default is cryptographically random. */
  referenceFactory?: () => string;
}

export function generateReference(now = new Date()): string {
  const day = now.toISOString().slice(0, 10).replaceAll("-", "");
  return `XCEL-TEST-${day}-${randomBytes(12).toString("hex").toUpperCase()}`;
}

/**
 * Paystack requires an email but customers register with a phone only. Placeholder address on
 * the IANA-reserved example.com domain until Quadri decides (see VERIFICATION-P2-DEV-06.md).
 */
export const checkoutEmailFor = (customerId: string) => `xcel-customer-${customerId}@example.com`;

const toDisplay = (s: PaymentStatus): DisplayStatus =>
  s === "success" ? "settled" : s === "failed" ? "failed" : s === "abandoned" ? "abandoned" : "pending";

export function isSellable(p: Package): boolean {
  return p.is_sellable && p.approval_status === "approved" && p.price_minor !== null && p.price_minor > 0
    && p.currency === SELLABLE_CURRENCY;
}

export class PaymentService {
  readonly db: Db;
  readonly provider: PaymentProvider;
  readonly accessHook: AccessAuthorisationHook;
  private readonly callbackBaseUrl: string | null;
  private readonly referenceFactory: () => string;

  constructor(opts: PaymentServiceOptions) {
    if ((opts.provider.mode as string) !== "test") throw new PaymentError("live_payments_closed", "only test-mode providers are allowed");
    this.db = opts.db;
    this.provider = opts.provider;
    this.accessHook = opts.accessHook ?? new NoopLoggedAccessHook(opts.db);
    this.callbackBaseUrl = opts.callbackBaseUrl ?? null;
    this.referenceFactory = opts.referenceFactory ?? (() => generateReference());
  }

  private resolveCallbackUrl(requested: string | null | undefined): string | null {
    const fallback = this.callbackBaseUrl ? `${this.callbackBaseUrl}/api/payments/callback` : null;
    if (!requested) return fallback;
    let url: URL;
    try {
      url = new URL(requested, this.callbackBaseUrl ?? "http://invalid.local");
    } catch {
      throw new PaymentError("callback_url_rejected", "callbackUrl is not a valid URL");
    }
    if (!this.callbackBaseUrl || url.origin !== new URL(this.callbackBaseUrl).origin) {
      throw new PaymentError("callback_url_rejected", "callbackUrl must be same-origin with PAYMENT_CALLBACK_BASE_URL");
    }
    return url.toString();
  }

  async initializePayment(input: InitializePaymentInput): Promise<InitializePaymentResult> {
    const forbidden = FORBIDDEN_CALLER_PRICE_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(input, k));
    if (forbidden.length) {
      throw new PaymentError("caller_amount_rejected",
        `amount and currency come only from the package row; refused caller field(s): ${forbidden.join(", ")}`);
    }
    const [customer] = await this.db.query<Customer>("SELECT * FROM customers WHERE id = $1", [input.customerId]);
    if (!customer || customer.account_status !== "active" || !customer.phone_verified_at) {
      throw new PaymentError("customer_not_eligible", "only an active customer with a verified phone can pay");
    }
    const [pkg] = await this.db.query<Package>("SELECT * FROM packages WHERE id = $1", [input.packageId]);
    if (!pkg) throw new PaymentError("package_not_found", `package ${input.packageId} not found`);
    if (!isSellable(pkg)) {
      throw new PaymentError("package_not_sellable",
        `package ${pkg.code} is not sellable (illustrative fixture, draft, unpriced or non-NGN; prices await Quadri's decision D9)`);
    }
    const callbackUrl = this.resolveCallbackUrl(input.callbackUrl);
    const reference = this.referenceFactory();

    // Pending row first (amount/currency copied from the package by createPayment), then the provider.
    const payment = await createPayment(this.db, {
      customerId: customer.id, packageId: pkg.id, provider: this.provider.dbProvider, mode: "test", reference,
    });
    let init;
    try {
      init = await this.provider.initializeTransaction({
        reference, amountMinor: payment.amount_minor, currency: payment.currency, email: checkoutEmailFor(customer.id),
        callbackUrl, metadata: { customer_id: customer.id, package_id: pkg.id, package_code: pkg.code, xcel_mode: "test" },
      });
    } catch (err) {
      await writeAudit(this.db, {
        actor_type: "system", action: "payment.initialize_failed", entity_type: "payment_transactions", entity_id: payment.id,
        after_state: { reference, provider: this.provider.providerName, error: (err as Error).message },
      });
      throw err instanceof PaymentError ? err : new PaymentError("provider_error", (err as Error).message);
    }
    await writeAudit(this.db, {
      actor_type: "customer", action: "payment.initialized", entity_type: "payment_transactions", entity_id: payment.id,
      after_state: {
        reference, provider: this.provider.providerName, mode: "test", amount_minor: payment.amount_minor,
        currency: payment.currency, package_code: pkg.code, checkout_url: init.checkoutUrl, access_code: init.accessCode ?? null,
        callback_url: callbackUrl,
      },
    });
    return {
      paymentId: payment.id, reference, checkoutUrl: init.checkoutUrl, accessCode: init.accessCode ?? null,
      amountMinor: payment.amount_minor, currency: payment.currency, provider: this.provider.providerName, mode: "test",
    };
  }

  async handleWebhook(input: { rawBody: string | Buffer; signatureHeader: string | null }): Promise<WebhookResponse> {
    const { rawBody } = input;
    const check = this.provider.checkWebhookSignature(rawBody, input.signatureHeader);
    if (check !== "valid") {
      const rawBodySha256 = createHash("sha256").update(rawBody).digest("hex");
      const webhookId = await this.db.transaction(async (tx) => {
        const id = await recordUnverifiedWebhook(tx, {
          provider: this.provider.dbProvider, rawBodySha256, rawBodyLength: Buffer.byteLength(rawBody), reason: check,
        });
        await writeAudit(tx, {
          actor_type: "payment_webhook", action: "payment.webhook_invalid_signature", entity_type: "payment_webhooks",
          entity_id: String(id), after_state: { reason: check, raw_body_sha256: rawBodySha256, credited: false },
        });
        return id;
      });
      return { ok: false, code: "invalid_webhook_signature", credited: false, webhookId };
    }

    let payload: { event?: unknown; data?: { reference?: unknown } };
    try {
      payload = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody);
      if (!payload || typeof payload !== "object") throw new Error("not an object");
    } catch {
      return { ok: false, code: "malformed_payload", credited: false };
    }
    const event = typeof payload.event === "string" ? payload.event : "unknown";
    const reference = typeof payload.data?.reference === "string" ? payload.data.reference : null;
    if (!reference) return { ok: true, status: "no_matching_transaction", credited: false, reference: null };

    const [{ n: trialsBefore }] = await this.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM trial_cycles WHERE customer_id =
         (SELECT customer_id FROM payment_transactions WHERE provider_reference = $1)`, [reference]);

    // Independent server-side verification: the provider is asked directly; the webhook body's
    // own amount/status/currency are never trusted.
    const verifier = async (_p: unknown, ref: string): Promise<VerifiedPayment> => {
      const v: VerifiedProviderTransaction = await this.provider.verifyTransaction(ref);
      return { status: v.status, reference: v.reference, amountMinor: v.amountMinor, currency: v.currency };
    };

    let outcome;
    try {
      outcome = await ingestPaymentWebhook(this.db, {
        provider: this.provider.dbProvider, eventType: event, reference,
        idempotencyKey: `${this.provider.dbProvider}:${event}:${reference}`, signatureValid: true,
        payload: payload as Record<string, unknown>,
      }, verifier);
    } catch (err) {
      return { ok: false, code: "provider_verification_error", credited: false, reference, message: (err as Error).message };
    }

    switch (outcome.result) {
      case "no_matching_transaction":
        return { ok: true, status: "no_matching_transaction", credited: false, reference };
      case "duplicate_ignored":
        return { ok: true, status: "duplicate_already_settled", credited: false, reference, paymentId: outcome.paymentId! };
      case "rejected_verification":
        return { ok: true, status: "rejected_verification", credited: false, reference, paymentId: outcome.paymentId!,
          rejection: outcome.rejection! };
      case "credited": {
        const [payment] = await this.db.query<PaymentTransaction>(
          "SELECT * FROM payment_transactions WHERE id = $1", [outcome.paymentId]);
        const [{ n: trialsAfter }] = await this.db.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM trial_cycles WHERE customer_id = $1", [payment.customer_id]);
        const trialsIssuedByPayment = trialsAfter - trialsBefore;
        if (trialsIssuedByPayment !== 0) {
          await writeAudit(this.db, {
            actor_type: "system", action: "payment.invariant_violation", entity_type: "payment_transactions",
            entity_id: payment.id, after_state: { invariant: "payment_never_issues_trial", trialsBefore, trialsAfter },
          });
        }
        let access: AccessAuthorisationResult;
        try {
          access = await this.accessHook.authoriseAccess({
            customerId: payment.customer_id, paymentId: payment.id, entitlementId: outcome.entitlementId!, reference,
            packageId: payment.package_id, reason: "payment_verified_and_credited",
          });
        } catch (err) {
          // The credit is already committed; record the hook failure for reconciliation (P2-DEV-07/08).
          await writeAudit(this.db, {
            actor_type: "system", action: "access.authorise_hook_failed", entity_type: "customers", entity_id: payment.customer_id,
            after_state: { payment_id: payment.id, error: (err as Error).message },
          });
          access = NOOP_ACCESS_RESULT;
        }
        return { ok: true, status: "credited", credited: true, reference, paymentId: payment.id,
          entitlementId: outcome.entitlementId!, trialsIssuedByPayment, access };
      }
      default:
        return { ok: false, code: "provider_verification_error", credited: false, reference, message: `unexpected result ${outcome.result}` };
    }
  }

  private async statusView(payment: PaymentTransaction): Promise<PaymentStatusView> {
    const [{ n }] = await this.db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM entitlements WHERE payment_transaction_id = $1", [payment.id]);
    const status = toDisplay(payment.status);
    const verifiedByServer = payment.status === "success";
    return {
      ok: true, reference: payment.provider_reference, status, dbStatus: payment.status, verifiedByServer,
      entitlementCredited: n > 0, amountMinor: payment.amount_minor, currency: payment.currency, mode: payment.provider_mode,
      message: verifiedByServer
        ? "Payment verified by the server; your package has been credited."
        : status === "pending"
          ? "Payment pending: waiting for the server to verify it with the payment provider. Returning to this page does not credit anything."
          : `Payment ${status}: no package was credited and no access was granted.`,
    };
  }

  /** Browser return from checkout. READ-ONLY: never settles, credits or authorises access. */
  async handleCallbackRedirect(input: { reference: string | null | undefined }): Promise<PaymentStatusView> {
    if (!input.reference) throw new PaymentError("payment_not_found", "missing reference");
    const [payment] = await this.db.query<PaymentTransaction>(
      "SELECT * FROM payment_transactions WHERE provider_reference = $1 AND kind = 'charge'", [input.reference]);
    if (!payment) throw new PaymentError("payment_not_found", `payment ${input.reference} not found`);
    return this.statusView(payment);
  }

  /** Owner-only status lookup (GET /api/payments/[reference]). */
  async getPaymentStatus(input: { reference: string; customerId: string }): Promise<PaymentStatusView> {
    const [payment] = await this.db.query<PaymentTransaction>(
      "SELECT * FROM payment_transactions WHERE provider_reference = $1 AND kind = 'charge' AND customer_id = $2",
      [input.reference, input.customerId]);
    if (!payment) throw new PaymentError("payment_not_found", `payment ${input.reference} not found`);
    return this.statusView(payment);
  }
}
