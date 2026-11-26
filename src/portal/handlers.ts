// HTTP contract for the customer portal (P2-DEV-03). Framework-free: each handler takes a
// standard Request plus a PortalContext and returns a standard Response, so the Next.js
// route files under src/app/api/portal/ are one-liners and tests / the walkthrough script
// exercise exactly the same code against a fresh database.
//
// Nothing here authorises internet access, starts a trial, calls an SMS provider, or
// touches payments. Customer-facing messages are DRAFT PLACEHOLDER copy.
import type { Db } from "../db/client.ts";
import { MAX_ACTIVE_DEVICES, registerDevice } from "../db/devices.ts";
import type { Customer, DeviceEvent, RegisteredDevice } from "../db/types.ts";
import { OtpProviderNotConfigured, type OtpProvider } from "../otp/provider.ts";
import { DEFAULT_OTP_POLICY, requestOtp, verifyOtp, type OtpPolicy } from "../otp/service.ts";
import { normalizeMac } from "./mac.ts";
import { formatPhone, normalizePhone } from "./phone.ts";
import {
  clearSessionCookieHeader, createSessionToken, getCookie, readSessionToken, SESSION_COOKIE, sessionCookieHeader,
} from "./session.ts";
import { getCustomerTrialState } from "./trial-eligibility.ts";

export interface PortalContext {
  db: Db;
  /** Returns the configured OTP provider or throws OtpProviderNotConfigured. */
  otpProvider: () => OtpProvider;
  sessionSecret: () => string;
  secureCookies: boolean;
  otpPolicy?: OtpPolicy;
}

type Body = Record<string, unknown>;

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

const fail = (status: number, error: string, message: string, extra: Body = {}) =>
  json(status, { ok: false, error, message, ...extra });

async function readBody(request: Request): Promise<Body | null> {
  try {
    const body = await request.json();
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Body) : null;
  } catch {
    return null;
  }
}

async function sessionCustomer(request: Request, ctx: PortalContext): Promise<Customer | null> {
  const id = readSessionToken(getCookie(request, SESSION_COOKIE), ctx.sessionSecret());
  if (!id) return null;
  const [customer] = await ctx.db.query<Customer>(
    "SELECT * FROM customers WHERE id = $1 AND account_status = 'active' AND phone_verified_at IS NOT NULL", [id]);
  return customer ?? null;
}

/** Everything the portal screen needs after sign-in. */
export async function portalState(db: Db, customer: Customer) {
  const devices = await db.query<RegisteredDevice>(
    "SELECT * FROM registered_devices WHERE customer_id = $1 AND status = 'active' ORDER BY slot", [customer.id]);
  const events = await db.query<DeviceEvent>(
    "SELECT * FROM device_events WHERE customer_id = $1 ORDER BY occurred_at DESC, id DESC LIMIT 6", [customer.id]);
  return {
    authenticated: true as const,
    customer: {
      id: customer.id,
      phoneE164: customer.phone_e164,
      phoneDisplay: formatPhone(customer.phone_e164),
      phoneVerifiedAt: customer.phone_verified_at,
      accountStatus: customer.account_status,
    },
    maxDevices: MAX_ACTIVE_DEVICES,
    devicesRegistered: devices.length,
    devices: devices.map((d) => ({
      id: d.id, slot: d.slot, label: d.label, macAddress: d.mac_address, registeredAt: d.registered_at,
    })),
    recentDeviceEvents: events.map((e) => ({
      id: e.id, eventType: e.event_type, observedMac: e.observed_mac, occurredAt: e.occurred_at,
    })),
    trial: await getCustomerTrialState(db, customer.id),
    liveAccessEnabled: false as const,
  };
}

function otpProviderOrNull(ctx: PortalContext): { provider: OtpProvider } | { error: Response } {
  try {
    return { provider: ctx.otpProvider() };
  } catch (err) {
    if (err instanceof OtpProviderNotConfigured) {
      return { error: fail(503, "otp_provider_not_configured", err.message) };
    }
    throw err;
  }
}

