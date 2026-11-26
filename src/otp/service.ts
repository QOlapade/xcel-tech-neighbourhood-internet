// DB-backed OTP issue / verify against phone_verifications (P2-DEV-02 schema).
//
//  * Codes: 6 random digits (crypto.randomInt). Only a salted SHA-256 hash is stored
//    (salt = the phone_verifications row id); comparison is constant-time.
//  * Defaults (open for Quadri to revise, docs/PORTAL-P2-DEV-03.md section 4):
//      expiry 10 minutes, 5 wrong attempts then the code is 'failed',
//      30 s cooldown before another code can be requested for the same number.
//  * Requesting a new code expires any earlier pending code for that number.
//  * A correct code marks the row 'verified' and creates the customer account for that
//    number, or signs in to the existing one: customers.phone_e164 is UNIQUE, so there is
//    exactly one account per verified mobile number and one number per account.
import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import type { Db } from "../db/client.ts";
import type { Customer, PhoneVerification } from "../db/types.ts";
import type { OtpProvider } from "./provider.ts";

export interface OtpPolicy {
  codeLength: number;
  ttlSeconds: number;
  maxAttempts: number;
  resendCooldownSeconds: number;
}

export const DEFAULT_OTP_POLICY: OtpPolicy = {
  codeLength: 6,
  ttlSeconds: 600,
  maxAttempts: 5,
  resendCooldownSeconds: 30,
};

export function hashOtp(verificationId: string, code: string): string {
  return createHash("sha256").update(`${verificationId}:${code}`).digest("hex");
}

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && timingSafeEqual(x, y);
}

export function generateOtpCode(length = DEFAULT_OTP_POLICY.codeLength): string {
  return String(randomInt(0, 10 ** length)).padStart(length, "0");
}

export type RequestOtpResult =
  | {
    ok: true;
    verificationId: string;
    phoneE164: string;
    expiresAt: Date;
    provider: string;
    isDevStub: boolean;
    devStubCode?: string;
    existingAccount: boolean;
  }
  | { ok: false; reason: "resend_cooldown"; retryAfterSeconds: number };

export async function requestOtp(
  db: Db,
  provider: OtpProvider,
  phoneE164: string,
  policy: OtpPolicy = DEFAULT_OTP_POLICY,
  generate: (length: number) => string = generateOtpCode,
): Promise<RequestOtpResult> {
  const code = generate(policy.codeLength);
  const issued = await db.transaction(async (tx) => {
    const [recent] = await tx.query<{ wait: number }>(
      `SELECT ceil(extract(epoch FROM (created_at + make_interval(secs => $2)) - now()))::int AS wait
         FROM phone_verifications
        WHERE phone_e164 = $1 AND status = 'pending' AND created_at > now() - make_interval(secs => $2)
        ORDER BY created_at DESC LIMIT 1`, [phoneE164, policy.resendCooldownSeconds]);
    if (recent) return { cooldown: Math.max(1, recent.wait) } as const;

    await tx.query(
      "UPDATE phone_verifications SET status = 'expired' WHERE phone_e164 = $1 AND status = 'pending'", [phoneE164]);
    const [customer] = await tx.query<Pick<Customer, "id">>(
      "SELECT id FROM customers WHERE phone_e164 = $1", [phoneE164]);
    // Insert with a temporary hash, then hash with the row id as salt.
    const [row] = await tx.query<PhoneVerification>(
      `INSERT INTO phone_verifications (customer_id, phone_e164, code_hash, provider, expires_at)
       VALUES ($1, $2, 'pending-hash', $3, now() + make_interval(secs => $4)) RETURNING *`,
      [customer?.id ?? null, phoneE164, provider.name, policy.ttlSeconds]);
    await tx.query("UPDATE phone_verifications SET code_hash = $2 WHERE id = $1", [row.id, hashOtp(row.id, code)]);
    return { row, existingAccount: Boolean(customer) } as const;
  });
  if ("cooldown" in issued) return { ok: false, reason: "resend_cooldown", retryAfterSeconds: issued.cooldown! };

  const { row } = issued;
  let receipt;
  try {
    receipt = await provider.sendOtp({ phoneE164, code, expiresAt: row.expires_at, verificationId: row.id });
  } catch (err) {
    await db.query("UPDATE phone_verifications SET status = 'failed' WHERE id = $1", [row.id]);
    throw err;
  }
  return {
    ok: true,
    verificationId: row.id,
    phoneE164,
    expiresAt: row.expires_at,
    provider: receipt.provider,
    isDevStub: provider.isDevStub,
    existingAccount: issued.existingAccount,
    ...(receipt.devStubCode ? { devStubCode: receipt.devStubCode } : {}),
  };
}

