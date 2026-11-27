import { getPaymentContext } from "../../../../payments/context.ts";
import { handlePaymentStatus } from "../../../../payments/handlers.ts";

export const dynamic = "force-dynamic";

// Signed-in owner's payment status: READ-ONLY.
export async function GET(request: Request, ctx: { params: Promise<{ reference: string }> }): Promise<Response> {
  const { reference } = await ctx.params;
  return handlePaymentStatus(request, await getPaymentContext(), reference);
}
