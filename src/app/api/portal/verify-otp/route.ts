import { getPortalContext } from "../../../../portal/context.ts";
import { handleVerifyOtp, phoneOtpDisabledResponse, phoneOtpEnabled } from "../../../../portal/handlers.ts";

export const dynamic = "force-dynamic";

// Legacy phone + OTP flow: served only when PHONE_OTP_ENABLED=1 (accounts are e-mail + password).
export async function POST(request: Request): Promise<Response> {
  if (!phoneOtpEnabled()) return phoneOtpDisabledResponse();
  return handleVerifyOtp(request, await getPortalContext());
}
