// RADIUS configuration (P2-DEV-08). Read from the environment; every value is blank in
// .env.example and nothing here is ever sent to the browser.
//
//   RADIUS_MODE                          blank / disabled_stub (default) -> no RADIUS network I/O at all:
//                                        the P2-DEV-06 / P2-DEV-07 logged no-op hooks stay in place and
//                                        the internal bridge answers 503.
//                                        lab_udp -> the LOOPBACK-ONLY lab: real RFC 2865/2866/5176 UDP.
//                                        Anything else fails closed (radius_mode_not_supported): a live
//                                        Omada / NAS mode is P2-DEV-14 work and needs its own review.
//   RADIUS_SHARED_SECRET                 NAS <-> RADIUS secret (auth 1812 / acct 1813 in deployment).
//   RADIUS_COA_SECRET                    RFC 5176 Dynamic Authorization secret (3799/udp on the NAS).
//                                        Blank -> RADIUS_SHARED_SECRET.
//   RADIUS_COA_HOST / RADIUS_COA_PORT    Where Disconnect / CoA requests go. Lab: loopback only.
//                                        RADIUS_DYNAUTH_PORT is accepted as a legacy alias for the port.
//   RADIUS_ACCT_INTERIM_INTERVAL_SECONDS Acct-Interim-Interval returned in Access-Accept (default 60, 30..3600).
//   RADIUS_BRIDGE_TOKEN                  Shared header token for /api/internal/radius/* (FreeRADIUS rlm_rest).
//   RADIUS_AUTH_PORT / RADIUS_ACCT_PORT  Lab UDP server ports (default 18120 / 18130 on 127.0.0.1).
//
// In lab_udp mode every host (bind address and CoA target) must be a loopback address
// (127.0.0.0/8 or ::1). There is deliberately NO override in this build: pointing the worker at
// a real NAS or Omada Controller is P2-DEV-14, behind Quadri's gate and SWE review.
import { isIP } from "node:net";

export type RadiusMode = "disabled_stub" | "lab_udp" | "omada_live";

export interface RadiusConfig {
  mode: RadiusMode;
  sharedSecret: string | null;
  coaSecret: string | null;
  coaHost: string;
  coaPort: number;
  authHost: string;
  authPort: number;
  acctPort: number;
  interimIntervalSeconds: number;
  bridgeToken: string | null;
}

export class RadiusConfigError extends Error {
  readonly code: "radius_mode_not_supported" | "radius_secret_missing" | "radius_non_loopback_refused" | "radius_non_private_refused" | "radius_invalid_value";
  constructor(code: RadiusConfigError["code"], message: string) {
    super(message);
    this.name = "RadiusConfigError";
    this.code = code;
  }
}

export const DEFAULT_INTERIM_INTERVAL_SECONDS = 60;
export const MIN_SECRET_LENGTH = 16;

export function isLoopback(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
  if (isIP(h) === 4) return h.split(".")[0] === "127";
  if (h.startsWith("::ffff:")) return isLoopback(h.slice(7));
  return false;
}

/** Throws unless `host` is a loopback IP literal (names such as "localhost" are not resolved). */
export function assertLoopback(host: string, what: string): void {
  if (!isLoopback(host)) {
    throw new RadiusConfigError("radius_non_loopback_refused",
      `${what} ${host} is not a loopback address; the P2-DEV-08 lab only talks to 127.0.0.1 / ::1 (live NAS targets are P2-DEV-14)`);
  }
}

