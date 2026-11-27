// PaystackTestModeProvider — Paystack TEST MODE adapter (https://api.paystack.co).
//   POST /transaction/initialize          (Bearer sk_test_..., amount in kobo, currency NGN)
//   GET  /transaction/verify/:reference   (server-side verification before any credit)
// Strictly gated to sk_test_ keys: any sk_live_ or non-sk_test_ key throws
// `live_payments_closed` in the constructor, so no request is ever made with a live key. A
// verify response whose `domain` is not "test" is also refused. `fetch` is injectable so the
// tests exercise this adapter with ZERO real network calls.
import { assertPaystackTestSecretKey, DEFAULT_PAYSTACK_API_BASE_URL, liveClosed, type PaymentProviderName } from "./config.ts";
import { PaymentError } from "./errors.ts";
import type {
  InitializeProviderParams, InitializeProviderResult, PaymentProvider, ProviderTransactionStatus,
  VerifiedProviderTransaction,
} from "./provider.ts";
import { checkWebhookSignature, type SignatureCheck } from "./signature.ts";

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) =>
  Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface PaystackTestModeOptions {
  secretKey: string;
  /** Defaults to the secret key (Paystack signs webhooks with it). */
  webhookSecret?: string | null;
  apiBaseUrl?: string;
  fetch?: FetchLike;
  timeoutMs?: number;
}

interface PaystackEnvelope { status?: boolean; message?: string; data?: Record<string, unknown> }

function mapStatus(s: unknown): ProviderTransactionStatus {
  if (s === "success") return "success";
  if (s === "failed") return "failed";
  if (s === "abandoned") return "abandoned";
  return "pending"; // ongoing, pending, processing, queued, reversed, ... never credit
}

export class PaystackTestModeProvider implements PaymentProvider {
  readonly providerName: PaymentProviderName = "paystack_test";
  readonly mode = "test" as const;
  readonly dbProvider = "paystack" as const;
  private readonly secretKey: string;
  private readonly webhookSecret: string;
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(opts: PaystackTestModeOptions) {
    this.secretKey = assertPaystackTestSecretKey(opts.secretKey);
    this.webhookSecret = opts.webhookSecret ? assertPaystackTestSecretKey(opts.webhookSecret, "PAYSTACK_WEBHOOK_SECRET") : this.secretKey;
    this.apiBaseUrl = (opts.apiBaseUrl ?? DEFAULT_PAYSTACK_API_BASE_URL).replace(/\/+$/, "");
    if (!this.apiBaseUrl.startsWith("https://")) throw new PaymentError("payment_config_invalid", "Paystack API base URL must be https://");
    this.fetchImpl = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  private async call(method: "GET" | "POST", path: string, body?: unknown): Promise<Record<string, unknown>> {
    let res: Awaited<ReturnType<FetchLike>>;
    try {
      res = await this.fetchImpl(`${this.apiBaseUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.secretKey}`, "content-type": "application/json", accept: "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new PaymentError("provider_error", `Paystack test mode request failed: ${(err as Error).message}`);
    }
    const env = (await res.json().catch(() => ({}))) as PaystackEnvelope;
    if (res.status === 404) throw new PaymentError("provider_transaction_not_found", env.message ?? "transaction not found");
    if (!res.ok || env.status !== true || !env.data || typeof env.data !== "object") {
      throw new PaymentError("provider_error", `Paystack test mode ${method} ${path} -> HTTP ${res.status}: ${env.message ?? "no message"}`);
    }
    return env.data;
  }

  async initializeTransaction(params: InitializeProviderParams): Promise<InitializeProviderResult> {
    const data = await this.call("POST", "/transaction/initialize", {
      email: params.email,
      amount: String(params.amountMinor), // kobo, from the DB row
      currency: params.currency,
      reference: params.reference,
      ...(params.callbackUrl ? { callback_url: params.callbackUrl } : {}),
      metadata: params.metadata,
    });
    if (data.reference !== params.reference || typeof data.authorization_url !== "string") {
      throw new PaymentError("provider_error", "Paystack initialize returned an unexpected reference or no authorization_url");
    }
    return {
      checkoutUrl: data.authorization_url,
      providerReference: params.reference,
      accessCode: typeof data.access_code === "string" ? data.access_code : undefined,
    };
  }

  checkWebhookSignature(rawBody: string | Buffer, signatureHeader: string | null): SignatureCheck {
    return checkWebhookSignature(this.webhookSecret, rawBody, signatureHeader);
  }

  verifyWebhookSignature(rawBody: string | Buffer, signatureHeader: string | null): boolean {
    return this.checkWebhookSignature(rawBody, signatureHeader) === "valid";
  }

  async verifyTransaction(reference: string): Promise<VerifiedProviderTransaction> {
    const data = await this.call("GET", `/transaction/verify/${encodeURIComponent(reference)}`);
    if (data.domain !== undefined && data.domain !== "test") throw liveClosed(`Paystack reported domain=${String(data.domain)}`);
    return {
      status: mapStatus(data.status),
      reference: String(data.reference ?? ""),
      amountMinor: typeof data.amount === "number" ? data.amount : Number.NaN,
      currency: String(data.currency ?? ""),
      providerTransactionId: data.id === undefined || data.id === null ? null : String(data.id),
      rawPayload: data,
    };
  }
}
