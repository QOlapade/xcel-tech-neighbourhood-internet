// One transport-neutral view of a RADIUS request, built either from a decoded UDP packet
// (lab-server.ts) or from FreeRADIUS rlm_rest's JSON body (bridge.ts), so the authorizer and
// the accounting worker never care which path a request took.
import { normalizeMac } from "../portal/mac.ts";
import { AcctStatusType, getInt, getString, joinOctets, type RadiusPacket } from "./packet.ts";

export type AcctStatus = "start" | "stop" | "interim" | "accounting_on" | "accounting_off";

export interface RadiusRequestView {
  userName: string | null;
  /** Plain User-Password (rlm_rest sends it decoded; the lab server decodes it with the secret). */
  userPassword: string | null;
  /** Client MAC as reported by the NAS, normalised to aa:bb:cc:dd:ee:ff (null if absent / invalid). */
  callingStationMac: string | null;
  callingStationRaw: string | null;
  calledStationId: string | null;
  nasIpAddress: string | null;
  nasIdentifier: string | null;
  framedIpAddress: string | null;
  acctStatus: AcctStatus | null;
  acctSessionId: string | null;
  /** Cumulative decimal bytes (D8): Octets + 2^32 x Gigawords. */
  inputBytes: number;
  outputBytes: number;
  acctSessionTime: number | null;
  /** Event-Timestamp in epoch seconds (null if absent / unparseable). */
  eventTimestamp: number | null;
  acctDelayTime: number;
  terminateCause: string | null;
}

const STATUS_BY_NUMBER: Record<number, AcctStatus> = {
  [AcctStatusType.Start]: "start", [AcctStatusType.Stop]: "stop", [AcctStatusType.InterimUpdate]: "interim",
  [AcctStatusType.AccountingOn]: "accounting_on", [AcctStatusType.AccountingOff]: "accounting_off",
};
const STATUS_BY_NAME: Record<string, AcctStatus> = {
  start: "start", stop: "stop", "interim-update": "interim", alive: "interim", "accounting-on": "accounting_on", "accounting-off": "accounting_off",
};

/** RFC 2866 5.10 Acct-Terminate-Cause names (FreeRADIUS dictionary spelling). */
export const TERMINATE_CAUSES: Readonly<Record<number, string>> = {
  1: "User-Request", 2: "Lost-Carrier", 3: "Lost-Service", 4: "Idle-Timeout", 5: "Session-Timeout", 6: "Admin-Reset",
  7: "Admin-Reboot", 8: "Port-Error", 9: "NAS-Error", 10: "NAS-Request", 11: "NAS-Reboot", 12: "Port-Unneeded",
  13: "Port-Preempted", 14: "Port-Suspended", 15: "Service-Unavailable", 16: "Callback", 17: "User-Error", 18: "Host-Request",
};

function mac(raw: string | null): string | null {
  if (!raw) return null;
  const r = normalizeMac(raw);
  return r.ok ? r.mac : null;
}

function statusFrom(v: string | number | undefined | null): AcctStatus | null {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v === "number" || /^\d+$/.test(String(v))) return STATUS_BY_NUMBER[Number(v)] ?? null;
  return STATUS_BY_NAME[String(v).toLowerCase()] ?? null;
}

function causeFrom(v: string | number | undefined | null): string | null {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v === "number" || /^\d+$/.test(String(v))) return TERMINATE_CAUSES[Number(v)] ?? `Cause-${v}`;
  return String(v);
}

