// Session worker: RFC 2866 Accounting-Request -> the P2-DEV-05 entitlement engine (P2-DEV-08).
//
//   Start           -> startDeviceSession  (opens radius_sessions; starts the first / earned trial)
//   Interim-Update  -> recordAccountingTick (usage_records + ledger debits; time counted once per
//   Stop            -> recordAccountingTick   account across both devices, data summed, D8 bytes)
//   Accounting-On/Off (NAS reboot) -> recordSessionInterruption for every open session of that NAS
//
// Bytes: Acct-Input-Octets + Acct-Output-Octets + 2^32 x (Input-Gigawords + Output-Gigawords).
// Time: Event-Timestamp when the NAS sends one, else server receipt time - Acct-Delay-Time.
//
// Enforcement: when a tick says disconnectRequired (time / data / validity exhausted), the
// worker sends an RFC 5176 Disconnect-Request for EVERY open session of the account (both
// devices share one balance). A refused Acct-Start (clock skew, payment required, account not
// active) or a packet for an unknown session is also disconnected (fail closed: traffic that
// cannot be accounted must not continue).
//
// Clock skew (P2-DEV-05 +/- maxClockSkewSeconds, default 300 s): the engine refuses and audits
// (accounting.future_timestamp_rejected / accounting.past_start_timestamp_rejected); the worker
// adds a radius.clock_skew_alert audit row with router NTP guidance and a structured
// console.warn line. network_events cannot hold the alert: its event_type CHECK (migration
// 0009, frozen in this job) has no clock-skew type — a later migration can add one.
//
// Every outcome below is "recorded" (the caller then sends Accounting-Response). If the
// database throws, nothing is acknowledged and the NAS retransmits (RFC 2866 2).
import type { Db } from "../db/client.ts";
import { ContractError, writeAudit } from "../db/common.ts";
import type { RadiusSession, RegisteredDevice } from "../db/types.ts";
import {
  evaluateExpiries, recordAccountingTick, recordSessionInterruption, startDeviceSession, type TickResult,
} from "../engine/engine.ts";
import { phaseAllowsTraffic } from "../engine/lifecycle.ts";
import { resolveEngineOptions, type EngineOptions } from "../engine/options.ts";
import { fromEpochSeconds, toEpochSeconds } from "../engine/units.ts";
import type { DynAuthSender } from "./coa.ts";
import { loadTargetSessions, openSessionIdsOf, sendDynAuth, type DynAuthBatchResult, type DynAuthTrigger } from "./dynauth.ts";
import { acctUniqueIdOf, type RadiusRequestView } from "./request-view.ts";

export const NTP_GUIDANCE =
  "Router / AP clock is outside the +/-300 s accounting tolerance. Configure NTP on the ER605 gateway, the Omada Controller host " +
  "and every EAP (Omada: Settings > Services > NTP / time zone Africa/Lagos), confirm the NAS clock, then let the client reconnect. " +
  "Rejected packets were NOT charged and did not move the accounting watermark.";

export type AccountingOutcome =
  | { status: "session_started"; sessionId: string; duplicate: boolean; startedTrialCycle: number | null }
  | { status: "start_refused"; reason: string; disconnect: DynAuthBatchResult | null }
  | { status: "tick"; tick: TickResult; disconnect: DynAuthBatchResult | null }
  | { status: "unknown_device" | "unknown_session"; disconnect: DynAuthBatchResult | null }
  | { status: "nas_reset"; closedSessionIds: string[] }
  | { status: "ignored"; reason: string };

export interface AccountingWorkerOptions {
  db: Db;
  /** Null in disabled_stub mode: refusals are recorded but no Disconnect-Request is sent. */
  dynAuth: DynAuthSender | null;
  engineOptions?: EngineOptions;
}

export class AccountingWorker {
  private readonly db: Db;
  private readonly dynAuth: DynAuthSender | null;
  private readonly engineOptions: EngineOptions | undefined;

  constructor(opts: AccountingWorkerOptions) {
    this.db = opts.db;
    this.dynAuth = opts.dynAuth;
    this.engineOptions = opts.engineOptions;
  }

  private now(): Date { return resolveEngineOptions(this.engineOptions).now(); }

  /** Event-Timestamp, else server receipt time minus Acct-Delay-Time. */
  private eventTime(v: RadiusRequestView): Date {
    if (v.eventTimestamp !== null) return fromEpochSeconds(v.eventTimestamp);
    return fromEpochSeconds(toEpochSeconds(this.now()) - v.acctDelayTime);
  }

