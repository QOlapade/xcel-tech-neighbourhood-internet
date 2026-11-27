// PRIVATE admin API (P2-DEV-07). Guarded in src/admin/handlers.ts. Never route from a guest network.
import { getAdminContext } from "@/admin/context.ts";
import { handleInspectCustomer } from "@/admin/handlers.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await ctx.params;
  return handleInspectCustomer(request, await getAdminContext(), id);
}
