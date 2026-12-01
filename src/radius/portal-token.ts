// One-time portal logins (0013). The app mints a random username + password for ONE registered
// device; the guest's browser hands them to the Omada controller, which asks FreeRADIUS, which
// asks the app (bridge -> RadiusAuthorizer). In RADIUS_MODE=omada_live a valid token is required
// AND its device MAC must equal the Calling-Station-Id the NAS reports.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Queryable } from "../db/client.ts";

export const PORTAL_TOKEN_TTL_SECONDS = 10 * 60;

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

export interface PortalLogin {
  username: string;
  password: string;
  expiresAt: Date;
}

export async function mintPortalLogin(
  db: Queryable,
  input: { customerId: string; deviceId: string; clientIp?: string | null; apMac?: string | null; ssidName?: string | null; now?: Date },
): Promise<PortalLogin> {
  const now = input.now ?? new Date();
  const username = `xt-${randomBytes(8).toString("hex")}`;
  const password = randomBytes(18).toString("base64url");
  const expiresAt = new Date(now.getTime() + PORTAL_TOKEN_TTL_SECONDS * 1000);
  await db.query(
    `INSERT INTO portal_login_tokens (customer_id, device_id, username, password_hash, client_ip, ap_mac, ssid_name, expires_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [input.customerId, input.deviceId, username, sha256(password), input.clientIp ?? null, input.apMac ?? null,
      input.ssidName ? input.ssidName.slice(0, 64) : null, expiresAt, now]);
  return { username, password, expiresAt };
}

export type PortalTokenCheck =
  | { ok: true; deviceId: string; customerId: string }
  | { ok: false; reason: "missing_credentials" | "unknown_token" | "token_expired" | "wrong_password" | "mac_mismatch" };

/**
 * Valid when the username exists, is not expired, the password hash matches (constant time)
 * and the token's device MAC equals `callingStationMac`. A token may be used more than once
 * inside its 10 minutes (the controller retries); the first use is recorded.
 */
export async function checkPortalLogin(
  db: Queryable, input: { username: string | null; password: string | null; callingStationMac: string | null; now?: Date },
): Promise<PortalTokenCheck> {
  if (!input.username || !input.password || !input.callingStationMac) return { ok: false, reason: "missing_credentials" };
  const [t] = await db.query<{ id: string; customer_id: string; device_id: string; password_hash: string; expires_at: Date; mac: string }>(
    `SELECT t.id, t.customer_id, t.device_id, t.password_hash, t.expires_at, d.mac_address::text AS mac
       FROM portal_login_tokens t JOIN registered_devices d ON d.id = t.device_id
      WHERE t.username = $1`, [input.username]);
  if (!t) return { ok: false, reason: "unknown_token" };
  if (new Date(t.expires_at).getTime() <= (input.now ?? new Date()).getTime()) return { ok: false, reason: "token_expired" };
  const a = Buffer.from(sha256(input.password), "hex");
  const b = Buffer.from(t.password_hash, "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: "wrong_password" };
  if (t.mac.toLowerCase() !== input.callingStationMac.toLowerCase()) return { ok: false, reason: "mac_mismatch" };
  await db.query("UPDATE portal_login_tokens SET first_used_at = COALESCE(first_used_at, now()) WHERE id = $1", [t.id]);
  return { ok: true, deviceId: t.device_id, customerId: t.customer_id };
}
