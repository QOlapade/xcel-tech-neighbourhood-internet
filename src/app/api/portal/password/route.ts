import { getPortalContext } from "../../../../portal/context.ts";
import { handleChangePassword } from "../../../../portal/handlers.ts";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return handleChangePassword(request, await getPortalContext());
}
