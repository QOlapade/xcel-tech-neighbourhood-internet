// RFC 5176 Dynamic Authorization with a recorded trail (P2-DEV-08). Every request sent and
// every answer is written to network_events (append-only):
//   disconnect_request_sent / coa_request_sent  -> then dynauth_ack / dynauth_nak / dynauth_timeout
// and one audit_logs row (actor_type 'radius') summarises the batch. A Disconnect marks the
// radius_sessions row 'disconnect_requested' with disconnect_result = ack / nak / timeout
// (never 'stopped': the session closes when the NAS's Acct-Stop is accounted, or through
// recordSessionInterruption). Outcomes are recorded, never assumed.
//
// `q` may be the caller's open transaction (the admin disconnect hook runs inside the admin
// action's transaction, customer row locked) or the database handle.
import type { Queryable } from "../db/client.ts";
import { writeAudit } from "../db/common.ts";
import type { RadiusSession } from "../db/types.ts";
import type { DynAuthKind, DynAuthOutcome, DynAuthSender } from "./coa.ts";
import { attr, describeAttributes, type RawAttribute } from "./packet.ts";

export type DynAuthTrigger =
  | "entitlement_exhausted"
  | "validity_expired"
  | "admin_disconnect"
  | "customer_suspended"
  | "device_removed"
  | "payment_credited"
  | "accounting_refused"
  | "unknown_session";

export interface DynAuthTargetSession {
  /** radius_sessions.id, or null for a NAS session that was never recorded (refused Acct-Start). */
  sessionId: string | null;
  acctSessionId: string;
  userName: string | null;
  callingStationId: string | null;
  nasIpAddress: string | null;
}

export interface DynAuthBatchResult {
  kind: DynAuthKind;
  trigger: DynAuthTrigger;
  sent: number;
  ack: number;
  nak: number;
  timeout: number;
  outcomes: (DynAuthOutcome & { sessionId: string | null; acctSessionId: string })[];
}

/** Loads the identifiers a NAS needs to find each session (RFC 5176 3: session identification). */
export async function loadTargetSessions(q: Queryable, sessionIds: readonly string[]): Promise<DynAuthTargetSession[]> {
  if (sessionIds.length === 0) return [];
  const rows = await q.query<RadiusSession & { username: string | null }>(
    `SELECT s.*, u.username FROM radius_sessions s LEFT JOIN radius_users u ON u.id = s.radius_user_id
      WHERE s.id = ANY($1::uuid[]) AND s.status <> 'stopped' ORDER BY s.started_at, s.id`, [sessionIds]);
  return rows.map((s) => ({
    sessionId: s.id, acctSessionId: s.acct_session_id, userName: s.username,
    callingStationId: s.calling_station_id, nasIpAddress: s.nas_ip_address,
  }));
}

export async function openSessionIdsOf(q: Queryable, customerId: string): Promise<string[]> {
  const rows = await q.query<{ id: string }>(
    "SELECT id FROM radius_sessions WHERE customer_id = $1 AND status <> 'stopped' ORDER BY started_at, id", [customerId]);
  return rows.map((r) => r.id);
}

/**
 * Session identification (RFC 5176 3): Acct-Session-Id + Calling-Station-Id + NAS-IP-Address.
 * User-Name is deliberately NOT sent: radius_sessions does not store the User-Name the NAS
 * used, and a mismatching one can make a NAS answer NAK (Session-Context-Not-Found).
 */
function identification(t: DynAuthTargetSession): RawAttribute[] {
  const out: RawAttribute[] = [attr("Acct-Session-Id", t.acctSessionId)];
  if (t.callingStationId) out.push(attr("Calling-Station-Id", t.callingStationId));
  if (t.nasIpAddress && /^\d+\.\d+\.\d+\.\d+$/.test(t.nasIpAddress)) out.push(attr("NAS-IP-Address", t.nasIpAddress));
  return out;
}

const RESULT_EVENT = { ack: "dynauth_ack", nak: "dynauth_nak", timeout: "dynauth_timeout" } as const;

export async function sendDynAuth(
  q: Queryable,
  sender: DynAuthSender,
  input: {
    kind: DynAuthKind;
    trigger: DynAuthTrigger;
    customerId: string;
    targets: DynAuthTargetSession[];
    /** CoA only: the new authorisation (Session-Timeout, octet cap, bandwidth). */
    coaAttributes?: RawAttribute[];
    reason: string;
    adminUserId?: string | null;
  },
): Promise<DynAuthBatchResult> {
  const result: DynAuthBatchResult = { kind: input.kind, trigger: input.trigger, sent: 0, ack: 0, nak: 0, timeout: 0, outcomes: [] };
  for (const t of input.targets) {
    const attrs = [...identification(t), ...(input.kind === "coa" ? input.coaAttributes ?? [] : [])];
    await q.query(
      `INSERT INTO network_events (event_type, radius_session_id, details) VALUES ($1, $2, $3)`,
      [input.kind === "disconnect" ? "disconnect_request_sent" : "coa_request_sent", t.sessionId,
        { trigger: input.trigger, reason: input.reason, customer_id: input.customerId, acct_session_id: t.acctSessionId,
          attributes: describeAttributes({ attributes: attrs }), lab: true }]);
    const outcome = await sender.send(input.kind, attrs);
    result.sent += 1;
    result[outcome.result] += 1;
    result.outcomes.push({ ...outcome, sessionId: t.sessionId, acctSessionId: t.acctSessionId });
    await q.query(
      `INSERT INTO network_events (event_type, radius_session_id, details) VALUES ($1, $2, $3)`,
      [RESULT_EVENT[outcome.result], t.sessionId,
        { kind: input.kind, trigger: input.trigger, customer_id: input.customerId, acct_session_id: t.acctSessionId,
          identifier: outcome.identifier, attempts: outcome.attempts, error_cause: outcome.errorCause, target: outcome.target, lab: true }]);
    if (input.kind === "disconnect" && t.sessionId) {
      await q.query(
        `UPDATE radius_sessions SET status = CASE WHEN status = 'stopped' THEN status ELSE 'disconnect_requested' END,
                disconnect_result = $2 WHERE id = $1`, [t.sessionId, outcome.result]);
    }
  }
  await writeAudit(q, {
    actor_type: "radius", action: input.kind === "disconnect" ? "radius.disconnect_request" : "radius.coa_request",
    entity_type: "customers", entity_id: input.customerId,
    after_state: {
      trigger: input.trigger, reason: input.reason, admin_user_id: input.adminUserId ?? null,
      sent: result.sent, ack: result.ack, nak: result.nak, timeout: result.timeout,
      sessions: result.outcomes.map((o) => ({ session_id: o.sessionId, acct_session_id: o.acctSessionId, result: o.result, error_cause: o.errorCause })),
    },
  });
  return result;
}
