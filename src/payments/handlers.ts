// HTTP contract for payments (P2-DEV-06). Framework-free like src/portal/handlers.ts: the
// Next.js routes under src/app/api/payments/ are one-liners; tests call the same functions.
//
//   POST /api/payments/initialize   signed-in customer; body { packageId } ONLY. Any amount /
//                                   currency / price field -> 400 caller_amount_rejected.
//                                   Live key configured -> 403 live_payments_closed.
//                                   Illustrative / unpriced package -> 403 package_not_sellable.
//   POST /api/payments/webhook      raw body + x-paystack-signature. Bad/missing signature -> 401.
//   GET  /api/payments/callback     browser return (?reference= or Paystack's ?trxref=). READ-ONLY.
//   GET  /api/payments/:reference   signed-in owner's status lookup. READ-ONLY.
//   GET  /api/payments/bank-transfer  signed-in: bank details (if configured) + own transfers.
//   POST /api/payments/bank-transfer  signed-in; body { packageId, payerName?, note? } ONLY.
//                                   Opens a pending transfer an admin confirms in /admin.
import type { Customer } from "../db/types.ts";
import { getCookie, readSessionToken, SESSION_COOKIE } from "../portal/session.ts";
import { FORBIDDEN_CALLER_PRICE_KEYS, type PaymentService } from "./service.ts";
import { isPaymentError, PaymentError, type PaymentErrorCode } from "./errors.ts";
import type { Db } from "../db/client.ts";
import {
  BankTransferError, createBankTransfer, listCustomerTransfers, loadBankTransferConfig, type BankTransferConfig,
} from "./bank-transfer.ts";

