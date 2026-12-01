// Lab-mode implementations of the P2-DEV-07 disconnect hook and the P2-DEV-06 "authorise
// access" hook (P2-DEV-08). Used ONLY when RADIUS_MODE=lab_udp (loopback-only targets);
// otherwise the factories return the existing zero-network logged no-op hooks, so the
// default build and every pre-P2-DEV-08 test stay network-free.
import type { Db } from "../db/client.ts";
import { writeAudit } from "../db/common.ts";
import {
  StubDisconnectHook, type DisconnectHook, type DisconnectHookContext, type DisconnectRequest, type DisconnectResult,
} from "../admin/disconnect-hook.ts";
import {
  NoopLoggedAccessHook, type AccessAuthorisationEvent, type AccessAuthorisationHook, type AccessAuthorisationResult,
} from "../payments/access-hook.ts";
import { resolveEngineOptions, type EngineOptions } from "../engine/options.ts";
import { DynAuthClient, type DynAuthSender } from "./coa.ts";
import { loadRadiusConfig, RadiusConfigError, type RadiusConfig } from "./config.ts";
import { loadTargetSessions, openSessionIdsOf, sendDynAuth } from "./dynauth.ts";
import { computeAccessLimits, limitAttributes } from "./limits.ts";

/** P2-DEV-07 admin disconnect / suspend / device removal -> real RFC 5176 Disconnect-Request (lab). */
export class LabDisconnectHook implements DisconnectHook {
  private readonly db: Db;
  private readonly sender: DynAuthSender;
  constructor(opts: { db: Db; sender: DynAuthSender }) {
    this.db = opts.db;
    this.sender = opts.sender;
  }

  async requestDisconnect(request: DisconnectRequest, ctx?: DisconnectHookContext): Promise<DisconnectResult> {
    const q = ctx?.tx ?? this.db;
    const targets = await loadTargetSessions(q, request.activeSessionIds);
    if (targets.length === 0) {
      return { mode: "radius_dynauth", sent: false, queuedForRadius: false, sessionsTargeted: 0,
        note: "Lab RADIUS (RFC 5176): no open radius_sessions, nothing to disconnect." };
    }
    const r = await sendDynAuth(q, this.sender, {
      kind: "disconnect", trigger: request.trigger, reason: request.reason, customerId: request.customerId,
      targets, adminUserId: request.adminUserId,
    });
    return {
      mode: "radius_dynauth", sent: r.sent > 0, queuedForRadius: false, sessionsTargeted: targets.length,
      note: `Lab RADIUS (RFC 5176) Disconnect-Request sent to the loopback NAS for ${r.sent} session(s): ack ${r.ack}, nak ${r.nak}, timeout ${r.timeout}.`,
    };
  }
}

/**
 * P2-DEV-06 "authorise access" after a verified, credited payment (lab). Open session -> RFC
 * 5176 CoA-Request with the new Session-Timeout / octet cap / bandwidth from the DB. No open
 * session -> recorded as ready: the next Access-Request is accepted from the credited
 * entitlement. The payment credit itself never depends on this hook.
 */
export class LabAccessHook implements AccessAuthorisationHook {
  private readonly db: Db;
  private readonly sender: DynAuthSender;
  private readonly interimIntervalSeconds: number;
  private readonly engineOptions: EngineOptions | undefined;
  constructor(opts: { db: Db; sender: DynAuthSender; interimIntervalSeconds: number; engineOptions?: EngineOptions }) {
    this.db = opts.db;
    this.sender = opts.sender;
    this.interimIntervalSeconds = opts.interimIntervalSeconds;
    this.engineOptions = opts.engineOptions;
  }

  async authoriseAccess(event: AccessAuthorisationEvent): Promise<AccessAuthorisationResult> {
    const now = resolveEngineOptions(this.engineOptions).now();
    const limits = await computeAccessLimits(this.db, event.customerId, now, this.interimIntervalSeconds);
    const targets = await loadTargetSessions(this.db, await openSessionIdsOf(this.db, event.customerId));
    if (!limits) {
      await writeAudit(this.db, { actor_type: "radius", action: "access.authorise_lab_no_allowance", entity_type: "customers", entity_id: event.customerId,
        after_state: { ...event, open_sessions: targets.length } });
      return { authorised: false, mode: "radius", reason: "no_usable_allowance" };
    }
    if (targets.length === 0) {
      await writeAudit(this.db, { actor_type: "radius", action: "access.authorise_lab_ready_for_auth", entity_type: "customers", entity_id: event.customerId,
        after_state: { ...event, limits, note: "No open session: the next Access-Request is accepted with these DB-derived limits." } });
      return { authorised: true, mode: "radius", reason: "ready_for_next_access_request" };
    }
    const r = await sendDynAuth(this.db, this.sender, {
      kind: "coa", trigger: "payment_credited", reason: `payment ${event.reference}`, customerId: event.customerId,
      targets, coaAttributes: limitAttributes(limits, { includeInterim: false }),
    });
    await writeAudit(this.db, { actor_type: "radius", action: "access.authorise_lab_coa", entity_type: "customers", entity_id: event.customerId,
      after_state: { ...event, limits, coa: { sent: r.sent, ack: r.ack, nak: r.nak, timeout: r.timeout } } });
    return { authorised: r.ack > 0, mode: "radius", reason: r.ack > 0 ? "coa_ack" : r.nak > 0 ? "coa_nak" : "coa_timeout" };
  }
}

export function dynAuthClientFor(cfg: RadiusConfig): DynAuthClient {
  return new DynAuthClient({
    target: { host: cfg.coaHost, port: cfg.coaPort, secret: cfg.coaSecret! }, allowPrivateLan: cfg.mode === "omada_live",
  });
}

function safeConfig(env: Record<string, string | undefined>): RadiusConfig | null {
  try {
    return loadRadiusConfig(env);
  } catch (err) {
    if (err instanceof RadiusConfigError) {
      console.error(`[radius] ${err.code}: ${err.message} — falling back to the zero-network stub hooks`);
      return null;
    }
    throw err;
  }
}

/** RADIUS_MODE=lab_udp | omada_live -> RFC 5176 Disconnect to the configured NAS; otherwise (default) the zero-network stub. */
export function createDisconnectHook(db: Db, env: Record<string, string | undefined> = process.env): DisconnectHook {
  const cfg = safeConfig(env);
  return cfg && cfg.mode !== "disabled_stub" ? new LabDisconnectHook({ db, sender: dynAuthClientFor(cfg) }) : new StubDisconnectHook();
}

/** RADIUS_MODE=lab_udp | omada_live -> CoA / ready-for-auth; otherwise (default) the P2-DEV-06 logged no-op. */
export function createAccessHook(db: Db, env: Record<string, string | undefined> = process.env): AccessAuthorisationHook {
  const cfg = safeConfig(env);
  return cfg && cfg.mode !== "disabled_stub"
    ? new LabAccessHook({ db, sender: dynAuthClientFor(cfg), interimIntervalSeconds: cfg.interimIntervalSeconds })
    : new NoopLoggedAccessHook(db);
}
