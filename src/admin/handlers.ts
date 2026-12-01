// HTTP contract for the PRIVATE admin console (P2-DEV-07). Framework-free like the portal and
// payment handlers: src/app/api/admin/**/route.ts are one-liners and the tests / walkthrough
// call these same functions on a fresh database.
//
// Every route except POST /api/admin/login goes through withAdmin(): no admin session -> 401,
// customer portal session only -> 403, insufficient role -> 403, cross-origin mutation -> 403.
//
//   POST   /api/admin/login                                  { email, password, mfaCode? }
//   POST   /api/admin/logout
//   GET    /api/admin/session
//   GET    /api/admin/overview
//   GET    /api/admin/customers[?status=&q=]
//   GET    /api/admin/customers/:id
//   POST   /api/admin/customers/:id/suspend                  { reason }
//   POST   /api/admin/customers/:id/unsuspend                { reason }
//   DELETE /api/admin/customers/:id/devices/:deviceId        { reason } (or ?reason=)
//   POST   /api/admin/customers/:id/disconnect               { reason }  -> stub_noop until P2-DEV-08
//   GET    /api/admin/packages
//   POST   /api/admin/packages                               draft packages only
//   PATCH  /api/admin/packages/:id
//   GET    /api/admin/payments
//   POST   /api/admin/payments/:id/reconcile                 { resolution, note } (:id = payment id or audit-<n>)
//   POST   /api/admin/payments/:id/reverse                   { reason }
//   POST   /api/admin/payments/:id/confirm-transfer          { amountReceived, note }  bank transfer -> credit
//   POST   /api/admin/payments/:id/reject-transfer           { note }                  bank transfer -> failed
//   POST   /api/admin/customers/:id/reset-password           { reason } -> one-time temporary password
//   POST   /api/admin/devices/release                        { macAddress, reason } -> MAC can move to another account
//   GET    /api/admin/settings/bandwidth
//   PUT    /api/admin/settings/bandwidth
//   GET    /api/admin/reports/usage[?from=&to=]
//   GET    /api/admin/audit-logs[?action=&actorType=&entityId=&limit=]
import { inspectCustomer, listCustomers, removeCustomerDevice, requestCustomerDisconnect, releaseDeviceMac, resetCustomerPassword, setCustomerSuspended } from "./customers.ts";
import { listAuditLogs } from "./audit.ts";
import { withAdmin, type AdminContext } from "./auth.ts";
import { ensureAdminDevFixtures } from "./dev-seed.ts";
import { getOverview, getUsageReport } from "./figures.ts";
import { AdminInputError, isUuid, json, readJsonObject, requireReason } from "./http.ts";
import { createPackage, listAdminPackages, updatePackage, TARIFF_GATE_NOTE } from "./packages.ts";
import { confirmTransfer, listPayments, reconcilePayment, rejectTransfer, reversePayment } from "./payments.ts";
import { getBandwidthSettings, updateBandwidthSettings } from "./settings.ts";

export { handleAdminLogin, handleAdminLogout, handleAdminSession, type AdminContext } from "./auth.ts";

const now = (ctx: AdminContext) => (ctx.now ? ctx.now() : new Date());

async function guarded(fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof AdminInputError) return json(err.status, { ok: false, error: err.code, message: err.message });
    throw err;
  }
}

async function body(request: Request): Promise<Record<string, unknown>> {
  const b = await readJsonObject(request);
  if (b === null) throw new AdminInputError("invalid_json", "request body must be a JSON object");
  return b;
}

const notFound = (what: string) => json(404, { ok: false, error: `${what}_not_found` });

/** Local-dev console fixtures (no-op unless ctx.devSeed). Failures never break the console. */
export async function maybeSeedDevFixtures(ctx: AdminContext): Promise<void> {
  if (!ctx.devSeed) return;
  try {
    await ensureAdminDevFixtures(ctx.db);
  } catch (err) {
    console.warn("[admin] local dev fixture seed skipped:", (err as Error).message);
  }
}