  async handle(v: RadiusRequestView, via: "udp" | "rest_bridge"): Promise<AccountingOutcome> {
    switch (v.acctStatus) {
      case "start": return this.onStart(v, via);
      case "interim":
      case "stop": return this.onTick(v, via);
      case "accounting_on":
      case "accounting_off": return this.onNasReset(v, via);
      default:
        await writeAudit(this.db, { actor_type: "radius", action: "radius.accounting_ignored", entity_type: "radius_sessions", entity_id: null,
          after_state: { via, reason: "unsupported_acct_status_type", acct_session_id: v.acctSessionId } });
        return { status: "ignored", reason: "unsupported_acct_status_type" };
    }
  }

  private async clockSkewAlert(kind: "future_timestamp" | "past_start_timestamp", v: RadiusRequestView, at: Date, sessionId: string | null, via: string) {
    const serverNow = this.now();
    const detail = {
      alert: kind === "future_timestamp" ? "accounting.future_timestamp_rejected" : "accounting.past_start_timestamp_rejected",
      via, acct_session_id: v.acctSessionId, calling_station_id: v.callingStationRaw, nas_ip_address: v.nasIpAddress,
      nas_identifier: v.nasIdentifier, reported_at: at.toISOString(), server_now: serverNow.toISOString(),
      skew_seconds: toEpochSeconds(at) - toEpochSeconds(serverNow),
      max_clock_skew_seconds: resolveEngineOptions(this.engineOptions).maxClockSkewSeconds,
      guidance: NTP_GUIDANCE,
    };
    await writeAudit(this.db, { actor_type: "radius", action: "radius.clock_skew_alert", entity_type: "radius_sessions", entity_id: sessionId, after_state: detail });
    console.warn(JSON.stringify({ level: "warn", component: "radius-worker", event: "radius.clock_skew_alert", ...detail }));
  }

  private async disconnectRaw(v: RadiusRequestView, customerId: string | null, trigger: DynAuthTrigger, reason: string): Promise<DynAuthBatchResult | null> {
    if (!this.dynAuth || !v.acctSessionId) return null;
    return sendDynAuth(this.db, this.dynAuth, {
      kind: "disconnect", trigger, reason, customerId: customerId ?? "unknown",
      targets: [{ sessionId: null, acctSessionId: v.acctSessionId, userName: v.userName, callingStationId: v.callingStationRaw, nasIpAddress: v.nasIpAddress }],
    });
  }

  /** Disconnect-Request for every open session of the account (both devices share one balance). */
  async disconnectCustomer(customerId: string, trigger: DynAuthTrigger, reason: string): Promise<DynAuthBatchResult | null> {
    if (!this.dynAuth) return null;
    const targets = await loadTargetSessions(this.db, await openSessionIdsOf(this.db, customerId));
    if (targets.length === 0) return null;
    return sendDynAuth(this.db, this.dynAuth, { kind: "disconnect", trigger, reason, customerId, targets });
  }

  private async onStart(v: RadiusRequestView, via: string): Promise<AccountingOutcome> {
    const acctUniqueId = acctUniqueIdOf(v);
    const [device] = v.callingStationMac
      ? await this.db.query<RegisteredDevice>("SELECT * FROM registered_devices WHERE mac_address = $1 AND status = 'active'", [v.callingStationMac])
      : [];
    if (!device || !acctUniqueId) {
      await writeAudit(this.db, { actor_type: "radius", action: "radius.accounting_unknown_device", entity_type: "registered_devices", entity_id: null,
        after_state: { via, calling_station_id: v.callingStationRaw, acct_session_id: v.acctSessionId, nas_ip_address: v.nasIpAddress } });
      return { status: "unknown_device", disconnect: await this.disconnectRaw(v, null, "accounting_refused", "acct_start_unknown_device") };
    }
    const at = this.eventTime(v);
    const res = await startDeviceSession(this.db,
      { customerId: device.customer_id, deviceId: device.id, acctSessionId: v.acctSessionId!, acctUniqueId, at }, this.engineOptions);
    if (!res.ok) {
      if (res.reason === "future_timestamp" || res.reason === "past_start_timestamp") await this.clockSkewAlert(res.reason, v, at, null, via);
      await writeAudit(this.db, { actor_type: "radius", action: "radius.accounting_start_refused", entity_type: "registered_devices", entity_id: device.id,
        after_state: { via, reason: res.reason, phase: res.phase, acct_unique_id: acctUniqueId } });
      return { status: "start_refused", reason: res.reason, disconnect: await this.disconnectRaw(v, device.customer_id, "accounting_refused", `acct_start_${res.reason}`) };
    }
    if (!res.duplicate) {
      await this.db.query(
        `UPDATE radius_sessions SET nas_ip_address = $2::inet, nas_identifier = $3, calling_station_id = $4, framed_ip_address = $5::inet
          WHERE id = $1`,
        [res.session.id, ipv4OrNull(v.nasIpAddress), v.nasIdentifier, v.callingStationRaw, ipv4OrNull(v.framedIpAddress)]);
    }
    return { status: "session_started", sessionId: res.session.id, duplicate: res.duplicate, startedTrialCycle: res.startedTrialCycle };
  }