/** RFC 1918 private IPv4 literal (10/8, 172.16/12, 192.168/16) or loopback. Names are not resolved. */
export function isPrivateLanAddress(host: string): boolean {
  if (isLoopback(host)) return true;
  if (isIP(host) !== 4) return false;
  const [a, b] = host.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function port(env: Record<string, string | undefined>, names: string[], fallback: number): number {
  for (const n of names) {
    const v = env[n];
    if (v === undefined || v === "") continue;
    const p = Number(v);
    if (!Number.isInteger(p) || p < 1 || p > 65535) throw new RadiusConfigError("radius_invalid_value", `${n} must be a UDP port`);
    return p;
  }
  return fallback;
}

export function loadRadiusConfig(env: Record<string, string | undefined> = process.env): RadiusConfig {
  const raw = (env.RADIUS_MODE ?? "").trim();
  const mode: RadiusMode | null = raw === "" || raw === "disabled_stub" ? "disabled_stub"
    : raw === "lab_udp" ? "lab_udp" : raw === "omada_live" ? "omada_live" : null;
  if (!mode) {
    throw new RadiusConfigError("radius_mode_not_supported",
      `RADIUS_MODE=${raw} is not supported; use disabled_stub (default), lab_udp or omada_live`);
  }
  const interimRaw = env.RADIUS_ACCT_INTERIM_INTERVAL_SECONDS;
  const interim = interimRaw ? Number(interimRaw) : DEFAULT_INTERIM_INTERVAL_SECONDS;
  if (!Number.isInteger(interim) || interim < 30 || interim > 3600) {
    throw new RadiusConfigError("radius_invalid_value", "RADIUS_ACCT_INTERIM_INTERVAL_SECONDS must be a whole number 30..3600");
  }
  const sharedSecret = env.RADIUS_SHARED_SECRET || null;
  const coaSecret = env.RADIUS_COA_SECRET || sharedSecret;
  const cfg: RadiusConfig = {
    mode,
    sharedSecret,
    coaSecret,
    coaHost: env.RADIUS_COA_HOST || "127.0.0.1",
    coaPort: port(env, ["RADIUS_COA_PORT", "RADIUS_DYNAUTH_PORT"], 3799),
    authHost: env.RADIUS_BIND_HOST || "127.0.0.1",
    authPort: port(env, ["RADIUS_AUTH_PORT"], 18120),
    acctPort: port(env, ["RADIUS_ACCT_PORT"], 18130),
    interimIntervalSeconds: interim,
    bridgeToken: env.RADIUS_BRIDGE_TOKEN || null,
  };
  if (mode === "lab_udp") {
    for (const [n, v] of [["RADIUS_SHARED_SECRET", sharedSecret], ["RADIUS_COA_SECRET", coaSecret]] as const) {
      if (!v || v.length < MIN_SECRET_LENGTH) {
        throw new RadiusConfigError("radius_secret_missing", `${n} must be set (>= ${MIN_SECRET_LENGTH} characters) for RADIUS_MODE=lab_udp`);
      }
    }
    assertLoopback(cfg.coaHost, "RADIUS_COA_HOST");
    assertLoopback(cfg.authHost, "RADIUS_BIND_HOST");
  }
  if (mode === "omada_live") {
    // Live: FreeRADIUS owns 1812/1813; the app only answers the loopback rlm_rest bridge and
    // sends RFC 5176 Disconnect / CoA to the Omada NAS on the PRIVATE LAN. Public targets are refused.
    for (const [n, v] of [["RADIUS_SHARED_SECRET", sharedSecret], ["RADIUS_COA_SECRET", coaSecret], ["RADIUS_BRIDGE_TOKEN", cfg.bridgeToken]] as const) {
      if (!v || v.length < MIN_SECRET_LENGTH) {
        throw new RadiusConfigError("radius_secret_missing", `${n} must be set (>= ${MIN_SECRET_LENGTH} characters) for RADIUS_MODE=omada_live`);
      }
    }
    if (!env.RADIUS_COA_HOST) throw new RadiusConfigError("radius_invalid_value", "RADIUS_COA_HOST (the Omada NAS address) is required for RADIUS_MODE=omada_live");
    if (!isPrivateLanAddress(cfg.coaHost)) {
      throw new RadiusConfigError("radius_non_private_refused", `RADIUS_COA_HOST ${cfg.coaHost} must be a private LAN IPv4 address (10/8, 172.16/12, 192.168/16)`);
    }
  }
  return cfg;
}
