// Access limits derived ONLY from recorded DB entitlements (P2-DEV-08). Zero AI arithmetic:
// integer seconds and decimal bytes (D8: 1 GB = 1,000,000,000 bytes).
//
//   Session-Timeout   = sum over the account's usable grants (consumption order) of
//                       min(time remaining, seconds until valid_until); a grant with no time
//                       limit contributes its seconds until valid_until. A trial that will
//                       start on this connection contributes its remaining trial seconds.
//                       It is an UPPER BOUND for the NAS: the session worker's interim
//                       accounting is what actually ends a session (both devices share one
//                       balance, so the bound can be reached sooner on the account).
//   Data cap          = sum of data remaining, ONLY when every usable grant has a data limit
//                       (a time-only grant or a trial means "no octet cap" while it lasts).
//                       Sent as ChilliSpot-Max-Total-Octets + ChilliSpot-Max-Total-Gigawords
//                       (low 32 bits + multiples of 2^32; Gigawords omitted when 0).
//   Bandwidth         = the first paid grant's package_rules (bandwidth_down_kbps / _up_kbps),
//                       else the admin trial defaults (trial) or service defaults. Sent as
//                       WISPr-Bandwidth-Max-Down/Up (bit/s) and ChilliSpot-Bandwidth-Max-Down/Up (kbit/s).
//                       Whether Omada honours any of these VSAs is UNPROVEN until P2-DEV-14.
import type { Db } from "../db/client.ts";
import { TRIAL_ALLOWANCE_SECONDS } from "../db/entitlements.ts";
import { getAccountBalance, type AccountBalance } from "../engine/engine.ts";
import { connectOutcome, type LifecyclePhase } from "../engine/lifecycle.ts";
import { toEpochSeconds } from "../engine/units.ts";
import { getBandwidthSettings } from "../admin/settings.ts";
import { attr, splitOctets, type RawAttribute } from "./packet.ts";

export const U32_MAX = 0xffff_ffff;

export interface AccessLimits {
  phase: LifecyclePhase;
  basis: "paid" | "trial_active" | "trial_starts_on_connect";
  sessionTimeoutSeconds: number;
  interimIntervalSeconds: number;
  /** Decimal bytes, or null for "no octet cap". */
  dataCapBytes: number | null;
  bandwidth: { downKbps: number | null; upKbps: number | null; source: string } | null;
}

export function grantTimeCapacity(g: AccountBalance["grants"][number], nowSec: number): number {
  const untilExpiry = g.validUntil === null ? Number.POSITIVE_INFINITY : Math.max(0, g.validUntil - nowSec);
  return Math.min(g.timeRemaining ?? Number.POSITIVE_INFINITY, untilExpiry);
}

/**
 * Limits for a new or running session, or null when the account cannot carry traffic
 * (callers turn null into Access-Reject / no CoA). Expiry must already have been swept.
 */
