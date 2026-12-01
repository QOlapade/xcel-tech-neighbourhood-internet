import { getPaymentContext } from "../../../../payments/context.ts";
import { handleCreateBankTransfer, handleListBankTransfers } from "../../../../payments/handlers.ts";

export const dynamic = "force-dynamic";

// Signed-in customer: bank details + own transfers.
export async function GET(request: Request): Promise<Response> {
  return handleListBankTransfers(request, await getPaymentContext());
}

// Signed-in customer: open a pending transfer for an approved package (amount from the package row).
export async function POST(request: Request): Promise<Response> {
  return handleCreateBankTransfer(request, await getPaymentContext());
}
