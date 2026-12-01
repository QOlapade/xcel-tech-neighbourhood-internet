// Process-wide RADIUS bridge context for the Next.js server (P2-DEV-08): the portal's single
// database, the authorizer and the session worker. Created only after guardBridge passed,
// i.e. only when RADIUS_MODE is lab_udp or omada_live and RADIUS_BRIDGE_TOKEN is set.
import { getPortalContext } from "../portal/context.ts";
import { AccountingWorker } from "./accounting.ts";
import { RadiusAuthorizer } from "./authorizer.ts";
import type { RadiusBridgeContext } from "./bridge.ts";
import type { RadiusConfig } from "./config.ts";
import { dynAuthClientFor } from "./hooks.ts";

const g = globalThis as typeof globalThis & { __xtRadiusBridge?: RadiusBridgeContext };

export async function getRadiusBridgeContext(cfg: RadiusConfig): Promise<RadiusBridgeContext> {
  if (g.__xtRadiusBridge) return g.__xtRadiusBridge;
  const { db } = await getPortalContext();
  g.__xtRadiusBridge = {
    authorizer: new RadiusAuthorizer({
      db, interimIntervalSeconds: cfg.interimIntervalSeconds, requirePortalToken: cfg.mode === "omada_live",
    }),
    worker: new AccountingWorker({ db, dynAuth: dynAuthClientFor(cfg) }),
  };
  return g.__xtRadiusBridge;
}
