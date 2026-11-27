// MFA follow-up hook for the private admin login (P2-DEV-07).
//
// OPEN DECISION FOR QUADRI: the MFA method (e.g. TOTP app or WebAuthn security key, which the
// admin_users.mfa_method column already allows) has NOT been chosen. No provider is guessed
// here and no MFA is enforced yet. auth.ts calls this hook after a correct password and before
// a session is issued, so the chosen method plugs in by implementing AdminMfaHook and passing
// it in AdminContext.mfaHook, with no change to the login flow.
//
// Until then the admin console shows "MFA NOT YET ENABLED" and the deployment rule stands:
// the admin console must stay on a private management path only (see docs/VERIFICATION-P2-DEV-07.md).
import type { AdminUser } from "./types.ts";

export type MfaCheckResult =
  /** No MFA method decided yet: login proceeds with a visible "MFA pending decision" flag. */
  | { status: "not_configured"; required: false; note: string }
  /** A real method is configured and the second factor was verified. */
  | { status: "verified"; required: true; method: string }
  /** A real method is configured and a (valid) second factor is still needed. */
  | { status: "challenge_required"; required: true; method: string };

export interface AdminMfaHook {
  /** Called after the password matched. `code` is whatever second factor the client sent (unused by the no-op). */
  check(admin: AdminUser, input: { code?: string | null }): Promise<MfaCheckResult>;
}

export const MFA_OPEN_DECISION_NOTE =
  "MFA method is an open decision for Quadri (TOTP or WebAuthn are allowed by the schema; no provider chosen). MFA is not enforced yet.";

export class NoopMfaHook implements AdminMfaHook {
  async check(): Promise<MfaCheckResult> {
    return { status: "not_configured", required: false, note: MFA_OPEN_DECISION_NOTE };
  }
}
