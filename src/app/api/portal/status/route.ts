import { getPortalContext } from "../../../../portal/context.ts";
import { handleStatus } from "../../../../portal/handlers.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleStatus(request, await getPortalContext());
}
