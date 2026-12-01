import { getPortalContext } from "../../../../portal/context.ts";
import { handleSignup } from "../../../../portal/handlers.ts";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return handleSignup(request, await getPortalContext());
}
