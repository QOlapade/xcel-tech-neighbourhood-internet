import { getCustomerContext } from "../../../customer/context.ts";
import { handlePackages } from "../../../customer/handlers.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handlePackages(request, await getCustomerContext());
}
