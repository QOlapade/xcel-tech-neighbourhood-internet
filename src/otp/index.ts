// OTP provider selection from environment variables (names in .env.example, never values).
//
//   OTP_PROVIDER              blank or "dev_stub" -> DevStubOtpProvider. Anything else is
//                             refused: no real SMS provider is approved yet (spend gate).
//   OTP_DEV_STUB_EXPOSE_CODE  "1" lets the stub return its code to the browser even under
//                             NODE_ENV=production (used by `npm run smoke` on `next start`).
//
// Under NODE_ENV=production the stub is refused unless OTP_DEV_STUB_EXPOSE_CODE=1, so a
// production-mode build can never silently "send" codes nobody receives.
import { DevStubOtpProvider } from "./dev-stub.ts";
import { OtpProviderNotConfigured, type OtpProvider } from "./provider.ts";

export * from "./provider.ts";
export * from "./service.ts";
export { DevStubOtpProvider } from "./dev-stub.ts";

export function createOtpProvider(env: Record<string, string | undefined> = process.env): OtpProvider {
  const name = (env.OTP_PROVIDER ?? "").trim() || "dev_stub";
  if (name !== "dev_stub") {
    throw new OtpProviderNotConfigured(
      `OTP_PROVIDER="${name}" is not implemented. No SMS provider is approved yet (spend gate); use dev_stub locally.`);
  }
  const production = env.NODE_ENV === "production";
  const optIn = env.OTP_DEV_STUB_EXPOSE_CODE === "1";
  if (production && !optIn) {
    throw new OtpProviderNotConfigured(
      "The OTP dev stub is disabled under NODE_ENV=production. For a LOCAL production build set OTP_DEV_STUB_EXPOSE_CODE=1.");
  }
  return new DevStubOtpProvider({ exposeCode: !production || optIn });
}
