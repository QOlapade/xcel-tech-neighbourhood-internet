// Admin password hashing (P2-DEV-07): scrypt from node:crypto, a per-user random 16-byte salt
// and a constant-time comparison. Stored format (admin_users.password_hash):
//   scrypt$N=16384,r=8,p=1$<salt base64url>$<64-byte key base64url>
// Plaintext passwords are never stored or logged.
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

const N = 16384;
const R = 8;
const P = 1;
const KEY_LENGTH = 64;
export const MIN_ADMIN_PASSWORD_LENGTH = 12;

export function hashAdminPassword(password: string): string {
  if (password.length < MIN_ADMIN_PASSWORD_LENGTH) {
    throw new Error(`admin passwords must be at least ${MIN_ADMIN_PASSWORD_LENGTH} characters`);
  }
  const salt = randomBytes(16);
  const key = scryptSync(password, salt, KEY_LENGTH, { N, r: R, p: P });
  return `scrypt$N=${N},r=${R},p=${P}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

/** Constant-time check. Unknown / malformed hashes simply fail. */
export function verifyAdminPassword(password: string, stored: string): boolean {
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "scrypt") return false;
  const params = Object.fromEntries(parts[1].split(",").map((kv) => kv.split("=")).map(([k, v]) => [k, Number(v)]));
  if (!Number.isInteger(params.N) || !Number.isInteger(params.r) || !Number.isInteger(params.p)) return false;
  const salt = Buffer.from(parts[2], "base64url");
  const expected = Buffer.from(parts[3], "base64url");
  if (salt.length < 16 || expected.length !== KEY_LENGTH) return false;
  const actual = scryptSync(password, salt, KEY_LENGTH, { N: params.N, r: params.r, p: params.p });
  return timingSafeEqual(actual, expected);
}

/** Used for unknown e-mails so a failed login costs the same time whether or not the admin exists. */
export const DUMMY_PASSWORD_HASH = `scrypt$N=${N},r=${R},p=${P}$${Buffer.alloc(16, 7).toString("base64url")}$${Buffer.alloc(KEY_LENGTH, 0).toString("base64url")}`;
