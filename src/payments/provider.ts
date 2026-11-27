// Provider-independent payment interface. Two implementations exist, both TEST ONLY:
//   * LocalTestDoublePaymentProvider (local-test-double.ts) — zero network, deterministic.
//   * PaystackTestModeProvider (paystack-test.ts) — Paystack Test Mode HTTP API, sk_test_ only.
// There is deliberately no 'live' mode in the type: the live-payments gate is closed.
import type { PaymentProvider as DbPaymentProvider } from "../db/types.ts";
import type { PaymentProviderName } from "./config.ts";
import type { SignatureCheck } from "./signature.ts";

export interface InitializeProviderParams {
  reference: string;
  /** From the packages row, copied into payment_transactions by the server. Never from the caller. */
  amountMinor: number;
  currency: string;
  email: string;
  callbackUrl: string | null;
  metadata: Record<string, string>;
}

export interface InitializeProviderResult {
  checkoutUrl: string;
  providerReference: string;
  accessCode?: string;
}

export type ProviderTransactionStatus = "success" | "failed" | "abandoned" | "pending";

/** What the provider says when the SERVER asks it directly (never the browser redirect). */
export interface VerifiedProviderTransaction {
  status: ProviderTransactionStatus;
  reference: string;
  amountMinor: number;
  currency: string;
  providerTransactionId: string | null;
  rawPayload: Record<string, unknown>;
}

export interface PaymentProvider {
  readonly providerName: PaymentProviderName;
  readonly mode: "test";
  /** Value stored in payment_transactions.provider / payment_webhooks.provider. */
  readonly dbProvider: DbPaymentProvider;
  initializeTransaction(params: InitializeProviderParams): Promise<InitializeProviderResult>;
  /** HMAC-SHA512 over the exact raw body, constant-time compare. */
  verifyWebhookSignature(rawBody: string | Buffer, signatureHeader: string | null): boolean;
  /** Same check with the failure reason (for the audit log). */
  checkWebhookSignature(rawBody: string | Buffer, signatureHeader: string | null): SignatureCheck;
  verifyTransaction(reference: string): Promise<VerifiedProviderTransaction>;
}
