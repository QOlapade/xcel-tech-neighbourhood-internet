// Expected payment refusals. Each code maps to one HTTP status in handlers.ts.
export type PaymentErrorCode =
  /** A live key / live provider was configured while the live-payments gate is closed. */
  | "live_payments_closed"
  /** Unknown PAYMENT_PROVIDER, malformed key or non-https API base URL. */
  | "payment_config_invalid"
  | "customer_not_eligible"
  | "package_not_found"
  /** Illustrative fixture, draft, unpriced, non-NGN or otherwise not sellable package. */
  | "package_not_sellable"
  /** The caller tried to supply an amount / currency / price (they come only from the DB). */
  | "caller_amount_rejected"
  | "callback_url_rejected"
  | "payment_not_found"
  | "provider_transaction_not_found"
  | "provider_error";

export class PaymentError extends Error {
  readonly code: PaymentErrorCode;
  constructor(code: PaymentErrorCode, message: string) {
    super(message);
    this.name = "PaymentError";
    this.code = code;
  }
}

export const isPaymentError = (err: unknown, code?: PaymentErrorCode): err is PaymentError =>
  err instanceof PaymentError && (code === undefined || err.code === code);
