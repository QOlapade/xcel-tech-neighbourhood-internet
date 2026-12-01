// Access-Request decision (P2-DEV-08): authenticate a lab client strictly against RECORDED
// DB facts (registered_devices, customers, entitlements, trial_cycles) through the P2-DEV-05
// engine read model. Every decision writes one audit_logs row (actor_type 'radius').
//
// Identity (lab): the client MAC in Calling-Station-Id selects the registered device (Omada
// MAC-based / external-portal RADIUS sends it on every Access-Request). If User-Name is a
// provisioned radius_users.username it must belong to the SAME device. The credential
// method (radius_users.auth_method: mac_auth vs portal_token vs pap) is still 'undecided'
// in the schema; the lab does not verify User-Password, so MAC spoofing is a known gap that
// P2-DEV-14 / P2-DEV-15 must close together with D5 (MAC randomisation). See
// docs/OMADA-RADIUS-INTEGRATION.md.
//
// Live (RADIUS_MODE=omada_live, requirePortalToken): the Access-Request must also carry a valid
// one-time portal login (User-Name + User-Password minted by /portal, 0013) whose device MAC
// equals Calling-Station-Id. A known or spoofed MAC alone is never enough.
//
// Refused (Access-Reject + Reply-Message): no / invalid Calling-Station-Id, unknown device,
// removed or replaced device, suspended or closed customer, trial exhausted, payment
// required, nothing left to spend. Accepted: Session-Timeout, Acct-Interim-Interval and the
// decimal D8 octet cap / bandwidth from limits.ts. Authorisation never starts a trial or
// debits anything; the trial starts on Acct-Start through startDeviceSession.
import type { Db } from "../db/client.ts";
import { writeAudit } from "../db/common.ts";
import type { Customer, RadiusUser, RegisteredDevice } from "../db/types.ts";
import { evaluateExpiries, loadLifecyclePhase } from "../engine/engine.ts";
import { resolveEngineOptions, type EngineOptions } from "../engine/options.ts";
import { computeAccessLimits, limitAttributes, limitRestReply, type AccessLimits } from "./limits.ts";
import { attr, type RawAttribute } from "./packet.ts";
import { checkPortalLogin } from "./portal-token.ts";
import type { RadiusRequestView } from "./request-view.ts";

export type RejectReason =
  | "missing_calling_station_id"
  | "invalid_portal_login"
  | "unknown_device"
  | "device_removed"
  | "username_mismatch"
  | "account_suspended"
  | "account_closed"
  | "trial_exhausted"
  | "payment_required"
  | "no_allowance_remaining";

/** Customer-facing Reply-Message text — DRAFT / PLACEHOLDER copy until Bola's portal copy is signed off. */
export const REPLY_MESSAGES: Readonly<Record<RejectReason, string>> = {
  missing_calling_station_id: "Device not recognised. Please open the Xcel Tech portal to sign in.",
  invalid_portal_login: "Your sign-in has expired. Please sign in again on the Xcel Tech portal.",
  unknown_device: "Device not registered. Please register this device on the Xcel Tech portal.",
  device_removed: "This device was removed from your account. Please register it again on the Xcel Tech portal.",
  username_mismatch: "Device not recognised. Please open the Xcel Tech portal to sign in.",
  account_suspended: "Your account is suspended. Please contact Xcel Tech support.",
  account_closed: "Your account is closed. Please contact Xcel Tech support.",
  trial_exhausted: "Your free trial has ended. Please buy a package on the Xcel Tech portal.",
  payment_required: "Your allowance has been used. Please buy a package on the Xcel Tech portal.",
  no_allowance_remaining: "Your allowance has been used. Please buy a package on the Xcel Tech portal.",
};

export type AuthorizeDecision =
  | {
      decision: "accept";
      customerId: string;
      deviceId: string;
      limits: AccessLimits;
      replyAttributes: RawAttribute[];
      restReply: Record<string, number | string>;
    }
  | {
      decision: "reject";
      reason: RejectReason;
      replyMessage: string;
      customerId: string | null;
      deviceId: string | null;
      replyAttributes: RawAttribute[];
      restReply: Record<string, number | string>;
    };

export class RadiusAuthorizer {
  private readonly db: Db;
  private readonly interimIntervalSeconds: number;
  private readonly engineOptions: EngineOptions | undefined;
  private readonly requirePortalToken: boolean;