export function viewFromPacket(p: RadiusPacket, userPassword: string | null = null): RadiusRequestView {
  const callingRaw = getString(p, "Calling-Station-Id") ?? null;
  return {
    userName: getString(p, "User-Name") ?? null,
    userPassword,
    callingStationMac: mac(callingRaw),
    callingStationRaw: callingRaw,
    calledStationId: getString(p, "Called-Station-Id") ?? null,
    nasIpAddress: getString(p, "NAS-IP-Address") ?? null,
    nasIdentifier: getString(p, "NAS-Identifier") ?? null,
    framedIpAddress: getString(p, "Framed-IP-Address") ?? null,
    acctStatus: statusFrom(getInt(p, "Acct-Status-Type")),
    acctSessionId: getString(p, "Acct-Session-Id") ?? null,
    inputBytes: joinOctets(getInt(p, "Acct-Input-Octets") ?? 0, getInt(p, "Acct-Input-Gigawords") ?? 0),
    outputBytes: joinOctets(getInt(p, "Acct-Output-Octets") ?? 0, getInt(p, "Acct-Output-Gigawords") ?? 0),
    acctSessionTime: getInt(p, "Acct-Session-Time") ?? null,
    eventTimestamp: getInt(p, "Event-Timestamp") ?? null,
    acctDelayTime: getInt(p, "Acct-Delay-Time") ?? 0,
    terminateCause: causeFrom(getInt(p, "Acct-Terminate-Cause")),
  };
}

/**
 * rlm_rest `body = json` shape: { "Attr": { "type": "...", "value": [v, ...] }, ... }. A flat
 * { "Attr": v } body is accepted too (curl / tests). Only the first value is used.
 */
export function viewFromRestJson(body: unknown): RadiusRequestView {
  const obj = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const first = (name: string): string | number | null => {
    const v = obj[name];
    if (v === undefined || v === null) return null;
    if (typeof v === "object" && !Array.isArray(v)) {
      const inner = (v as { value?: unknown }).value;
      const x = Array.isArray(inner) ? inner[0] : inner;
      return typeof x === "number" || typeof x === "string" ? x : null;
    }
    if (Array.isArray(v)) return typeof v[0] === "number" || typeof v[0] === "string" ? v[0] : null;
    return typeof v === "number" || typeof v === "string" ? v : null;
  };
  const str = (n: string) => { const v = first(n); return v === null ? null : String(v); };
  const int = (n: string): number | null => {
    const v = first(n);
    if (v === null) return null;
    const x = Number(v);
    return Number.isSafeInteger(x) && x >= 0 ? x : null;
  };
  const ts = (n: string): number | null => {
    const v = first(n);
    if (v === null) return null;
    if (typeof v === "number" || /^\d+$/.test(String(v))) return Number(v);
    // FreeRADIUS prints dates in ITS local zone ("Nov 27 2026 01:28:32 UTC"). Only an explicit
    // UTC / GMT / numeric offset is trusted (run FreeRADIUS with TZ=UTC); a zone abbreviation
    // such as "WAT" is ambiguous -> null, and the worker uses server receipt time instead.
    if (!/(UTC|GMT|Z|[+-]\d{2}:?\d{2})$/.test(String(v).trim())) return null;
    const ms = Date.parse(String(v));
    return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
  };
  const callingRaw = str("Calling-Station-Id");
  return {
    userName: str("User-Name"),
    userPassword: str("User-Password"),
    callingStationMac: mac(callingRaw),
    callingStationRaw: callingRaw,
    calledStationId: str("Called-Station-Id"),
    nasIpAddress: str("NAS-IP-Address"),
    nasIdentifier: str("NAS-Identifier"),
    framedIpAddress: str("Framed-IP-Address"),
    acctStatus: statusFrom(first("Acct-Status-Type")),
    acctSessionId: str("Acct-Session-Id"),
    inputBytes: joinOctets(int("Acct-Input-Octets") ?? 0, int("Acct-Input-Gigawords") ?? 0),
    outputBytes: joinOctets(int("Acct-Output-Octets") ?? 0, int("Acct-Output-Gigawords") ?? 0),
    acctSessionTime: int("Acct-Session-Time"),
    eventTimestamp: ts("Event-Timestamp"),
    acctDelayTime: int("Acct-Delay-Time") ?? 0,
    terminateCause: causeFrom(first("Acct-Terminate-Cause")),
  };
}

/** The accounting key: NAS + client MAC + Acct-Session-Id (unique per NAS session). */
export function acctUniqueIdOf(v: RadiusRequestView): string | null {
  if (!v.acctSessionId) return null;
  const nas = v.nasIpAddress ?? v.nasIdentifier ?? "nas";
  return `${nas}|${v.callingStationMac ?? v.callingStationRaw ?? "-"}|${v.acctSessionId}`;
}
