// Process-wide AdminContext for the Next.js server: the portal's single database handle, the
// admin session secret (ADMIN_SESSION_SECRET), the MFA hook (no-op: method is an open decision)
// and the disconnect hook (zero-network stub by default; RADIUS_MODE=lab_udp -> P2-DEV-08 lab
// RFC 5176 Disconnect-Request to a loopback NAS, see src/radius/hooks.ts). On first use it creates the bootstrap admin
// from ADMIN_BOOTSTRAP_EMAIL / ADMIN_BOOTSTRAP_PASSWORD when both are set.
import { getPortalContext } from "../portal/context.ts";
import { ensureBootstrapAdmin, type AdminContext } from "./auth.ts";
import { adminDevSeedEnabled } from "./dev-seed.ts";
import { createAccessHook, createDisconnectHook } from "../radius/hooks.ts";
import type { AccessAuthorisationHook } from "../payments/access-hook.ts";
import type { DisconnectHook } from "./disconnect-hook.ts";
import { NoopMfaHook } from "./mfa-hook.ts";
import { adminSessionSecret } from "./session.ts";

const g = globalThis as typeof globalThis & { __xtAdminBootstrap?: Promise<unknown>; __xtDisconnectHook?: DisconnectHook; __xtAccessHook?: AccessAuthorisationHook };

export async function getAdminContext(): Promise<AdminContext> {
  const portal = await getPortalContext();
  g.__xtAdminBootstrap ??= ensureBootstrapAdmin(portal.db).then((r) => {
    if (r.status === "created") console.log(`[admin] bootstrap admin created for ${r.email} (from ADMIN_BOOTSTRAP_EMAIL)`);
    return r;
  }).catch((err) => {
    g.__xtAdminBootstrap = undefined;
    console.error("[admin] bootstrap admin not created:", (err as Error).message);
  });
  await g.__xtAdminBootstrap;
  return {
    db: portal.db,
    sessionSecret: () => adminSessionSecret(),
    secureCookies: process.env.NODE_ENV === "production" && process.env.ADMIN_INSECURE_COOKIES !== "1",
    mfaHook: new NoopMfaHook(),
    disconnectHook: (g.__xtDisconnectHook ??= createDisconnectHook(portal.db)),
    accessHook: (g.__xtAccessHook ??= createAccessHook(portal.db)),
    devSeed: adminDevSeedEnabled(),
  };
}