export async function computeAccessLimits(
  db: Db, customerId: string, now: Date, interimIntervalSeconds: number,
): Promise<AccessLimits | null> {
  const balance = await getAccountBalance(db, customerId, now);
  const outcome = connectOutcome(balance.phase);
  if (outcome === "payment_required") return null;
  const nowSec = toEpochSeconds(now);
  let seconds: number;
  let dataCap: number | null;
  let basis: AccessLimits["basis"];
  if (outcome === "starts_trial") {
    seconds = balance.openTrial?.remainingSeconds ?? TRIAL_ALLOWANCE_SECONDS;
    dataCap = null;
    basis = "trial_starts_on_connect";
  } else {
    const usable = balance.grants.filter((g) => grantTimeCapacity(g, nowSec) > 0 && (g.dataRemaining === null || g.dataRemaining > 0));
    seconds = usable.reduce((s, g) => s + grantTimeCapacity(g, nowSec), 0);
    dataCap = usable.length > 0 && usable.every((g) => g.dataRemaining !== null)
      ? usable.reduce((s, g) => s + (g.dataRemaining ?? 0), 0) : null;
    basis = usable.some((g) => g.source === "paid") ? "paid" : "trial_active";
  }
  if (!(seconds > 0)) return null;
  const sessionTimeoutSeconds = Math.min(U32_MAX, Number.isFinite(seconds) ? seconds : U32_MAX);

  const bw = await getBandwidthSettings(db);
  const firstPaid = balance.grants.find((g) => g.source === "paid" && g.packageId);
  const pkg = firstPaid ? bw.packages.find((p) => p.packageId === firstPaid.packageId) : undefined;
  let bandwidth: AccessLimits["bandwidth"] = null;
  if (basis === "paid" && pkg && (pkg.downloadKbps !== null || pkg.uploadKbps !== null)) {
    bandwidth = { downKbps: pkg.downloadKbps, upKbps: pkg.uploadKbps, source: `package_rules:${pkg.code}` };
  } else if (basis !== "paid" && (bw.defaults.trialDownloadKbps !== null || bw.defaults.trialUploadKbps !== null)) {
    bandwidth = { downKbps: bw.defaults.trialDownloadKbps, upKbps: bw.defaults.trialUploadKbps, source: "admin_trial_defaults" };
  } else if (bw.defaults.defaultDownloadKbps !== null || bw.defaults.defaultUploadKbps !== null) {
    bandwidth = { downKbps: bw.defaults.defaultDownloadKbps, upKbps: bw.defaults.defaultUploadKbps, source: "admin_service_defaults" };
  }
  return { phase: balance.phase, basis, sessionTimeoutSeconds, interimIntervalSeconds, dataCapBytes: dataCap, bandwidth };
}

/** The RADIUS reply attributes for `limits` (Access-Accept or CoA-Request). */
export function limitAttributes(limits: AccessLimits, opts: { includeInterim?: boolean } = {}): RawAttribute[] {
  const out: RawAttribute[] = [attr("Session-Timeout", limits.sessionTimeoutSeconds)];
  if (opts.includeInterim !== false) out.push(attr("Acct-Interim-Interval", limits.interimIntervalSeconds));
  if (limits.dataCapBytes !== null) {
    const { octets, gigawords } = splitOctets(limits.dataCapBytes);
    out.push(attr("ChilliSpot-Max-Total-Octets", octets));
    if (gigawords > 0) out.push(attr("ChilliSpot-Max-Total-Gigawords", gigawords)); // absent = 0
  }
  if (limits.bandwidth) {
    const { downKbps, upKbps } = limits.bandwidth;
    if (downKbps !== null) out.push(attr("WISPr-Bandwidth-Max-Down", Math.min(U32_MAX, downKbps * 1000)), attr("ChilliSpot-Bandwidth-Max-Down", downKbps));
    if (upKbps !== null) out.push(attr("WISPr-Bandwidth-Max-Up", Math.min(U32_MAX, upKbps * 1000)), attr("ChilliSpot-Bandwidth-Max-Up", upKbps));
  }
  return out;
}

/** The same limits as an rlm_rest JSON reply ({ "reply:Attr": value }). */
export function limitRestReply(limits: AccessLimits): Record<string, number> {
  const out: Record<string, number> = {
    "reply:Session-Timeout": limits.sessionTimeoutSeconds,
    "reply:Acct-Interim-Interval": limits.interimIntervalSeconds,
  };
  if (limits.dataCapBytes !== null) {
    const { octets, gigawords } = splitOctets(limits.dataCapBytes);
    out["reply:ChilliSpot-Max-Total-Octets"] = octets;
    if (gigawords > 0) out["reply:ChilliSpot-Max-Total-Gigawords"] = gigawords;
  }
  if (limits.bandwidth?.downKbps != null) {
    out["reply:WISPr-Bandwidth-Max-Down"] = Math.min(U32_MAX, limits.bandwidth.downKbps * 1000);
    out["reply:ChilliSpot-Bandwidth-Max-Down"] = limits.bandwidth.downKbps;
  }
  if (limits.bandwidth?.upKbps != null) {
    out["reply:WISPr-Bandwidth-Max-Up"] = Math.min(U32_MAX, limits.bandwidth.upKbps * 1000);
    out["reply:ChilliSpot-Bandwidth-Max-Up"] = limits.bandwidth.upKbps;
  }
  return out;
}
