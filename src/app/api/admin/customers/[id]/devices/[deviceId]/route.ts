// PRIVATE admin API (P2-DEV-07). Guarded in src/admin/handlers.ts. Never route from a guest network.
import { getAdminContext } from "@/admin/context.ts";
import { handleRemoveDevice } from "@/admin/handlers.ts";

export const dynamic = "force-dynamic";

export async function DELETE(request: Request, ctx: { params: Promise<{ id: string; deviceId: string }> }): Promise<Response> {
  const { id, deviceId } = await ctx.params;
  return handleRemoveDevice(request, await getAdminContext(), id, deviceId);
}
