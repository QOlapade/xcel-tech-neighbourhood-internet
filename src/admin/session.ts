// Signed admin session cookie (P2-DEV-07), fully separate from the customer portal session
// (src/portal/session.ts, cookie xt_portal_session, secret CUSTOMER_SESSION_SECRET).
//
//   cookie  xt_admin_session = <adminUserId>.<sessionId>.<expiresEpochSeconds>.<HMAC-SHA256 base64url>
//   flags   Path=/; HttpOnly; SameSite=Strict; Secure (unless ADMIN_INSECURE_COOKIES=1 for plain-http LAN tests)
//   secret  ADMIN_SESSION_SECRET (never committed). Outside NODE_ENV=production a random
//           per-process secret is used, so a dev restart signs every admin out. Under
//           production it is required and must differ from CUSTOMER_SESSION_SECRET.
//
// The signature alone is not enough: auth.ts also requires an `admin.login` audit row for the
// sessionId and NO `admin.logout` row, so logout invalidates the token server-side.
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

export const ADMIN_SESSION_COOKIE = "xt_admin_session";
export const ADMIN_SESSION_TTL_SECONDS = 8 * 60 * 60;
/** HMAC domain separation: an admin token can never verify as a customer token or vice versa. */
const DOMAIN = "xcel-admin-session-v1";

const g = globalThis as typeof globalThis & { __xtDevAdminSessionSecret?: string };

export function adminSessionSecret(env: Record<string, string | undefined> = process.env): string {
  const secret = env.ADMIN_SESSION_SECRET;
  if (secret) {
    if (secret.length < 32) throw new Error("ADMIN_SESSION_SECRET must be at least 32 characters");
    if (env.CUSTOMER_SESSION_SECRET && secret === env.CUSTOMER_SESSION_SECRET) {
      throw new Error("ADMIN_SESSION_SECRET must differ from CUSTOMER_SESSION_SECRET");
    }
    return secret;
  }
  if (env.NODE_ENV === "production") throw new Error("ADMIN_SESSION_SECRET must be set when NODE_ENV=production");
  g.__xtDevAdminSessionSecret ??= randomBytes(32).toString("hex");
  return g.__xtDevAdminSessionSecret;
}

const sign = (secret: string, payload: string) => createHmac("sha256", secret).update(`${DOMAIN}:${payload}`).digest("base64url");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface AdminTokenClaims {
  adminUserId: string;
  sessionId: string;
  expiresAt: Date;
}

export function createAdminSessionToken(adminUserId: string, secret: string, now = Date.now()): { token: string; claims: AdminTokenClaims } {
  const sessionId = randomUUID();
  const exp = Math.floor(now / 1000) + ADMIN_SESSION_TTL_SECONDS;
  const payload = `${adminUserId}.${sessionId}.${exp}`;
  return { token: `${payload}.${sign(secret, payload)}`, claims: { adminUserId, sessionId, expiresAt: new Date(exp * 1000) } };
}

/** Claims for a correctly signed, unexpired token, else null. Does NOT check revocation (auth.ts does). */
export function readAdminSessionToken(token: string | null | undefined, secret: string, now = Date.now()): AdminTokenClaims | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 4) return null;
  const [adminUserId, sessionId, exp, mac] = parts;
  const expected = Buffer.from(sign(secret, `${adminUserId}.${sessionId}.${exp}`));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  if (!UUID.test(adminUserId) || !UUID.test(sessionId) || !/^[0-9]+$/.test(exp)) return null;
  if (Number(exp) * 1000 <= now) return null;
  return { adminUserId, sessionId, expiresAt: new Date(Number(exp) * 1000) };
}

export function adminCookieHeader(token: string, secure: boolean): string {
  return `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${ADMIN_SESSION_TTL_SECONDS}${secure ? "; Secure" : ""}`;
}

export function clearAdminCookieHeader(secure: boolean): string {
  return `${ADMIN_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? "; Secure" : ""}`;
}
