// Public surface of the payment layer (P2-DEV-06). SERVER ONLY.
import type { PaymentConfig } from "./config.ts";
import { LocalTestDoublePaymentProvider } from "./local-test-double.ts";
import { PaystackTestModeProvider, type FetchLike } from "./paystack-test.ts";
import type { PaymentProvider } from "./provider.ts";

export * from "./errors.ts";
export * from "./config.ts";
export * from "./signature.ts";
export * from "./provider.ts";
export * from "./local-test-double.ts";
export * from "./paystack-test.ts";
export * from "./access-hook.ts";
export * from "./service.ts";

/** Builds the configured TEST provider. paystack_test re-checks the sk_test_ gate in its constructor. */
export function createPaymentProvider(config: PaymentConfig, opts: { fetch?: FetchLike } = {}): PaymentProvider {
  if (config.provider === "paystack_test") {
    return new PaystackTestModeProvider({
      secretKey: config.paystackSecretKey ?? "", webhookSecret: config.paystackWebhookSecret,
      apiBaseUrl: config.paystackApiBaseUrl, fetch: opts.fetch,
    });
  }
  return new LocalTestDoublePaymentProvider({ checkoutBaseUrl: config.callbackBaseUrl });
}