export function handleOverview(request: Request, ctx: AdminContext): Promise<Response> {
  return withAdmin(request, ctx, "read", async () => {
    await maybeSeedDevFixtures(ctx);
    return json(200, await getOverview(ctx.db, now(ctx)));
  });
}

export function handleListCustomers(request: Request, ctx: AdminContext): Promise<Response> {
  return withAdmin(request, ctx, "read", async () => {
    const q = new URL(request.url).searchParams;
    return json(200, { ok: true, customers: await listCustomers(ctx.db, { status: q.get("status"), q: q.get("q") }) });
  });
}

export function handleInspectCustomer(request: Request, ctx: AdminContext, customerId: string): Promise<Response> {
  return withAdmin(request, ctx, "read", async () => {
    if (!isUuid(customerId)) return notFound("customer");
    const view = await inspectCustomer(ctx.db, customerId);
    return view ? json(200, { ok: true, ...view }) : notFound("customer");
  });
}

function suspendHandler(suspend: boolean) {
  return (request: Request, ctx: AdminContext, customerId: string) => withAdmin(request, ctx, "customers", (s) => guarded(async () => {
    if (!isUuid(customerId)) return notFound("customer");
    const reason = requireReason(await body(request));
    const [exists] = await ctx.db.query("SELECT 1 FROM customers WHERE id = $1", [customerId]);
    if (!exists) return notFound("customer");
    return json(200, { ok: true, ...(await setCustomerSuspended(ctx.db, ctx.disconnectHook, { customerId, adminUserId: s.admin.id, suspend, reason })) });
  }));
}
export const handleSuspendCustomer = suspendHandler(true);
export const handleUnsuspendCustomer = suspendHandler(false);

export function handleRemoveDevice(request: Request, ctx: AdminContext, customerId: string, deviceId: string): Promise<Response> {
  return withAdmin(request, ctx, "customers", (s) => guarded(async () => {
    if (!isUuid(customerId) || !isUuid(deviceId)) return notFound("device");
    const b = await body(request);
    const reason = requireReason({ reason: b.reason ?? new URL(request.url).searchParams.get("reason") });
    const [exists] = await ctx.db.query("SELECT 1 FROM customers WHERE id = $1", [customerId]);
    if (!exists) return notFound("customer");
    return json(200, { ok: true, ...(await removeCustomerDevice(ctx.db, ctx.disconnectHook, { customerId, deviceId, adminUserId: s.admin.id, reason })) });
  }));
}

export function handleDisconnectCustomer(request: Request, ctx: AdminContext, customerId: string): Promise<Response> {
  return withAdmin(request, ctx, "customers", (s) => guarded(async () => {
    if (!isUuid(customerId)) return notFound("customer");
    const reason = requireReason(await body(request));
    const [exists] = await ctx.db.query("SELECT 1 FROM customers WHERE id = $1", [customerId]);
    if (!exists) return notFound("customer");
    return json(200, { ok: true, ...(await requestCustomerDisconnect(ctx.db, ctx.disconnectHook, { customerId, adminUserId: s.admin.id, reason })) });
  }));
}

export function handleListPackages(request: Request, ctx: AdminContext): Promise<Response> {
  return withAdmin(request, ctx, "read", async () =>
    json(200, { ok: true, gate: TARIFF_GATE_NOTE, packages: await listAdminPackages(ctx.db) }));
}

export function handleCreatePackage(request: Request, ctx: AdminContext): Promise<Response> {
  return withAdmin(request, ctx, "packages", (s) => guarded(async () =>
    json(201, { ok: true, package: await createPackage(ctx.db, s.admin.id, await body(request), s.admin.role) })));
}

export function handleUpdatePackage(request: Request, ctx: AdminContext, packageId: string): Promise<Response> {
  return withAdmin(request, ctx, "packages", (s) => guarded(async () => {
    if (!isUuid(packageId)) return notFound("package");
    return json(200, { ok: true, package: await updatePackage(ctx.db, s.admin.id, packageId, await body(request), s.admin.role) });
  }));
}

export function handleListPayments(request: Request, ctx: AdminContext): Promise<Response> {
  return withAdmin(request, ctx, "read", async () => json(200, await listPayments(ctx.db)));
}

