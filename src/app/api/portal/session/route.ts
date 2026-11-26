import { getPortalContext } from "../../../../portal/context.ts";
import { handleSignOut } from "../../../../portal/handlers.ts";

export const dynamic = "force-dynamic";

export async function DELETE(): Promise<Response> {
  return handleSignOut(await getPortalContext());
}
