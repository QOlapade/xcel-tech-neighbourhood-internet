import { getPortalContext } from "../../../../portal/context.ts";
import { handleLogin } from "../../../../portal/handlers.ts";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return handleLogin(request, await getPortalContext());
}
