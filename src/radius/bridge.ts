// Internal RADIUS HTTP bridge for FreeRADIUS rlm_rest (P2-DEV-08):
//   POST /api/internal/radius/authorize   (rlm_rest authorize section, body = json)
//   POST /api/internal/radius/accounting  (rlm_rest accounting section, body = json)
//
// Guard: header X-Radius-Bridge-Token must equal RADIUS_BRIDGE_TOKEN (timing-safe compare).
//   * RADIUS_MODE not lab_udp, token unset, or RADIUS config invalid -> 503 (never usable)
//   * header missing / wrong                                        -> 401
// In deployment the route must also only be reachable from the FreeRADIUS host on loopback
// / the management VLAN — NEVER from a guest network (docs/OMADA-RADIUS-INTEGRATION.md).
//
// rlm_rest status mapping: authorize 200 + JSON reply attrs -> ok/updated (site sets
// Auth-Type := Accept); 401 + Reply-Message -> reject. accounting 204 -> ok; 500 -> fail (the
// NAS gets no Accounting-Response and retransmits).
import { timingSafeEqual, createHash } from "node:crypto";
import type { AccountingWorker } from "./accounting.ts";
import type { RadiusAuthorizer } from "./authorizer.ts";
import { loadRadiusConfig, RadiusConfigError, type RadiusConfig } from "./config.ts";
import { viewFromRestJson } from "./request-view.ts";

export const BRIDGE_TOKEN_HEADER = "x-radius-bridge-token";

export interface RadiusBridgeContext {
  authorizer: RadiusAuthorizer;
  worker: AccountingWorker;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();

/** `{ cfg }` when the request may use the bridge; otherwise the refusal Response (503 / 401). */
export function guardBridge(request: Request, env: Record<string, string | undefined> = process.env): { cfg: RadiusConfig } | Response {
  let cfg: RadiusConfig;
  try {
    cfg = loadRadiusConfig(env);
  } catch (err) {
    if (err instanceof RadiusConfigError) return json(503, { ok: false, code: "radius_bridge_unavailable" });
    throw err;
  }
  if (cfg.mode === "disabled_stub") return json(503, { ok: false, code: "radius_disabled" });
  if (!cfg.bridgeToken) return json(503, { ok: false, code: "radius_bridge_not_configured" });
  const given = request.headers.get(BRIDGE_TOKEN_HEADER);
  if (!given || !timingSafeEqual(digest(given), digest(cfg.bridgeToken))) return json(401, { ok: false, code: "radius_bridge_unauthorized" });
  return { cfg };
}

async function body(request: Request): Promise<unknown | Response> {
  try {
    return await request.json();
  } catch {
    return json(400, { ok: false, code: "invalid_json" });
  }
}

export async function handleRadiusAuthorize(
  request: Request, getCtx: (cfg: RadiusConfig) => Promise<RadiusBridgeContext>, env?: Record<string, string | undefined>,
): Promise<Response> {
  const g = guardBridge(request, env);
  if (g instanceof Response) return g;
  const b = await body(request);
  if (b instanceof Response) return b;
  const ctx = await getCtx(g.cfg);
  const d = await ctx.authorizer.authorize(viewFromRestJson(b), "rest_bridge");
  return json(d.decision === "accept" ? 200 : 401, d.restReply);
}

export async function handleRadiusAccounting(
  request: Request, getCtx: (cfg: RadiusConfig) => Promise<RadiusBridgeContext>, env?: Record<string, string | undefined>,
): Promise<Response> {
  const g = guardBridge(request, env);
  if (g instanceof Response) return g;
  const b = await body(request);
  if (b instanceof Response) return b;
  const ctx = await getCtx(g.cfg);
  try {
    await ctx.worker.handle(viewFromRestJson(b), "rest_bridge");
  } catch (err) {
    console.error("[radius-bridge] accounting not recorded:", (err as Error).message);
    return json(500, { ok: false, code: "accounting_not_recorded" });
  }
  return new Response(null, { status: 204 });
}
