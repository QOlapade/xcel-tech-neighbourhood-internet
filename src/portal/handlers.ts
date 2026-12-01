// HTTP contract for the customer portal (P2-DEV-03). Framework-free: each handler takes a
// standard Request plus a PortalContext and returns a standard Response, so the Next.js
// route files under src/app/api/portal/ are one-liners and tests / the walkthrough script
// exercise exactly the same code against a fresh database.
//
// Accounts are e-mail + password (POST /api/portal/signup, /api/portal/login). The phone
// number is optional contact data. The legacy phone + OTP routes (register / verify-otp) are
// only served when PHONE_OTP_ENABLED=1 (see phoneOtpEnabled()).
//
// Nothing here authorises internet access, starts a trial, calls an SMS provider, or
// touches payments. Customer-facing messages are DRAFT PLACEHOLDER copy.
import type { Db } from "../db/client.ts";
import { MAX_ACTIVE_DEVICES, registerDevice, removeDevice } from "../db/devices.ts";
import { evaluateExpiries } from "../engine/engine.ts";
import { computeAccessLimits } from "../radius/limits.ts";
import { mintPortalLogin } from "../radius/portal-token.ts";
import { browserAuthFields, loadOmadaPortalConfig, parseOmadaContext, type OmadaPortalConfig } from "./omada.ts";
import type { Customer, DeviceEvent, RegisteredDevice } from "../db/types.ts";
import { OtpProviderNotConfigured, type OtpProvider } from "../otp/provider.ts";
import { DEFAULT_OTP_POLICY, requestOtp, verifyOtp, type OtpPolicy } from "../otp/service.ts";
import { normalizeMac } from "./mac.ts";
import { writeAudit } from "../db/common.ts";
import { pgError } from "../db/client.ts";
import { checkNewPassword, hashCustomerPassword, normalizeEmail, verifyCustomerPassword } from "./password.ts";
import { accountLabel, formatPhone, normalizePhone } from "./phone.ts";
import {
  clearSessionCookieHeader, createSessionToken, getCookie, readSessionToken, SESSION_COOKIE, sessionCookieHeader,
} from "./session.ts";
import { getCustomerTrialState } from "./trial-eligibility.ts";

export interface PortalContext {
  db: Db;
  /** Omada external-portal hand-off (default: from OMADA_PORTAL_AUTH_URL). */
  omada?: () => OmadaPortalConfig;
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
    "SELECT * FROM customers WHERE id = $1 AND account_status = 'active' AND identity_verified_at IS NOT NULL", [id]);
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
      email: customer.email,
      displayName: customer.display_name,
      phoneE164: customer.phone_e164,
      /** Account label: the login e-mail, else the legacy phone number (name kept for compatibility). */
      phoneDisplay: accountLabel(customer),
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

// ---- e-mail + password accounts ----------------------------------------------------------

export const CUSTOMER_LOGIN_FAILURE_LIMIT = 5;
export const CUSTOMER_LOGIN_FAILURE_WINDOW_SECONDS = 15 * 60;

/** The legacy phone + OTP routes are off unless PHONE_OTP_ENABLED=1. */
export function phoneOtpEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.PHONE_OTP_ENABLED === "1";
}

export function phoneOtpDisabledResponse(): Response {
  return fail(410, "phone_otp_disabled", "Sign up with your e-mail address and a password instead.");
}

function cleanName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.replace(/\s+/g, " ").trim().slice(0, 80);
  return name || null;
}

// POST /api/portal/signup  { email, password, displayName?, phone? }
export async function handleSignup(request: Request, ctx: PortalContext): Promise<Response> {
  const body = await readBody(request);
  if (!body) return fail(400, "invalid_body", "Send a JSON body like {\"email\": \"…\", \"password\": \"…\"}.");
  const email = normalizeEmail(body.email);
  if (!email.ok) return fail(400, email.reason, email.message);
  const pw = checkNewPassword(body.password);
  if (!pw.ok) return fail(400, pw.reason, pw.message);
  let phoneE164: string | null = null;
  if (typeof body.phone === "string" && body.phone.trim() !== "") {
    const phone = normalizePhone(body.phone);
    if (!phone.ok) return fail(400, phone.reason, phone.message);
    phoneE164 = phone.e164;
  }
  const displayName = cleanName(body.displayName);

  let customer: Customer;
  try {
    customer = await ctx.db.transaction(async (tx) => {
      const [created] = await tx.query<Customer>(
        `INSERT INTO customers (email, password_hash, password_set_at, phone_e164, display_name)
         VALUES ($1, $2, now(), $3, $4) RETURNING *`,
        [email.email, hashCustomerPassword(body.password as string), phoneE164, displayName]);
      await writeAudit(tx, {
        actor_type: "customer", action: "customer.signed_up", entity_type: "customers", entity_id: created.id,
        after_state: { email: created.email, phone_given: phoneE164 !== null },
      });
      return created;
    });
  } catch (err) {
    const e = pgError(err);
    if (e.code === "23505" && e.constraint?.includes("email")) {
      return fail(409, "email_taken", "An account with this e-mail already exists. Sign in instead.");
    }
    if (e.code === "23505" && e.constraint?.includes("phone")) {
      return fail(409, "phone_taken", "That phone number is already on another account. Leave it blank or use another number.");
    }
    throw err;
  }
  const token = createSessionToken(customer.id, ctx.sessionSecret());
  return json(201, { ok: true, newAccount: true, ...(await portalState(ctx.db, customer)) },
    { "set-cookie": sessionCookieHeader(token, ctx.secureCookies) });
}