  constructor(opts: { db: Db; interimIntervalSeconds: number; engineOptions?: EngineOptions; requirePortalToken?: boolean }) {
    this.db = opts.db;
    this.interimIntervalSeconds = opts.interimIntervalSeconds;
    this.engineOptions = opts.engineOptions;
    this.requirePortalToken = opts.requirePortalToken === true;
  }

  async authorize(view: RadiusRequestView, via: "udp" | "rest_bridge"): Promise<AuthorizeDecision> {
    const now = resolveEngineOptions(this.engineOptions).now();
    const request = {
      via, user_name: view.userName, calling_station_id: view.callingStationRaw, nas_ip_address: view.nasIpAddress,
      nas_identifier: view.nasIdentifier, called_station_id: view.calledStationId,
    };
    const reject = async (reason: RejectReason, customerId: string | null, deviceId: string | null): Promise<AuthorizeDecision> => {
      await writeAudit(this.db, {
        actor_type: "radius", action: "radius.access_reject",
        entity_type: deviceId ? "registered_devices" : "customers", entity_id: deviceId ?? customerId,
        after_state: { ...request, reason, customer_id: customerId, reply_message: REPLY_MESSAGES[reason] },
      });
      return {
        decision: "reject", reason, replyMessage: REPLY_MESSAGES[reason], customerId, deviceId,
        replyAttributes: [attr("Reply-Message", REPLY_MESSAGES[reason])],
        restReply: { "reply:Reply-Message": REPLY_MESSAGES[reason] },
      };
    };

    if (!view.callingStationMac) return reject("missing_calling_station_id", null, null);
    if (this.requirePortalToken) {
      const t = await checkPortalLogin(this.db, {
        username: view.userName, password: view.userPassword, callingStationMac: view.callingStationMac, now,
      });
      if (!t.ok) {
        const [d] = await this.db.query<RegisteredDevice>(
          "SELECT * FROM registered_devices WHERE mac_address = $1 AND status = 'active'", [view.callingStationMac]);
        await writeAudit(this.db, {
          actor_type: "radius", action: "radius.portal_login_refused", entity_type: "registered_devices", entity_id: d?.id ?? null,
          after_state: { ...request, token_check: t.reason },
        });
        return reject("invalid_portal_login", d?.customer_id ?? null, d?.id ?? null);
      }
    }
    const devices = await this.db.query<RegisteredDevice>(
      `SELECT * FROM registered_devices WHERE mac_address = $1 ORDER BY (status = 'active') DESC, registered_at DESC`,
      [view.callingStationMac]);
    const device = devices[0];
    if (!device) return reject("unknown_device", null, null);
    if (device.status !== "active") return reject("device_removed", device.customer_id, device.id);
    if (view.userName && !this.requirePortalToken) {
      const [ru] = await this.db.query<RadiusUser>("SELECT * FROM radius_users WHERE username = $1", [view.userName]);
      if (ru && ru.device_id !== device.id) return reject("username_mismatch", device.customer_id, device.id);
    }
    const [customer] = await this.db.query<Customer>("SELECT * FROM customers WHERE id = $1", [device.customer_id]);
    if (customer.account_status === "suspended") return reject("account_suspended", customer.id, device.id);
    if (customer.account_status !== "active") return reject("account_closed", customer.id, device.id);

    // Validity first: an expired paid grant never authorises (D7: expiry earns no trial).
    await evaluateExpiries(this.db, now, { customerId: customer.id });
    const limits = await computeAccessLimits(this.db, customer.id, now, this.interimIntervalSeconds);
    if (!limits) {
      const phase = await this.db.transaction((tx) => loadLifecyclePhase(tx, customer.id));
      const reason: RejectReason = phase === "trial_exhausted" ? "trial_exhausted"
        : phase === "post_paid_trial_exhausted" ? "payment_required" : "no_allowance_remaining";
      return reject(reason, customer.id, device.id);
    }
    await writeAudit(this.db, {
      actor_type: "radius", action: "radius.access_accept", entity_type: "registered_devices", entity_id: device.id,
      after_state: { ...request, customer_id: customer.id, limits },
    });
    return {
      decision: "accept", customerId: customer.id, deviceId: device.id, limits,
      replyAttributes: limitAttributes(limits), restReply: limitRestReply(limits),
    };
  }
}