export type VerifyOtpResult =
  | { ok: true; customer: Customer; newAccount: boolean }
  | { ok: false; reason: "no_pending_code" | "code_expired" | "too_many_attempts" | "account_unavailable" }
  | { ok: false; reason: "invalid_code"; attemptsRemaining: number };

export function verifyOtp(
  db: Db,
  phoneE164: string,
  code: string,
  policy: OtpPolicy = DEFAULT_OTP_POLICY,
): Promise<VerifyOtpResult> {
  return db.transaction(async (tx): Promise<VerifyOtpResult> => {
    const [v] = await tx.query<PhoneVerification & { is_expired: boolean }>(
      `SELECT *, expires_at <= now() AS is_expired FROM phone_verifications
        WHERE phone_e164 = $1 AND status = 'pending'
        ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [phoneE164]);
    if (!v) return { ok: false, reason: "no_pending_code" };
    if (v.is_expired) {
      await tx.query("UPDATE phone_verifications SET status = 'expired' WHERE id = $1", [v.id]);
      return { ok: false, reason: "code_expired" };
    }
    if (v.attempt_count >= policy.maxAttempts) {
      await tx.query("UPDATE phone_verifications SET status = 'failed' WHERE id = $1", [v.id]);
      return { ok: false, reason: "too_many_attempts" };
    }
    const wellFormed = new RegExp(`^[0-9]{${policy.codeLength}}$`).test(code);
    if (!wellFormed || !sameHash(v.code_hash, hashOtp(v.id, code))) {
      const attempts = v.attempt_count + 1;
      const exhausted = attempts >= policy.maxAttempts;
      await tx.query("UPDATE phone_verifications SET attempt_count = $2, status = $3 WHERE id = $1",
        [v.id, attempts, exhausted ? "failed" : "pending"]);
      return exhausted
        ? { ok: false, reason: "too_many_attempts" }
        : { ok: false, reason: "invalid_code", attemptsRemaining: policy.maxAttempts - attempts };
    }

    let [customer] = await tx.query<Customer>(
      "SELECT * FROM customers WHERE phone_e164 = $1 FOR UPDATE", [phoneE164]);
    const newAccount = !customer;
    if (customer && customer.account_status !== "active") {
      // Code is consumed either way so it cannot be replayed.
      await tx.query("UPDATE phone_verifications SET status = 'failed' WHERE id = $1", [v.id]);
      return { ok: false, reason: "account_unavailable" };
    }
    if (!customer) {
      [customer] = await tx.query<Customer>(
        "INSERT INTO customers (phone_e164, phone_verified_at) VALUES ($1, now()) RETURNING *", [phoneE164]);
    } else if (!customer.phone_verified_at) {
      [customer] = await tx.query<Customer>(
        "UPDATE customers SET phone_verified_at = now() WHERE id = $1 RETURNING *", [customer.id]);
    }
    await tx.query(
      `UPDATE phone_verifications SET status = 'verified', verified_at = now(), customer_id = $2,
              attempt_count = attempt_count + 1 WHERE id = $1`, [v.id, customer.id]);
    await tx.query(
      `INSERT INTO audit_logs (actor_type, action, entity_type, entity_id, after_state)
       VALUES ('customer', $1, 'customer', $2, $3)`,
      [newAccount ? "portal.account_created" : "portal.signed_in", customer.id,
        { phone_verification_id: v.id, provider: v.provider }]);
    return { ok: true, customer, newAccount };
  });
}