// POST /api/portal/login  { email, password }
export async function handleLogin(request: Request, ctx: PortalContext): Promise<Response> {
  const body = await readBody(request);
  if (!body) return fail(400, "invalid_body", "Send a JSON body like {\"email\": \"…\", \"password\": \"…\"}.");
  const email = normalizeEmail(body.email);
  const password = typeof body.password === "string" ? body.password : "";
  if (!email.ok || !password) return fail(401, "invalid_credentials", "Wrong e-mail or password.");

  const [{ n: recentFailures }] = await ctx.db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM audit_logs
      WHERE action = 'customer.login_failed' AND entity_type = 'customer_logins' AND entity_id = $1
        AND occurred_at > now() - make_interval(secs => $2)`, [email.email, CUSTOMER_LOGIN_FAILURE_WINDOW_SECONDS]);
  if (recentFailures >= CUSTOMER_LOGIN_FAILURE_LIMIT) {
    return fail(429, "too_many_attempts", "Too many wrong attempts. Wait 15 minutes and try again.");
  }

  const [customer] = await ctx.db.query<Customer>("SELECT * FROM customers WHERE email = $1", [email.email]);
  if (!verifyCustomerPassword(password, customer?.password_hash ?? null) || !customer) {
    await writeAudit(ctx.db, {
      actor_type: "customer", action: "customer.login_failed", entity_type: "customer_logins", entity_id: email.email,
      after_state: { known_account: Boolean(customer) },
    });
    return fail(401, "invalid_credentials", "Wrong e-mail or password.");
  }
  if (customer.account_status !== "active") {
    return fail(403, "account_unavailable", "This account is not active. Please contact support.");
  }
  await writeAudit(ctx.db, {
    actor_type: "customer", action: "customer.logged_in", entity_type: "customers", entity_id: customer.id,
  });
  const token = createSessionToken(customer.id, ctx.sessionSecret());
  return json(200, { ok: true, newAccount: false, ...(await portalState(ctx.db, customer)) },
    { "set-cookie": sessionCookieHeader(token, ctx.secureCookies) });
}

// POST /api/portal/password  { currentPassword, newPassword }  (signed in)
export async function handleChangePassword(request: Request, ctx: PortalContext): Promise<Response> {
  const customer = await sessionCustomer(request, ctx);
  if (!customer) return fail(401, "not_signed_in", "Sign in first.");
  const body = await readBody(request);
  if (!body) return fail(400, "invalid_body", "Send {\"currentPassword\": \"…\", \"newPassword\": \"…\"}.");
  if (!verifyCustomerPassword(typeof body.currentPassword === "string" ? body.currentPassword : "", customer.password_hash)) {
    return fail(401, "invalid_credentials", "Your current password is not right.");
  }
  const pw = checkNewPassword(body.newPassword);
  if (!pw.ok) return fail(400, pw.reason, pw.message);
  await ctx.db.transaction(async (tx) => {
    await tx.query("UPDATE customers SET password_hash = $2, password_set_at = now() WHERE id = $1",
      [customer.id, hashCustomerPassword(body.newPassword as string)]);
    await writeAudit(tx, { actor_type: "customer", action: "customer.password_changed", entity_type: "customers", entity_id: customer.id });
  });
  return json(200, { ok: true });
}

// ---- legacy phone + OTP (PHONE_OTP_ENABLED=1 only) ----------------------------------------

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
  if (!customer) return fail(401, "not_signed_in", "Sign in first.");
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
      case "mac_bound_to_other_account":
        return fail(409, "mac_bound_to_other_account",
          "This device is already linked to another Xcel Tech account. Each device can only ever be used with one account. If you bought or were given this device, contact Xcel Tech to move it to your account.",
          { state });
      case "phone_not_verified":
        return fail(403, "phone_not_verified", "Sign in first.", { state });
    }
  }
  return json(201, { ok: true, device: { id: result.device.id, slot: result.device.slot, label: result.device.label,
    macAddress: result.device.mac_address }, state });
}

// DELETE /api/portal/session  (sign out; used to restart the local walkthrough)
export function handleSignOut(ctx: PortalContext): Response {
  return json(200, { ok: true }, { "set-cookie": clearSessionCookieHeader(ctx.secureCookies) });
}

// ---- Omada captive portal: connect this phone -------------------------------------------

const DEVICE_LABEL_MAX = 40;

/**
 * POST /api/portal/connect  { omada: {clientMac, clientIp, apMac, ...as Omada sent them}, label? }
 * Signed-in customer on the guest Wi-Fi. Registers the phone's MAC (two-device limit and
 * one-account-per-device rules apply), checks there is something to spend, mints a one-time
 * login for that device and returns the controller URL + hidden form fields to POST.
 */
export async function handleConnect(request: Request, ctx: PortalContext): Promise<Response> {
  const customer = await sessionCustomer(request, ctx);
  if (!customer) return fail(401, "not_signed_in", "Sign in first.");
  const cfg = (ctx.omada ?? (() => loadOmadaPortalConfig()))();
  if (!cfg.enabled || !cfg.authUrl) {
    return fail(503, "omada_not_configured", "Connecting from this page is not switched on yet.");
  }
  const body = await readBody(request);
  if (!body) return fail(400, "invalid_body", "Send JSON { \"omada\": { ... } }.");
  const parsed = parseOmadaContext(body.omada);
  if (!parsed.ok) return fail(400, "not_on_wifi", parsed.message);
  const c = parsed.context;

  // This phone: already one of the customer's devices, or register it now.
  let [device] = await ctx.db.query<RegisteredDevice>(
    "SELECT * FROM registered_devices WHERE customer_id = $1 AND mac_address = $2 AND status = 'active'", [customer.id, c.mac]);
  let newlyRegistered = false;
  if (!device) {
    const label = typeof body.label === "string" && body.label.trim() ? body.label.trim().slice(0, DEVICE_LABEL_MAX)
      : c.ssidName ? "Phone" : "Device";
    const r = await registerDevice(ctx.db, { customerId: customer.id, macAddress: c.mac, label });
    if (!r.ok) {
      const state = await portalState(ctx.db, customer);
      switch (r.reason) {
        case "device_limit_reached":
          return fail(409, "device_limit_reached",
            `Your account already has ${MAX_ACTIVE_DEVICES} devices. Remove one below to use this one instead.`, { state });
        case "mac_bound_to_other_account":
          return fail(409, "mac_bound_to_other_account",
            "This device is already linked to another Xcel Tech account. Each device can only ever be used with one account. If you bought or were given this device, contact Xcel Tech to move it to your account.",
            { state });
        case "mac_already_registered":
          return fail(409, "mac_already_registered", "This device is already registered on another account.", { state });
        case "phone_not_verified":
          return fail(403, "not_signed_in", "Sign in first.", { state });
      }
    }
    device = r.device;
    newlyRegistered = true;
  }

  const now = new Date();
  await evaluateExpiries(ctx.db, now, { customerId: customer.id });
  const limits = await computeAccessLimits(ctx.db, customer.id, now, 60);
  if (!limits) {
    return fail(402, "no_allowance",
      "You have no time or data left. Buy a package, and connect again once it is confirmed.",
      { state: await portalState(ctx.db, customer), newlyRegistered });
  }

  const login = await mintPortalLogin(ctx.db, {
    customerId: customer.id, deviceId: device.id, clientIp: c.clientIp, apMac: c.apMac ? c.apMac.replace(/-/g, ":") : null,
    ssidName: c.ssidName, now,
  });
  return json(200, {
    ok: true, newlyRegistered, deviceId: device.id, basis: limits.basis,
    authUrl: cfg.authUrl, method: "POST", fields: browserAuthFields(c, login, cfg.authType), expiresAt: login.expiresAt.toISOString(),
  });
}

// DELETE /api/portal/devices/:id  (signed in; a customer frees one of their own device slots)
export async function handleRemoveOwnDevice(request: Request, ctx: PortalContext, deviceId: string): Promise<Response> {
  const customer = await sessionCustomer(request, ctx);
  if (!customer) return fail(401, "not_signed_in", "Sign in first.");
  if (!/^[0-9a-f-]{36}$/i.test(deviceId)) return fail(404, "device_not_found", "Device not found.");
  const [d] = await ctx.db.query<RegisteredDevice>(
    "SELECT * FROM registered_devices WHERE id = $1 AND customer_id = $2 AND status = 'active'", [deviceId, customer.id]);
  if (!d) return fail(404, "device_not_found", "Device not found.");
  await removeDevice(ctx.db, { deviceId: d.id, reason: "removed by the customer on /portal" });
  return json(200, { ok: true, ...(await portalState(ctx.db, customer)) });
}
