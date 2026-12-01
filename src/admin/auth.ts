// Private admin authentication (P2-DEV-07).
//
//  * Accounts live in admin_users (0010_admin_audit.sql); passwords are scrypt hashes (password.ts).
//  * A correct password -> MFA hook (mfa-hook.ts; method is an OPEN DECISION for Quadri, no-op
//    for now) -> a signed HttpOnly SameSite=Strict `xt_admin_session` cookie (session.ts).
//  * Server-side session state is the audit trail itself: a token is valid only while an
//    `admin.login` audit row exists for its sessionId and no `admin.logout` row does, and the
//    admin account is still active. Logout therefore revokes the token immediately.
//  * Customer portal sessions (xt_portal_session) are NEVER accepted here: a request carrying
//    only a customer cookie is refused with 403 customer_session_refused; no cookie -> 401.
//  * Five failed logins for one admin within 15 minutes lock that account's login for the rest
//    of the window (429), counted from audit_logs.
//  * Every login, failed login, lockout and logout is written to audit_logs.
import { createHash } from "node:crypto";
import type { Db } from "../db/client.ts";
import { writeAudit } from "../db/common.ts";
import { getCookie, SESSION_COOKIE } from "../portal/session.ts";
import { adminAudit } from "./audit.ts";
import type { DisconnectHook } from "./disconnect-hook.ts";
import { json } from "./http.ts";
import type { AdminMfaHook } from "./mfa-hook.ts";
import { DUMMY_PASSWORD_HASH, hashAdminPassword, MIN_ADMIN_PASSWORD_LENGTH, verifyAdminPassword } from "./password.ts";
import {
  ADMIN_SESSION_COOKIE, adminCookieHeader, clearAdminCookieHeader, createAdminSessionToken, readAdminSessionToken,
} from "./session.ts";
import type { AccessAuthorisationHook } from "../payments/access-hook.ts";
import { can, type AdminPermission, type AdminSession, type AdminUser } from "./types.ts";

export interface AdminContext {
  db: Db;
  sessionSecret: () => string;
  secureCookies: boolean;
  mfaHook: AdminMfaHook;
  disconnectHook: DisconnectHook;
  /** Called after an admin confirms a bank transfer (RADIUS CoA when wired; logged no-op by default). */
  accessHook?: AccessAuthorisationHook;
  /** Local-development fixture data for the console (devFixturesEnabled() or ADMIN_LOCAL_DEV_SEED=1). */
  devSeed: boolean;
  /** Server clock for "today" (WAT) figures. Default: wall clock. */
  now?: () => Date;
}

export const LOGIN_FAILURE_LIMIT = 5;
export const LOGIN_FAILURE_WINDOW_SECONDS = 15 * 60;

const normEmail = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : "");
const emailDigest = (email: string) => createHash("sha256").update(email).digest("hex").slice(0, 16);

// ---- bootstrap ---------------------------------------------------------------------------

export interface BootstrapResult {
  status: "created" | "exists" | "not_configured";
  email?: string;
}

/**
 * Creates the first admin from ADMIN_BOOTSTRAP_EMAIL + ADMIN_BOOTSTRAP_PASSWORD (both blank in
 * .env.example; real values are never committed). Idempotent: an existing account with that
 * e-mail is left untouched (its password is NOT reset from the environment).
 */
export async function ensureBootstrapAdmin(db: Db, env: Record<string, string | undefined> = process.env): Promise<BootstrapResult> {
  const email = normEmail(env.ADMIN_BOOTSTRAP_EMAIL);
  const password = env.ADMIN_BOOTSTRAP_PASSWORD ?? "";
  if (!email || !password) return { status: "not_configured" };
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new Error("ADMIN_BOOTSTRAP_EMAIL is not an e-mail address");
  if (password.length < MIN_ADMIN_PASSWORD_LENGTH) {
    throw new Error(`ADMIN_BOOTSTRAP_PASSWORD must be at least ${MIN_ADMIN_PASSWORD_LENGTH} characters`);
  }
  return db.transaction(async (tx) => {
    const [existing] = await tx.query<{ id: string }>("SELECT id FROM admin_users WHERE email = $1", [email]);
    if (existing) return { status: "exists", email };
    const [created] = await tx.query<{ id: string }>(
      `INSERT INTO admin_users (email, display_name, role, password_hash)
       VALUES ($1, $2, 'owner', $3) ON CONFLICT (email) DO NOTHING RETURNING id`,
      [email, env.ADMIN_BOOTSTRAP_DISPLAY_NAME?.trim() || "Bootstrap admin", hashAdminPassword(password)]);
    if (!created) return { status: "exists", email };
    await writeAudit(tx, {
      actor_type: "system", action: "admin.bootstrap_created", entity_type: "admin_users", entity_id: created.id,
      after_state: { email, role: "owner", source: "ADMIN_BOOTSTRAP_EMAIL/ADMIN_BOOTSTRAP_PASSWORD", mfa_enabled: false },
    });
    return { status: "created", email };
  });
}

