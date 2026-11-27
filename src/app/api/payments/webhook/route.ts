import { getPaymentContext } from "../../../../payments/context.ts";
import { handlePaymentWebhook } from "../../../../payments/handlers.ts";

export const dynamic = "force-dynamic";

// Raw body + x-paystack-signature (HMAC-SHA512), then independent server-side verification.
export async function POST(request: Request): Promise<Response> {
  return handlePaymentWebhook(request, await getPaymentContext());
}
