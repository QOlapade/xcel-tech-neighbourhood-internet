import { getPortalContext } from "../../../../portal/context.ts";
import { handleConnect } from "../../../../portal/handlers.ts";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return handleConnect(request, await getPortalContext());
}
