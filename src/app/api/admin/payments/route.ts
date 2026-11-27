// PRIVATE admin API (P2-DEV-07). Guarded in src/admin/handlers.ts. Never route from a guest network.
import { getAdminContext } from "@/admin/context.ts";
import { handleListPayments } from "@/admin/handlers.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleListPayments(request, await getAdminContext());
}