// POST /api/portal/register  { phone }
export async function handleRegister(request: Request, ctx: PortalContext): Promise<Response> {
  const body = await readBody(request);
  if (!body) return fail(400, "invalid_body", "Send a JSON body like {\"phone\": \"0803 123 4567\"}.");
  const phone = normalizePhone(body.phone);
  if (!phone.ok) return fail(400, phone.reason, phone.message);
  const p = otpProviderOrNull(ctx);
  if ("error" in p) return p.error;

  const result = await requestOtp(ctx.db, p.provider, phone.e164, ctx.otpPolicy ?? DEFAULT_OTP_POLICY);
  if (!result.ok) {
    return fail(429, "resend_cooldown", `Please wait ${result.retryAfterSeconds} seconds before requesting another code.`,
      { retryAfterSeconds: result.retryAfterSeconds });
  }
  return json(200, {
    ok: true,
    phoneE164: result.phoneE164,
    phoneDisplay: formatPhone(result.phoneE164),
    verificationId: result.verificationId,
    expiresAt: result.expiresAt,
    otpProvider: result.provider,
    isDevStub: result.isDevStub,
    ...(result.devStubCode ? { devStubCode: result.devStubCode } : {}),
    message: result.isDevStub
      ? "DEV STUB: no SMS was sent. Use the development code shown on screen."
      : "We sent a code by SMS.",
  });
}

// POST /api/portal/verify-otp  { phone, code }
export async function handleVerifyOtp(request: Request, ctx: PortalContext): Promise<Response> {
  const body = await readBody(request);
  if (!body) return fail(400, "invalid_body", "Send a JSON body like {\"phone\": \"…\", \"code\": \"123456\"}.");
  const phone = normalizePhone(body.phone);
  if (!phone.ok) return fail(400, phone.reason, phone.message);
  const code = typeof body.code === "string" ? body.code.trim() : "";

  const result = await verifyOtp(ctx.db, phone.e164, code, ctx.otpPolicy ?? DEFAULT_OTP_POLICY);
  if (!result.ok) {
    switch (result.reason) {
      case "invalid_code":
        return fail(400, "invalid_code", `That code is not right. ${result.attemptsRemaining} attempts left.`,
          { attemptsRemaining: result.attemptsRemaining });
      case "no_pending_code":
        return fail(404, "no_pending_code", "No active code for this number. Request a new code.");
      case "code_expired":
        return fail(410, "code_expired", "This code has expired. Request a new code.");
      case "too_many_attempts":
        return fail(429, "too_many_attempts", "Too many wrong attempts. Request a new code.");
      case "account_unavailable":
        return fail(403, "account_unavailable", "This account is not active. Please contact support.");
    }
  }
  const token = createSessionToken(result.customer.id, ctx.sessionSecret());
  return json(200, { ok: true, newAccount: result.newAccount, ...(await portalState(ctx.db, result.customer)) },
    { "set-cookie": sessionCookieHeader(token, ctx.secureCookies) });
}

// GET /api/portal/status
export async function handleStatus(request: Request, ctx: PortalContext): Promise<Response> {
  const customer = await sessionCustomer(request, ctx);
  if (!customer) return json(200, { ok: true, authenticated: false, maxDevices: MAX_ACTIVE_DEVICES });
  return json(200, { ok: true, ...(await portalState(ctx.db, customer)) });
}

// POST /api/portal/devices  { macAddress, label? }
export async function handleRegisterDevice(request: Request, ctx: PortalContext): Promise<Response> {
  const customer = await sessionCustomer(request, ctx);
  if (!customer) return fail(401, "not_signed_in", "Verify your phone number first.");
  const body = await readBody(request);
  if (!body) return fail(400, "invalid_body", "Send a JSON body like {\"macAddress\": \"02:ab:cd:12:34:56\"}.");
  const mac = normalizeMac(body.macAddress);
  if (!mac.ok) return fail(400, mac.reason, mac.message);
  const rawLabel = typeof body.label === "string" ? body.label.trim().slice(0, 40) : "";

  const result = await registerDevice(ctx.db, { customerId: customer.id, macAddress: mac.mac, label: rawLabel || undefined });
  const state = await portalState(ctx.db, customer);
  if (!result.ok) {
    switch (result.reason) {
      case "device_limit_reached":
        return fail(409, "device_limit_reached",
          `Maximum ${MAX_ACTIVE_DEVICES} devices reached. Your account already has ${MAX_ACTIVE_DEVICES} registered devices sharing one balance, so this device was not added. The attempt has been logged.`,
          { state });
      case "mac_already_registered":
        return fail(409, "mac_already_registered", "This device is already registered.", { state });
      case "phone_not_verified":
        return fail(403, "phone_not_verified", "Verify your phone number first.", { state });
    }
  }
  return json(201, { ok: true, device: { id: result.device.id, slot: result.device.slot, label: result.device.label,
    macAddress: result.device.mac_address }, state });
}

// DELETE /api/portal/session  (sign out; used to restart the local walkthrough)
export function handleSignOut(ctx: PortalContext): Response {
  return json(200, { ok: true }, { "set-cookie": clearSessionCookieHeader(ctx.secureCookies) });
}
