// Local development OTP stub. Makes NO network call and sends NO SMS. The code is written to
// the server log (masked phone) and, when exposeCode is true, returned to the caller so a
// local tester can finish verification. Selected by OTP_PROVIDER blank or "dev_stub".
import { maskPhone } from "../portal/phone.ts";
import type { OtpMessage, OtpProvider, OtpSendReceipt } from "./provider.ts";

export interface DevStubOptions {
  exposeCode: boolean;
  log?: (line: string) => void;
}

export class DevStubOtpProvider implements OtpProvider {
  readonly name = "dev_stub";
  readonly isDevStub = true;
  readonly sent: OtpMessage[] = [];
  private readonly exposeCode: boolean;
  private readonly log: (line: string) => void;

  constructor(options: DevStubOptions) {
    this.exposeCode = options.exposeCode;
    this.log = options.log ?? ((line) => console.log(line));
  }

  async sendOtp(message: OtpMessage): Promise<OtpSendReceipt> {
    this.sent.push(message);
    this.log(`[otp:dev_stub] NO SMS SENT. code for ${maskPhone(message.phoneE164)} is ${message.code} ` +
      `(expires ${message.expiresAt.toISOString()}, verification ${message.verificationId})`);
    return {
      provider: this.name,
      providerMessageId: `dev_stub:${message.verificationId}`,
      ...(this.exposeCode ? { devStubCode: message.code } : {}),
    };
  }
}