/** Creates an admin directly (tests, walkthrough, future admin-management UI). */
export async function createAdminUser(
  db: Db, input: { email: string; password: string; displayName: string; role?: AdminUser["role"] },
): Promise<AdminUser> {
  const [u] = await db.query<AdminUser>(
    `INSERT INTO admin_users (email, display_name, role, password_hash) VALUES ($1, $2, $3, $4) RETURNING *`,
    [normEmail(input.email), input.displayName, input.role ?? "admin", hashAdminPassword(input.password)]);
  return u;
}

// ---- session resolution ------------------------------------------------------------------

export type AuthOutcome =
  | { ok: true; session: AdminSession }
  | { ok: false; status: 401 | 403; error: "admin_auth_required" | "customer_session_refused" };

/** Resolves an admin cookie value (from a Request or from next/headers cookies()). */
export async function resolveAdminToken(ctx: AdminContext, token: string | null | undefined): Promise<AdminSession | null> {
  let secret: string;
  try {
    secret = ctx.sessionSecret();
  } catch {
    return null; // no admin secret configured: nobody can be signed in
  }
  const claims = readAdminSessionToken(token, secret);
  if (!claims) return null;
  const events = await ctx.db.query<{ action: string; admin_user_id: string | null }>(
    `SELECT action, admin_user_id FROM audit_logs
      WHERE entity_type = 'admin_sessions' AND entity_id = $1 AND action IN ('admin.login', 'admin.logout')`,
    [claims.sessionId]);
  const loggedIn = events.some((e) => e.action === "admin.login" && e.admin_user_id === claims.adminUserId);
  const loggedOut = events.some((e) => e.action === "admin.logout");
  if (!loggedIn || loggedOut) return null;
  const [admin] = await ctx.db.query<AdminUser>(
    "SELECT * FROM admin_users WHERE id = $1 AND status = 'active'", [claims.adminUserId]);
  if (!admin) return null;
  return {
    admin: { id: admin.id, email: admin.email, display_name: admin.display_name, role: admin.role,
      mfa_enabled: admin.mfa_enabled, mfa_method: admin.mfa_method },
    sessionId: claims.sessionId,
    expiresAt: claims.expiresAt,
  };
}

export async function authenticateAdmin(request: Request, ctx: AdminContext): Promise<AuthOutcome> {
  const session = await resolveAdminToken(ctx, getCookie(request, ADMIN_SESSION_COOKIE));
  if (session) return { ok: true, session };
  // A customer portal session is never an admin session: refuse it explicitly.
  if (getCookie(request, SESSION_COOKIE)) return { ok: false, status: 403, error: "customer_session_refused" };
  return { ok: false, status: 401, error: "admin_auth_required" };
}

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Same-origin check for mutations (defence in depth on top of SameSite=Strict). */
function crossOrigin(request: Request): boolean {
  if (!MUTATING.has(request.method)) return false;
  const origin = request.headers.get("origin");
  if (!origin) return false;
  try {
    const host = request.headers.get("host") ?? new URL(request.url).host;
    return new URL(origin).host !== host;
  } catch {
    return true;
  }
}

/**
 * The guard on EVERY /api/admin/* route except /api/admin/login. Unauthenticated -> 401,
 * customer-only cookie -> 403, role without the permission -> 403, cross-origin mutation -> 403.
 */
export async function withAdmin(
  request: Request, ctx: AdminContext, permission: AdminPermission,
  fn: (session: AdminSession) => Promise<Response>,
): Promise<Response> {
  const auth = await authenticateAdmin(request, ctx);
  if (!auth.ok) {
    return json(auth.status, {
      ok: false, error: auth.error,
      message: auth.error === "customer_session_refused"
        ? "Customer portal sessions cannot access the private admin console."
        : "Admin sign-in required.",
    });
  }
  if (crossOrigin(request)) return json(403, { ok: false, error: "cross_origin_refused" });
  if (!can(auth.session.admin.role, permission)) {
    return json(403, { ok: false, error: "forbidden_role", role: auth.session.admin.role, permission });
  }
  return fn(auth.session);
}

// ---- login / logout / session ------------------------------------------------------------

