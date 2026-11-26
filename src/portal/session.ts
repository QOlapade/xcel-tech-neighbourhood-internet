// Minimal signed customer session cookie for the local portal. Value:
//   <customerId>.<expiresEpochSeconds>.<base64url HMAC-SHA256>
// Secret: CUSTOMER_SESSION_SECRET (name in .env.example, never committed). Outside
// NODE_ENV=production a random per-process secret is used, so a dev-server restart simply
// signs everyone out. Under production the secret is required.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "xt_portal_session";
export const SESSION_TTL_SECONDS = 24 * 60 * 60;

const g = globalThis as typeof globalThis & { __xtDevSessionSecret?: string };

export function sessionSecret(env: Record<string, string | undefined> = process.env): string {
  if (env.CUSTOMER_SESSION_SECRET) return env.CUSTOMER_SESSION_SECRET;
  if (env.NODE_ENV === "production") {
    throw new Error("CUSTOMER_SESSION_SECRET must be set when NODE_ENV=production");
  }
  g.__xtDevSessionSecret ??= randomBytes(32).toString("hex");
  return g.__xtDevSessionSecret;
}

const sign = (secret: string, payload: string) => createHmac("sha256", secret).update(payload).digest("base64url");

export function createSessionToken(customerId: string, secret: string, now = Date.now()): string {
  const payload = `${customerId}.${Math.floor(now / 1000) + SESSION_TTL_SECONDS}`;
  return `${payload}.${sign(secret, payload)}`;
}

/** Returns the customer id for a valid, unexpired token, else null. */
export function readSessionToken(token: string | null | undefined, secret: string, now = Date.now()): string | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [customerId, exp, mac] = parts;
  const expected = Buffer.from(sign(secret, `${customerId}.${exp}`));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  if (!/^[0-9]+$/.test(exp) || Number(exp) * 1000 <= now) return null;
  if (!/^[0-9a-f-]{36}$/.test(customerId)) return null;
  return customerId;
}

export function getCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

export function sessionCookieHeader(token: string, secure: boolean): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}${secure ? "; Secure" : ""}`;
}

export function clearSessionCookieHeader(secure: boolean): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
}
