// Process-wide PaymentContext for the Next.js server: the portal's database plus ONE payment
// service per process. Configuration is read from the environment on first use; a refused
// configuration (e.g. an sk_live_ key -> live_payments_closed) is re-thrown on every request
// and nothing is cached, so fixing the env and restarting is the only way forward.
import { getPortalContext } from "../portal/context.ts";
import { loadPaymentConfig } from "./config.ts";
import type { PaymentContext } from "./handlers.ts";
import { createPaymentProvider } from "./index.ts";
import { PaymentService } from "./service.ts";
import { createAccessHook } from "../radius/hooks.ts";

const g = globalThis as typeof globalThis & { __xtPaymentService?: PaymentService };

export async function getPaymentContext(): Promise<PaymentContext> {
  const portal = await getPortalContext();
  return {
    db: portal.db,
    sessionSecret: portal.sessionSecret,
    paymentService: () => {
      if (g.__xtPaymentService) return g.__xtPaymentService;
      const config = loadPaymentConfig();
      g.__xtPaymentService = new PaymentService({
        db: portal.db, provider: createPaymentProvider(config), callbackBaseUrl: config.callbackBaseUrl,
        // Logged no-op by default; RADIUS_MODE=lab_udp -> P2-DEV-08 lab CoA hook (loopback only).
        accessHook: createAccessHook(portal.db),
      });
      return g.__xtPaymentService;
    },
  };
}
