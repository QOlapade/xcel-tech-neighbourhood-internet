// Provider-independent OTP interface.
//
// Codes are generated, hashed and verified by the application (src/otp/service.ts) against
// phone_verifications in PostgreSQL. A provider only DELIVERS a code. That keeps
// verification, expiry and attempt limits identical whichever SMS provider Quadri approves
// later (spend gate), and means a provider can be swapped without touching the database.
//
// No real provider is implemented in P2-DEV-03. The only implementation is the local
// development stub (src/otp/dev-stub.ts), which never makes a network call.

export interface OtpMessage {
  /** E.164, e.g. +2348031234567. */
  phoneE164: string;
  /** Plain code. Exists only in memory for the duration of the send. */
  code: string;
  expiresAt: Date;
  /** phone_verifications.id, useful as a provider idempotency key. */
  verificationId: string;
}

export interface OtpSendReceipt {
  /** Stored in phone_verifications.provider. */
  provider: string;
  providerMessageId: string | null;
  /**
   * ONLY the development stub sets this, and only when the stub is allowed to expose codes
   * (non-production, or an explicit local opt-in). A real provider must never return it.
   */
  devStubCode?: string;
}

export interface OtpProvider {
  readonly name: string;
  /** True only for the local development stub: the UI shows a clear DEV STUB banner. */
  readonly isDevStub: boolean;
  sendOtp(message: OtpMessage): Promise<OtpSendReceipt>;
}

export class OtpProviderNotConfigured extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OtpProviderNotConfigured";
  }
}