  private async onTick(v: RadiusRequestView, via: string): Promise<AccountingOutcome> {
    const acctUniqueId = acctUniqueIdOf(v);
    const [session] = acctUniqueId
      ? await this.db.query<RadiusSession>("SELECT * FROM radius_sessions WHERE acct_unique_id = $1", [acctUniqueId]) : [];
    if (!session) {
      await writeAudit(this.db, { actor_type: "radius", action: "radius.accounting_unknown_session", entity_type: "radius_sessions", entity_id: null,
        after_state: { via, acct_status: v.acctStatus, acct_unique_id: acctUniqueId, calling_station_id: v.callingStationRaw } });
      const disconnect = v.acctStatus === "interim" ? await this.disconnectRaw(v, null, "unknown_session", "interim_for_unknown_session") : null;
      return { status: "unknown_session", disconnect };
    }
    const at = this.eventTime(v);
    let tick: TickResult;
    try {
      tick = await recordAccountingTick(this.db, {
        acctUniqueId: session.acct_unique_id, kind: v.acctStatus === "stop" ? "stop" : "interim", at,
        inputOctets: v.inputBytes, outputOctets: v.outputBytes, terminateCause: v.terminateCause ?? undefined,
      }, this.engineOptions);
    } catch (err) {
      if (err instanceof ContractError && err.code === "session_not_found") return { status: "unknown_session", disconnect: null };
      throw err;
    }
    let disconnect: DynAuthBatchResult | null = null;
    if (tick.status === "rejected_future_timestamp") {
      await this.clockSkewAlert("future_timestamp", v, at, session.id, via);
      // Fail closed: a NAS whose clock cannot be trusted cannot be accounted.
      if (!tick.sessionClosed) disconnect = await this.disconnectCustomer(session.customer_id, "accounting_refused", "future_timestamp_interim");
    } else if (tick.status === "applied" && tick.disconnectRequired) {
      disconnect = await this.disconnectCustomer(session.customer_id, "entitlement_exhausted", `phase_${tick.phase}`);
    }
    return { status: "tick", tick, disconnect };
  }

  private async onNasReset(v: RadiusRequestView, via: string): Promise<AccountingOutcome> {
    const open = await this.db.query<RadiusSession>(
      `SELECT * FROM radius_sessions WHERE status <> 'stopped'
          AND (($1::text IS NOT NULL AND host(nas_ip_address) = $1) OR ($2::text IS NOT NULL AND nas_identifier = $2))`,
      [v.nasIpAddress, v.nasIdentifier]);
    for (const s of open) await recordSessionInterruption(this.db, { acctUniqueId: s.acct_unique_id, reason: "session_interrupted" });
    await writeAudit(this.db, { actor_type: "radius", action: `radius.nas_${v.acctStatus}`, entity_type: "radius_sessions", entity_id: null,
      after_state: { via, nas_ip_address: v.nasIpAddress, nas_identifier: v.nasIdentifier, closed_session_ids: open.map((s) => s.id) } });
    return { status: "nas_reset", closedSessionIds: open.map((s) => s.id) };
  }

  /**
   * Validity sweep (run on a timer by the lab server): ends expired paid grants (D7, no
   * trial) and disconnects every account that can no longer carry traffic.
   */
  async runExpirySweep(): Promise<{ expiredCustomers: string[]; disconnects: DynAuthBatchResult[] }> {
    const outcomes = await evaluateExpiries(this.db, this.now());
    const disconnects: DynAuthBatchResult[] = [];
    for (const o of outcomes) {
      if (phaseAllowsTraffic(o.phaseAfter)) continue;
      const d = await this.disconnectCustomer(o.customerId, "validity_expired", `expired:${o.expiredGrantIds.join(",")}`);
      if (d) disconnects.push(d);
    }
    return { expiredCustomers: outcomes.map((o) => o.customerId), disconnects };
  }
}

function ipv4OrNull(v: string | null): string | null {
  return v && /^\d{1,3}(\.\d{1,3}){3}$/.test(v) ? v : null;
}
