// PRIVATE admin API (P2-DEV-07). Guarded in src/admin/handlers.ts. Never route from a guest network.
import { getAdminContext } from "@/admin/context.ts";
import { handleGetBandwidth, handlePutBandwidth } from "@/admin/handlers.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleGetBandwidth(request, await getAdminContext());
}

export async function PUT(request: Request): Promise<Response> {
  return handlePutBandwidth(request, await getAdminContext());
}
