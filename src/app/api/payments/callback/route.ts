import { getPaymentContext } from "../../../../payments/context.ts";
import { handlePaymentCallback } from "../../../../payments/handlers.ts";

export const dynamic = "force-dynamic";

// Browser return from checkout: READ-ONLY. Never credits, settles or authorises access.
export async function GET(request: Request): Promise<Response> {
  return handlePaymentCallback(request, await getPaymentContext());
}
