// LocalTestDoublePaymentProvider — the default provider when no Paystack test key is set.
// ZERO network calls, zero real money. It records initialised transactions in memory,
// returns a deterministic local checkout URL, signs/verifies webhooks with a LOCAL TEST-ONLY
// HMAC-SHA512 secret, and lets tests / the walkthrough choose what "the provider" reports
// when the server verifies a reference (success, failed, abandoned, pending, amount or
// currency mismatch).
//
// The local checkout URL is the read-only callback landing route: "checking out" with the
// double simply returns the browser to /api/payments/callback, which never credits. Only a
// correctly signed webhook followed by server-side verification can credit.
import { createHash, randomBytes } from "node:crypto";
import type { PaymentProviderName } from "./config.ts";
import { PaymentError } from "./errors.ts";
import type {
  InitializeProviderParams, InitializeProviderResult, PaymentProvider, ProviderTransactionStatus,
  VerifiedProviderTransaction,
} from "./provider.ts";
import { checkWebhookSignature, computeWebhookSignature, type SignatureCheck } from "./signature.ts";

export const LOCAL_SIGNING_SECRET_PREFIX = "local_test_double_whsec_";

export type SimulatedOutcome =
  | ProviderTransactionStatus
  | "amount_mismatch_low" | "amount_mismatch_high" | "currency_mismatch" | "reference_mismatch";

interface RecordedTransaction {
  reference: string;
  amountMinor: number;
  currency: string;
  email: string;
  metadata: Record<string, string>;
  outcome: SimulatedOutcome;
  providerTransactionId: string;
}

export class LocalTestDoublePaymentProvider implements PaymentProvider {
  readonly providerName: PaymentProviderName = "local_test_double";
  readonly mode = "test" as const;
  readonly dbProvider = "test_stub" as const;
  readonly networkCalls = 0 as const;
  private readonly signingSecret: string;
  private readonly checkoutBaseUrl: string;
  private readonly transactions = new Map<string, RecordedTransaction>();
  /** Every verifyTransaction call, in order (tests assert on it). */
  readonly verifyCalls: string[] = [];

  constructor(opts: { signingSecret?: string; checkoutBaseUrl?: string | null } = {}) {
    // Per-process random secret unless a test passes one. Never logged, never sent anywhere.
    this.signingSecret = opts.signingSecret ?? `${LOCAL_SIGNING_SECRET_PREFIX}${randomBytes(32).toString("hex")}`;
    this.checkoutBaseUrl = (opts.checkoutBaseUrl ?? "").replace(/\/+$/, "");
  }

  async initializeTransaction(params: InitializeProviderParams): Promise<InitializeProviderResult> {
    const id = createHash("sha256").update(params.reference).digest("hex");
    this.transactions.set(params.reference, {
      reference: params.reference, amountMinor: params.amountMinor, currency: params.currency, email: params.email,
      metadata: { ...params.metadata }, outcome: "pending", providerTransactionId: `local_txn_${id.slice(0, 16)}`,
    });
    return {
      checkoutUrl: `${this.checkoutBaseUrl}/api/payments/callback?reference=${encodeURIComponent(params.reference)}&provider=local_test_double`,
      providerReference: params.reference,
      accessCode: `local_ac_${id.slice(16, 32)}`,
    };
  }

  /** Test/walkthrough control: what the double reports when the server verifies `reference`. */
  simulate(reference: string, outcome: SimulatedOutcome): void {
    const t = this.transactions.get(reference);
    if (!t) throw new Error(`local test double has no transaction ${reference}`);
    t.outcome = outcome;
  }

  recorded(reference: string): Readonly<RecordedTransaction> | undefined {
    return this.transactions.get(reference);
  }

  /** Signs a body exactly as Paystack would (x-paystack-signature), with the local test secret. */
  sign(rawBody: string | Buffer): string {
    return computeWebhookSignature(this.signingSecret, rawBody);
  }

  /** A signed Paystack-shaped webhook delivery for `reference`. */
  buildWebhook(reference: string, event = "charge.success"): { rawBody: string; signature: string } {
    const t = this.transactions.get(reference);
    const rawBody = JSON.stringify({
      event,
      data: { reference, amount: t?.amountMinor ?? 0, currency: t?.currency ?? "NGN", status: event === "charge.success" ? "success" : "failed",
        domain: "test", id: t?.providerTransactionId ?? null },
    });
    return { rawBody, signature: this.sign(rawBody) };
  }

  checkWebhookSignature(rawBody: string | Buffer, signatureHeader: string | null): SignatureCheck {
    return checkWebhookSignature(this.signingSecret, rawBody, signatureHeader);
  }

  verifyWebhookSignature(rawBody: string | Buffer, signatureHeader: string | null): boolean {
    return this.checkWebhookSignature(rawBody, signatureHeader) === "valid";
  }

  async verifyTransaction(reference: string): Promise<VerifiedProviderTransaction> {
    this.verifyCalls.push(reference);
    const t = this.transactions.get(reference);
    if (!t) throw new PaymentError("provider_transaction_not_found", `local test double has no transaction ${reference}`);
    let status: ProviderTransactionStatus = "success";
    let amountMinor = t.amountMinor;
    let currency = t.currency;
    let ref = t.reference;
    switch (t.outcome) {
      case "success": break;
      case "failed": case "abandoned": case "pending": status = t.outcome; break;
      case "amount_mismatch_low": amountMinor = Math.max(1, t.amountMinor - 100); break;
      case "amount_mismatch_high": amountMinor = t.amountMinor + 100; break;
      case "currency_mismatch": currency = "USD"; break;
      case "reference_mismatch": ref = `${t.reference}-OTHER`; break;
    }
    return {
      status, reference: ref, amountMinor, currency, providerTransactionId: t.providerTransactionId,
      rawPayload: { provider: "local_test_double", domain: "test", status, reference: ref, amount: amountMinor, currency,
        id: t.providerTransactionId, simulated_outcome: t.outcome },
    };
  }
}
