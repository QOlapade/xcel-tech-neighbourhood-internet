// PRIVATE admin API (P2-DEV-07). Guarded in src/admin/handlers.ts. Never route from a guest network.
import { getAdminContext } from "@/admin/context.ts";
import { handleCreatePackage, handleListPackages } from "@/admin/handlers.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  return handleListPackages(request, await getAdminContext());
}

export async function POST(request: Request): Promise<Response> {
  return handleCreatePackage(request, await getAdminContext());
}
