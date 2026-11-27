// Payment configuration from environment variables (names in .env.example, values never
// committed). SERVER ONLY: nothing here is NEXT_PUBLIC_*, and no client component imports it.
//
//   PAYMENT_PROVIDER          blank | local_test_double | paystack_test
//   PAYSTACK_SECRET_KEY       sk_test_... only (Quadri supplies it; never committed)
//   PAYSTACK_PUBLIC_KEY       pk_test_... only (not used by the server flow; checked so a live
//                             key can never sit in the environment unnoticed)
//   PAYSTACK_WEBHOOK_SECRET   optional; Paystack signs webhooks with the secret key, so blank
//                             means "use PAYSTACK_SECRET_KEY". If set it must be sk_test_...
//   PAYMENT_CALLBACK_BASE_URL optional absolute origin for the browser return URL, e.g.
//                             http://localhost:3000 -> <base>/api/payments/callback
//   PAYSTACK_API_BASE_URL     optional, default https://api.paystack.co (https only)
//
// LIVE-PAYMENTS GATE IS CLOSED: any sk_live_ / pk_live_ value, any provider name other than
// the two test providers, or a non-sk_test_ secret for paystack_test fails closed with
// `live_payments_closed`. Default with no key configured: local_test_double (zero network).
import { PaymentError } from "./errors.ts";

export type PaymentProviderName = "local_test_double" | "paystack_test";

export interface PaymentConfig {
  provider: PaymentProviderName;
  mode: "test";
  /** Always false in this build: there is no code path that opens the live-payments gate. */
  livePaymentsEnabled: false;
  paystackSecretKey: string | null;
  /** HMAC-SHA512 key for x-paystack-signature (paystack_test only). */
  paystackWebhookSecret: string | null;
  paystackApiBaseUrl: string;
  callbackBaseUrl: string | null;
}

export const DEFAULT_PAYSTACK_API_BASE_URL = "https://api.paystack.co";

const LIVE_KEY = /^(sk|pk|rk)_live_/i;
const TEST_SECRET = /^sk_test_[A-Za-z0-9]+$/;
const TEST_PUBLIC = /^pk_test_[A-Za-z0-9]+$/;

export const liveClosed = (what: string) =>
  new PaymentError("live_payments_closed",
    `${what}: live payments are closed (only Paystack TEST MODE sk_test_ keys or the local test double are allowed)`);

/** Throws live_payments_closed unless `key` is a Paystack test secret key (sk_test_...). */
export function assertPaystackTestSecretKey(key: string | null | undefined, label = "PAYSTACK_SECRET_KEY"): string {
  const k = (key ?? "").trim();
  if (LIVE_KEY.test(k)) throw liveClosed(`${label} is a LIVE key`);
  if (!TEST_SECRET.test(k)) throw liveClosed(`${label} is not a Paystack test secret key (sk_test_...)`);
  return k;
}

function blank(v: string | undefined): string | null {
  const t = (v ?? "").trim();
  return t === "" ? null : t;
}

export function loadPaymentConfig(env: Record<string, string | undefined> = process.env): PaymentConfig {
  const secret = blank(env.PAYSTACK_SECRET_KEY);
  const publicKey = blank(env.PAYSTACK_PUBLIC_KEY);
  const webhookSecret = blank(env.PAYSTACK_WEBHOOK_SECRET);
  for (const [label, value] of [["PAYSTACK_SECRET_KEY", secret], ["PAYSTACK_PUBLIC_KEY", publicKey],
    ["PAYSTACK_WEBHOOK_SECRET", webhookSecret]] as const) {
    if (value && LIVE_KEY.test(value)) throw liveClosed(`${label} is a LIVE key`);
  }
  if (publicKey && !TEST_PUBLIC.test(publicKey)) throw liveClosed("PAYSTACK_PUBLIC_KEY is not a Paystack test public key (pk_test_...)");

  const requested = (blank(env.PAYMENT_PROVIDER) ?? "").toLowerCase();
  let provider: PaymentProviderName;
  if (requested === "") provider = secret ? "paystack_test" : "local_test_double";
  else if (requested === "local_test_double" || requested === "paystack_test") provider = requested;
  else if (requested.includes("live") || requested === "paystack") {
    throw liveClosed(`PAYMENT_PROVIDER=${requested}`);
  } else {
    throw new PaymentError("payment_config_invalid",
      `PAYMENT_PROVIDER=${requested} is not supported (use local_test_double or paystack_test)`);
  }

  const apiBase = (blank(env.PAYSTACK_API_BASE_URL) ?? DEFAULT_PAYSTACK_API_BASE_URL).replace(/\/+$/, "");
  if (!/^https:\/\//.test(apiBase)) throw new PaymentError("payment_config_invalid", "PAYSTACK_API_BASE_URL must be https://");

  const callbackBase = blank(env.PAYMENT_CALLBACK_BASE_URL)?.replace(/\/+$/, "") ?? null;
  if (callbackBase && !/^https?:\/\/[^/]+$/.test(callbackBase)) {
    throw new PaymentError("payment_config_invalid", "PAYMENT_CALLBACK_BASE_URL must be an origin such as http://localhost:3000");
  }

  if (provider === "paystack_test") {
    const key = assertPaystackTestSecretKey(secret);
    const hookKey = webhookSecret === null ? key : assertPaystackTestSecretKey(webhookSecret, "PAYSTACK_WEBHOOK_SECRET");
    return { provider, mode: "test", livePaymentsEnabled: false, paystackSecretKey: key, paystackWebhookSecret: hookKey,
      paystackApiBaseUrl: apiBase, callbackBaseUrl: callbackBase };
  }
  // local_test_double: a configured secret key must still be a test key (fail closed), but it is unused.
  if (secret) assertPaystackTestSecretKey(secret);
  if (webhookSecret) assertPaystackTestSecretKey(webhookSecret, "PAYSTACK_WEBHOOK_SECRET");
  return { provider, mode: "test", livePaymentsEnabled: false, paystackSecretKey: null, paystackWebhookSecret: null,
    paystackApiBaseUrl: apiBase, callbackBaseUrl: callbackBase };
}
