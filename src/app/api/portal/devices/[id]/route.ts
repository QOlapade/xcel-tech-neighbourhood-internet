import { getPortalContext } from "../../../../../portal/context.ts";
import { handleRemoveOwnDevice } from "../../../../../portal/handlers.ts";

export const dynamic = "force-dynamic";

// Signed-in customer removes one of their own devices (frees a slot; the MAC stays bound to them).
export async function DELETE(request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await ctx.params;
  return handleRemoveOwnDevice(request, await getPortalContext(), id);
}
