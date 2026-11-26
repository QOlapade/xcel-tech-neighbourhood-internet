import { getPortalContext } from "../../../../portal/context.ts";
import { handleVerifyOtp } from "../../../../portal/handlers.ts";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return handleVerifyOtp(request, await getPortalContext());
}
