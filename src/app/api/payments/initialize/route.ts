import { getPaymentContext } from "../../../../payments/context.ts";
import { handleInitializePayment } from "../../../../payments/handlers.ts";

export const dynamic = "force-dynamic";

// Signed-in customer only; amount and currency come from the packages row (TEST MODE only).
export async function POST(request: Request): Promise<Response> {
  return handleInitializePayment(request, await getPaymentContext());
}