export interface PaymentContext {
  db: Db;
  /** Throws PaymentError (e.g. live_payments_closed) when the configuration is refused. */
  paymentService: () => PaymentService;
  sessionSecret: () => string;
  /** Bank details for manual transfers (default: from BANK_TRANSFER_* env). */
  bankTransfer?: () => BankTransferConfig;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

const STATUS: Record<PaymentErrorCode, number> = {
  live_payments_closed: 403, payment_config_invalid: 503, customer_not_eligible: 403, package_not_found: 404,
  package_not_sellable: 403, caller_amount_rejected: 400, callback_url_rejected: 400, payment_not_found: 404,
  provider_transaction_not_found: 502, provider_error: 502,
};

function errorResponse(err: unknown): Response {
  if (isPaymentError(err)) {
    return json(STATUS[err.code], { ok: false, error: err.code, livePaymentsEnabled: false, message: err.message });
  }
  throw err;
}

async function signedInCustomer(request: Request, ctx: PaymentContext): Promise<string | null> {
  let id: string | null = null;
  try {
    id = readSessionToken(getCookie(request, SESSION_COOKIE), ctx.sessionSecret());
  } catch {
    return null;
  }
  if (!id) return null;
  const [c] = await ctx.db.query<Customer>(
    "SELECT id FROM customers WHERE id = $1 AND account_status = 'active' AND identity_verified_at IS NOT NULL", [id]);
  return c?.id ?? null;
}

const signedOut = () => json(401, { ok: false, error: "signed_out", message: "Sign in on /portal first." });

export async function handleInitializePayment(request: Request, ctx: PaymentContext): Promise<Response> {
  const customerId = await signedInCustomer(request, ctx);
  if (!customerId) return signedOut();
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("not an object");
  } catch {
    return json(400, { ok: false, error: "invalid_body", message: "Send JSON { \"packageId\": \"...\" }." });
  }
  const forbidden = FORBIDDEN_CALLER_PRICE_KEYS.filter((k) => k in body);
  if (forbidden.length) {
    return errorResponse(new PaymentError("caller_amount_rejected",
      `amount and currency come only from the package row; refused field(s): ${forbidden.join(", ")}`));
  }
  if (typeof body.packageId !== "string" || !/^[0-9a-f-]{36}$/.test(body.packageId)) {
    return json(400, { ok: false, error: "invalid_body", message: "packageId (uuid) is required." });
  }
  try {
    const service = ctx.paymentService();
    const result = await service.initializePayment({
      customerId, packageId: body.packageId, callbackUrl: typeof body.callbackUrl === "string" ? body.callbackUrl : null,
    });
    return json(201, { ok: true, livePaymentsEnabled: false, ...result });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function handlePaymentWebhook(request: Request, ctx: PaymentContext): Promise<Response> {
  const rawBody = await request.text(); // exact raw body: the signature covers these bytes
  try {
    const result = await ctx.paymentService().handleWebhook({ rawBody, signatureHeader: request.headers.get("x-paystack-signature") });
    if (!result.ok) {
      const status = result.code === "invalid_webhook_signature" ? 401 : result.code === "malformed_payload" ? 400 : 502;
      return json(status, { ok: false, error: result.code, credited: false });
    }
    // 200 for every authenticated delivery so the provider stops retrying; crediting already happened (or not).
    return json(200, { ok: true, status: result.status, credited: result.credited });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function handlePaymentCallback(request: Request, ctx: PaymentContext): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const reference = params.get("reference") ?? params.get("trxref");
  try {
    return json(200, { ...(await ctx.paymentService().handleCallbackRedirect({ reference })), source: "browser_redirect_read_only" });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function handlePaymentStatus(request: Request, ctx: PaymentContext, reference: string): Promise<Response> {
  const customerId = await signedInCustomer(request, ctx);
  if (!customerId) return signedOut();
  try {
    return json(200, await ctx.paymentService().getPaymentStatus({ reference, customerId }));
  } catch (err) {
    return errorResponse(err);
  }
}

// ---- manual bank transfer ----------------------------------------------------------------

const bankConfig = (ctx: PaymentContext) => (ctx.bankTransfer ?? (() => loadBankTransferConfig()))();

function bankDetails(cfg: BankTransferConfig) {
  return cfg.enabled
    ? { enabled: true, bankName: cfg.bankName, accountNumber: cfg.accountNumber, accountName: cfg.accountName,
        instructions: cfg.instructions }
    : { enabled: false };
}

export async function handleListBankTransfers(request: Request, ctx: PaymentContext): Promise<Response> {
  const customerId = await signedInCustomer(request, ctx);
  if (!customerId) return signedOut();
  return json(200, { ok: true, bank: bankDetails(bankConfig(ctx)), transfers: await listCustomerTransfers(ctx.db, customerId) });
}

export async function handleCreateBankTransfer(request: Request, ctx: PaymentContext): Promise<Response> {
  const customerId = await signedInCustomer(request, ctx);
  if (!customerId) return signedOut();
  const cfg = bankConfig(ctx);
  if (!cfg.enabled) {
    return json(503, { ok: false, error: "bank_transfer_not_configured", message: "Payment by bank transfer is not available yet." });
  }
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("not an object");
  } catch {
    return json(400, { ok: false, error: "invalid_body", message: "Send JSON { \"packageId\": \"...\" }." });
  }
  const forbidden = FORBIDDEN_CALLER_PRICE_KEYS.filter((k) => k in body);
  if (forbidden.length) {
    return json(400, { ok: false, error: "caller_amount_rejected", message: "The amount comes from the package; do not send one." });
  }
  if (typeof body.packageId !== "string" || !/^[0-9a-f-]{36}$/i.test(body.packageId)) {
    return json(400, { ok: false, error: "invalid_body", message: "packageId is required." });
  }
  try {
    const transfer = await createBankTransfer(ctx.db, { customerId, packageId: body.packageId, payerName: body.payerName, note: body.note });
    return json(201, { ok: true, transfer, bank: bankDetails(cfg) });
  } catch (err) {
    if (err instanceof BankTransferError) return json(err.status, { ok: false, error: err.code, message: err.message });
    throw err;
  }
}
