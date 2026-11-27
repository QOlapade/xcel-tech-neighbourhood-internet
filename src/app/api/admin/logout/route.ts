// PRIVATE admin API (P2-DEV-07). Guarded in src/admin/handlers.ts. Never route from a guest network.
import { getAdminContext } from "@/admin/context.ts";
import { handleAdminLogout } from "@/admin/handlers.ts";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return handleAdminLogout(request, await getAdminContext());
}
