import { getPortalContext } from "../../../../portal/context.ts";
import { handleRegisterDevice } from "../../../../portal/handlers.ts";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return handleRegisterDevice(request, await getPortalContext());
}