export function handleReconcilePayment(request: Request, ctx: AdminContext, target: string): Promise<Response> {
  return withAdmin(request, ctx, "payments", (s) => guarded(async () => {
    if (!isUuid(target) && !/^audit-\d+$/.test(target)) return notFound("payment");
    return json(200, { ok: true, ...(await reconcilePayment(ctx.db, s.admin.id, target, await body(request))) });
  }));
}

export function handleReversePayment(request: Request, ctx: AdminContext, paymentId: string): Promise<Response> {
  return withAdmin(request, ctx, "payments", (s) => guarded(async () => {
    if (!isUuid(paymentId)) return notFound("payment");
    const reason = requireReason(await body(request));
    return json(200, { ok: true, ...(await reversePayment(ctx.db, s.admin.id, paymentId, reason)) });
  }));
}

export function handleConfirmTransfer(request: Request, ctx: AdminContext, paymentId: string): Promise<Response> {
  return withAdmin(request, ctx, "payments", (s) => guarded(async () => {
    if (!isUuid(paymentId)) return notFound("payment");
    return json(200, { ok: true, ...(await confirmTransfer(ctx.db, ctx.accessHook ?? null, s.admin.id, paymentId, await body(request))) });
  }));
}

export function handleRejectTransfer(request: Request, ctx: AdminContext, paymentId: string): Promise<Response> {
  return withAdmin(request, ctx, "payments", (s) => guarded(async () => {
    if (!isUuid(paymentId)) return notFound("payment");
    return json(200, { ok: true, ...(await rejectTransfer(ctx.db, s.admin.id, paymentId, await body(request))) });
  }));
}

export function handleResetCustomerPassword(request: Request, ctx: AdminContext, customerId: string): Promise<Response> {
  return withAdmin(request, ctx, "customers", (s) => guarded(async () => {
    if (!isUuid(customerId)) return notFound("customer");
    const reason = requireReason(await body(request));
    const out = await resetCustomerPassword(ctx.db, s.admin.id, customerId, reason);
    return out ? json(200, { ok: true, ...out }) : notFound("customer");
  }));
}

export function handleReleaseDeviceMac(request: Request, ctx: AdminContext): Promise<Response> {
  return withAdmin(request, ctx, "customers", (s) => guarded(async () => {
    const b = await body(request);
    const reason = requireReason(b);
    return json(200, { ok: true, ...(await releaseDeviceMac(ctx.db, s.admin.id, b.macAddress, reason)) });
  }));
}

export function handleGetBandwidth(request: Request, ctx: AdminContext): Promise<Response> {
  return withAdmin(request, ctx, "read", async () => json(200, await getBandwidthSettings(ctx.db)));
}

export function handlePutBandwidth(request: Request, ctx: AdminContext): Promise<Response> {
  return withAdmin(request, ctx, "settings", (s) => guarded(async () =>
    json(200, await updateBandwidthSettings(ctx.db, s.admin.id, await body(request)))));
}

function dateParam(q: URLSearchParams, key: string): Date | null {
  const v = q.get(key);
  if (!v) return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new AdminInputError("invalid_field", `"${key}" must be an ISO date/time`);
  return d;
}

export function handleUsageReport(request: Request, ctx: AdminContext): Promise<Response> {
  return withAdmin(request, ctx, "read", () => guarded(async () => {
    const q = new URL(request.url).searchParams;
    return json(200, await getUsageReport(ctx.db, { from: dateParam(q, "from"), to: dateParam(q, "to") }));
  }));
}

export function handleAuditLogs(request: Request, ctx: AdminContext): Promise<Response> {
  return withAdmin(request, ctx, "read", async () => {
    const q = new URL(request.url).searchParams;
    const limit = Number(q.get("limit") ?? 200);
    return json(200, {
      ok: true, order: "newest_first", timeZone: "Africa/Lagos (WAT)",
      logs: await listAuditLogs(ctx.db, { action: q.get("action"), actorType: q.get("actorType"), entityId: q.get("entityId"),
        limit: Number.isFinite(limit) ? limit : 200 }),
    });
  });
}
