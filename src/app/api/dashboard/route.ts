import { getCustomerContext } from "../../../customer/context.ts";
import { handleDashboard } from "../../../customer/handlers.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleDashboard(request, await getCustomerContext());
}
