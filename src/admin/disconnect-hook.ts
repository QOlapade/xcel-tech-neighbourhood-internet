// "Disconnect customer" hook (P2-DEV-07) — the seam for P2-DEV-08's RADIUS Dynamic
// Authorization (RFC 5176 Disconnect-Request / CoA to the NAS).
//
// The default StubDisconnectHook makes NO network call, opens no socket, sends nothing to
// FreeRADIUS or Omada, and does not change radius_sessions (nothing was actually sent, so
// marking sessions 'disconnect_requested' would be untrue). It only reports which active
// sessions a real implementation would target. The admin handler records the request in
// audit_logs (admin.customer_disconnect_requested) with this result.
//
// P2-DEV-08 adds LabDisconnectHook (src/radius/hooks.ts), used only when RADIUS_MODE=lab_udp:
// it sends a real RFC 5176 Disconnect-Request to the (loopback-only) NAS for every open
// session, records network_events ('disconnect_request_sent', 'dynauth_ack' ...) and
// radius_sessions.disconnect_result through the caller's transaction (DisconnectHookContext).
// With RADIUS_MODE unset this stub stays the default and nothing touches the network.
import type { Queryable } from "../db/client.ts";

export interface DisconnectRequest {
  customerId: string;
  adminUserId: string;
  reason: string;
  /** radius_sessions rows with status <> 'stopped' at request time. */
  activeSessionIds: string[];
  trigger: "admin_disconnect" | "customer_suspended" | "device_removed";
}

export type DisconnectResult =
  | { mode: "stub_noop"; sent: false; queuedForRadius: false; sessionsTargeted: number; note: string }
  | { mode: "radius_dynauth"; sent: boolean; queuedForRadius: boolean; sessionsTargeted: number; note: string };

/** The admin action's open transaction (customer row locked): hooks that record rows write through it. */
export interface DisconnectHookContext { tx: Queryable }

export interface DisconnectHook {
  requestDisconnect(request: DisconnectRequest, ctx?: DisconnectHookContext): Promise<DisconnectResult>;
}

export const DISCONNECT_STUB_NOTE =
  "Stub until P2-DEV-08: no RADIUS Disconnect-Request / CoA was sent and no network call was made.";

export class StubDisconnectHook implements DisconnectHook {
  readonly calls: DisconnectRequest[] = [];
  async requestDisconnect(request: DisconnectRequest): Promise<DisconnectResult> {
    this.calls.push(request);
    if (this.calls.length > 100) this.calls.shift();
    return { mode: "stub_noop", sent: false, queuedForRadius: false, sessionsTargeted: request.activeSessionIds.length, note: DISCONNECT_STUB_NOTE };
  }
}
