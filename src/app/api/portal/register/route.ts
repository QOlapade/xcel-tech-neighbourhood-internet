import { getPortalContext } from "../../../../portal/context.ts";
import { handleRegister } from "../../../../portal/handlers.ts";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return handleRegister(request, await getPortalContext());
}
