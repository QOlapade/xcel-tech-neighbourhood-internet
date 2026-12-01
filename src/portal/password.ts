// Customer password hashing: the same scrypt format and constant-time check as the admin
// console (src/admin/password.ts), with a customer-friendly minimum length.
//   scrypt$N=16384,r=8,p=1$<salt base64url>$<64-byte key base64url>
// Plaintext passwords are never stored or logged.
import { randomBytes, scryptSync } from "node:crypto";
import { DUMMY_PASSWORD_HASH, verifyAdminPassword } from "../admin/password.ts";

export const MIN_CUSTOMER_PASSWORD_LENGTH = 8;
export const MAX_CUSTOMER_PASSWORD_LENGTH = 200;

export function hashCustomerPassword(password: string): string {
  if (password.length < MIN_CUSTOMER_PASSWORD_LENGTH) {
    throw new Error(`passwords must be at least ${MIN_CUSTOMER_PASSWORD_LENGTH} characters`);
  }
  const salt = randomBytes(16);
  const key = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$N=16384,r=8,p=1$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

/** Constant-time check. A missing hash is compared against a dummy so timing does not leak. */
export function verifyCustomerPassword(password: string, stored: string | null): boolean {
  const ok = verifyAdminPassword(password, stored ?? DUMMY_PASSWORD_HASH);
  return stored !== null && ok;
}

export type PasswordCheck = { ok: true } | { ok: false; reason: "weak_password"; message: string };

export function checkNewPassword(password: unknown): PasswordCheck {
  if (typeof password !== "string" || password.length < MIN_CUSTOMER_PASSWORD_LENGTH) {
    return { ok: false, reason: "weak_password", message: `Use a password of at least ${MIN_CUSTOMER_PASSWORD_LENGTH} characters.` };
  }
  if (password.length > MAX_CUSTOMER_PASSWORD_LENGTH) {
    return { ok: false, reason: "weak_password", message: `Passwords can be at most ${MAX_CUSTOMER_PASSWORD_LENGTH} characters.` };
  }
  return { ok: true };
}

export type EmailCheck = { ok: true; email: string } | { ok: false; reason: "invalid_email"; message: string };

/** Trims and lower-cases; matches the customers.email CHECK constraint. */
export function normalizeEmail(raw: unknown): EmailCheck {
  const email = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return { ok: false, reason: "invalid_email", message: "Enter a valid e-mail address, like name@example.com." };
  }
  return { ok: true, email };
}

/** A readable one-time password for admin resets, e.g. "kpt7-mwq3-zc9h". */
export function generateTemporaryPassword(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = randomBytes(12);
  const chars = Array.from(bytes, (b) => alphabet[b % alphabet.length]);
  return [chars.slice(0, 4), chars.slice(4, 8), chars.slice(8, 12)].map((c) => c.join("")).join("-");
}