async function recentFailures(ctx: AdminContext, adminUserId: string): Promise<number> {
  const [row] = await ctx.db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM audit_logs
      WHERE action = 'admin.login_failed' AND admin_user_id = $1
        AND occurred_at > now() - make_interval(secs => $2)
        AND occurred_at > COALESCE((SELECT max(occurred_at) FROM audit_logs
                                     WHERE action = 'admin.login' AND admin_user_id = $1), '-infinity')`,
    [adminUserId, LOGIN_FAILURE_WINDOW_SECONDS]);
  return row.n;
}

const invalid = () => json(401, { ok: false, error: "invalid_credentials", message: "E-mail or password is incorrect." });

// POST /api/admin/login  { email, password, mfaCode? }
export async function handleAdminLogin(request: Request, ctx: AdminContext): Promise<Response> {
  if (crossOrigin(request)) return json(403, { ok: false, error: "cross_origin_refused" });
  let secret: string;
  try {
    secret = ctx.sessionSecret();
  } catch (err) {
    return json(503, { ok: false, error: "admin_not_configured", message: (err as Error).message });
  }
  let body: Record<string, unknown>;
  try {
    body = await request.json() as Record<string, unknown>;
  } catch {
    return json(400, { ok: false, error: "invalid_json" });
  }
  const email = normEmail(body?.email);
  const password = typeof body?.password === "string" ? body.password : "";
  if (!email || !password) return json(400, { ok: false, error: "email_and_password_required" });

  const [admin] = await ctx.db.query<AdminUser>("SELECT * FROM admin_users WHERE email = $1", [email]);
  if (!admin) {
    verifyAdminPassword(password, DUMMY_PASSWORD_HASH); // same cost as a real check
    await writeAudit(ctx.db, {
      actor_type: "system", action: "admin.login_failed", entity_type: "admin_users", entity_id: null,
      after_state: { reason: "unknown_email", email_sha256_prefix: emailDigest(email) },
    });
    return invalid();
  }
  if (await recentFailures(ctx, admin.id) >= LOGIN_FAILURE_LIMIT) {
    await adminAudit(ctx.db, { adminUserId: admin.id, action: "admin.login_locked", entityType: "admin_users", entityId: admin.id,
      after: { failures_in_window: LOGIN_FAILURE_LIMIT, window_seconds: LOGIN_FAILURE_WINDOW_SECONDS } });
    return json(429, { ok: false, error: "too_many_attempts", message: "Too many failed sign-ins. Try again in 15 minutes." });
  }
  const passwordOk = verifyAdminPassword(password, admin.password_hash);
  if (!passwordOk || admin.status !== "active") {
    await adminAudit(ctx.db, { adminUserId: admin.id, action: "admin.login_failed", entityType: "admin_users", entityId: admin.id,
      after: { reason: passwordOk ? "account_disabled" : "wrong_password" } });
    return invalid();
  }
  const mfa = await ctx.mfaHook.check(admin, { code: typeof body.mfaCode === "string" ? body.mfaCode : null });
  if (mfa.status === "challenge_required") {
    await adminAudit(ctx.db, { adminUserId: admin.id, action: "admin.login_mfa_required", entityType: "admin_users", entityId: admin.id,
      after: { method: mfa.method } });
    return json(401, { ok: false, error: "mfa_required", method: mfa.method });
  }

  const { token, claims } = createAdminSessionToken(admin.id, secret);
  await ctx.db.transaction(async (tx) => {
    await tx.query("UPDATE admin_users SET last_login_at = now() WHERE id = $1", [admin.id]);
    await adminAudit(tx, { adminUserId: admin.id, action: "admin.login", entityType: "admin_sessions", entityId: claims.sessionId,
      after: { expires_at: claims.expiresAt.toISOString(), mfa_status: mfa.status, role: admin.role } });
  });
  return json(200, {
    ok: true,
    admin: { id: admin.id, email: admin.email, displayName: admin.display_name, role: admin.role },
    expiresAt: claims.expiresAt.toISOString(),
    mfa: mfa.status === "not_configured" ? { status: mfa.status, note: mfa.note } : { status: mfa.status },
  }, { "set-cookie": adminCookieHeader(token, ctx.secureCookies) });
}

// POST /api/admin/logout — revokes the session server-side and clears the cookie.
export async function handleAdminLogout(request: Request, ctx: AdminContext): Promise<Response> {
  const clear = { "set-cookie": clearAdminCookieHeader(ctx.secureCookies) };
  const auth = await authenticateAdmin(request, ctx);
  if (!auth.ok) return json(200, { ok: true, wasSignedIn: false }, clear);
  await adminAudit(ctx.db, { adminUserId: auth.session.admin.id, action: "admin.logout", entityType: "admin_sessions",
    entityId: auth.session.sessionId });
  return json(200, { ok: true, wasSignedIn: true }, clear);
}

// GET /api/admin/session
export async function handleAdminSession(request: Request, ctx: AdminContext): Promise<Response> {
  return withAdmin(request, ctx, "read", async (s) => json(200, {
    ok: true, admin: { ...s.admin }, sessionId: s.sessionId, expiresAt: s.expiresAt.toISOString(),
    mfa: s.admin.mfa_enabled ? { status: "enabled", method: s.admin.mfa_method } : { status: "not_configured" },
  }));
}
