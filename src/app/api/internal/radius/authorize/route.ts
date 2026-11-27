// INTERNAL FreeRADIUS rlm_rest bridge (P2-DEV-08). X-Radius-Bridge-Token required; 503 unless
// RADIUS_MODE=lab_udp + RADIUS_BRIDGE_TOKEN. Never route from a guest network.
import { handleRadiusAuthorize } from "@/radius/bridge.ts";
import { getRadiusBridgeContext } from "@/radius/context.ts";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return handleRadiusAuthorize(request, getRadiusBridgeContext);
}
