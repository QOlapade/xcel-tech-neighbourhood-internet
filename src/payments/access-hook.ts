// "Authorise access" hook — the seam where RADIUS integration (P2-DEV-08) will plug in.
//
// PaymentService calls authoriseAccess() ONLY after a payment was verified on the server and
// the entitlement was credited (committed). In this build the default hook is a logged no-op:
// it writes an `access.authorise_hook_noop` audit row and returns authorised: false. It does
// NOT switch on internet access, talk to FreeRADIUS / Omada, or send CoA. It stays the default.
// P2-DEV-08 adds LabAccessHook (src/radius/hooks.ts), selected only by RADIUS_MODE=lab_udp: it
// sends an RFC 5176 CoA-Request to a LOOPBACK lab NAS for an open session (or records
// ready-for-auth). No live NAS / Omada is ever targeted from this build.
import type { Queryable } from "../db/client.ts";
import { writeAudit } from "../db/common.ts";

export interface AccessAuthorisationEvent {
  customerId: string;
  paymentId: string;
  entitlementId: string;
  reference: string;
  packageId: string | null;
  reason: "payment_verified_and_credited";
}

export type AccessAuthorisationResult =
  | { authorised: false; mode: "stub_noop"; reason: "radius_integration_not_built_p2_dev_08" }
  | { authorised: boolean; mode: "radius"; reason: string };

export interface AccessAuthorisationHook {
  authoriseAccess(event: AccessAuthorisationEvent): Promise<AccessAuthorisationResult>;
}

export const NOOP_ACCESS_RESULT = {
  authorised: false, mode: "stub_noop", reason: "radius_integration_not_built_p2_dev_08",
} as const satisfies AccessAuthorisationResult;

export class NoopLoggedAccessHook implements AccessAuthorisationHook {
  private readonly db: Queryable;
  constructor(db: Queryable) {
    this.db = db;
  }

  async authoriseAccess(event: AccessAuthorisationEvent): Promise<AccessAuthorisationResult> {
    await writeAudit(this.db, {
      actor_type: "system", action: "access.authorise_hook_noop", entity_type: "customers", entity_id: event.customerId,
      after_state: { ...event, ...NOOP_ACCESS_RESULT, note: "No network access was switched on (stub until P2-DEV-08)." },
    });
    return NOOP_ACCESS_RESULT;
  }
}
