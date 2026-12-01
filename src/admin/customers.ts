// Customer controls (P2-DEV-07): inspect, suspend / unsuspend, remove a registered device and
// "disconnect customer" (stub hook until P2-DEV-08). Every mutation runs in ONE transaction
// that locks the customer row first (the same lock order as the billing engine and payments)
// and writes its audit_logs row in that transaction, so an action and its audit entry are
// either both recorded or neither is.
import type { Db, Queryable } from "../db/client.ts";
import { lockCustomer } from "../db/common.ts";
import type { Customer, Entitlement, PaymentTransaction, RegisteredDevice } from "../db/types.ts";
import { formatWat } from "../customer/format.ts";
import { adminAudit } from "./audit.ts";
import type { DisconnectHook, DisconnectRequest, DisconnectResult } from "./disconnect-hook.ts";
import { AdminInputError } from "./http.ts";
import { normalizeMac } from "../portal/mac.ts";
import { accountLabel } from "../portal/phone.ts";
import { generateTemporaryPassword, hashCustomerPassword } from "../portal/password.ts";

export async function listCustomers(db: Queryable, opts: { status?: string | null; q?: string | null } = {}) {
  const rows = await db.query<{
    id: string; phone_e164: string | null; email: string | null; display_name: string | null; account_status: string; trial_status: string;
    trial_cycle_count: number; created_at: Date; devices: number; active_entitlements: number; open_sessions: number;
  }>(
    `SELECT c.id, c.phone_e164, c.email, c.display_name, c.account_status, c.trial_status, c.trial_cycle_count, c.created_at,
            (SELECT count(*)::int FROM registered_devices d WHERE d.customer_id = c.id AND d.status = 'active') AS devices,
            (SELECT count(*)::int FROM entitlements e WHERE e.customer_id = c.id AND e.status = 'active') AS active_entitlements,
            (SELECT count(*)::int FROM radius_sessions s WHERE s.customer_id = c.id AND s.status <> 'stopped') AS open_sessions
       FROM customers c
      WHERE ($1::text IS NULL OR c.account_status = $1)
        AND ($2::text IS NULL OR c.phone_e164 LIKE '%' || $2 || '%' OR c.display_name ILIKE '%' || $2 || '%'
             OR c.email ILIKE '%' || $2 || '%')
      ORDER BY c.created_at, c.email NULLS LAST, c.phone_e164
      LIMIT 500`, [opts.status || null, opts.q || null]);
  return rows.map((r) => ({
    id: r.id, phoneE164: r.phone_e164, email: r.email, label: accountLabel(r), displayName: r.display_name, accountStatus: r.account_status,
    trialStatus: r.trial_status, trialCycleCount: r.trial_cycle_count, registeredDevices: r.devices,
    activeEntitlements: r.active_entitlements, openSessions: r.open_sessions, createdAtWat: formatWat(r.created_at),
  }));
}

export async function inspectCustomer(db: Queryable, customerId: string) {
  const [c] = await db.query<Customer>("SELECT * FROM customers WHERE id = $1", [customerId]);
  if (!c) return null;
  const devices = await db.query<RegisteredDevice>(
    "SELECT * FROM registered_devices WHERE customer_id = $1 ORDER BY status = 'active' DESC, slot, registered_at", [customerId]);
  const bindings = await db.query<{ mac_address: string; customer_id: string; released_at: Date | null }>(
    `SELECT mac_address::text AS mac_address, customer_id, released_at FROM device_mac_bindings
      WHERE mac_address IN (SELECT mac_address FROM registered_devices WHERE customer_id = $1)`, [customerId]);
  const entitlements = await db.query<Entitlement & { package_code: string | null; package_name: string | null }>(
    `SELECT e.*, p.code AS package_code, p.name AS package_name FROM entitlements e LEFT JOIN packages p ON p.id = e.package_id
      WHERE e.customer_id = $1 ORDER BY e.status = 'active' DESC, e.created_at DESC LIMIT 20`, [customerId]);
  const payments = await db.query<PaymentTransaction & { package_code: string | null }>(
    `SELECT t.*, p.code AS package_code FROM payment_transactions t LEFT JOIN packages p ON p.id = t.package_id
      WHERE t.customer_id = $1 ORDER BY t.created_at DESC LIMIT 10`, [customerId]);
  const sessions = await db.query<{ id: string; device_id: string; started_at: Date; last_interim_at: Date | null; status: string }>(
    `SELECT id, device_id, started_at, last_interim_at, status FROM radius_sessions
      WHERE customer_id = $1 AND status <> 'stopped' ORDER BY started_at`, [customerId]);
  const events = await db.query<{ id: number; event_type: string; device_id: string | null; observed_mac: string | null; details: unknown; occurred_at: Date }>(
    "SELECT * FROM device_events WHERE customer_id = $1 ORDER BY occurred_at DESC, id DESC LIMIT 10", [customerId]);
  return {
    customer: {
      id: c.id, phoneE164: c.phone_e164, email: c.email, label: accountLabel(c), hasPassword: c.password_hash !== null,
      displayName: c.display_name, accountStatus: c.account_status,
      trialStatus: c.trial_status, trialCycleCount: c.trial_cycle_count, phoneVerifiedAtWat: c.phone_verified_at ? formatWat(c.phone_verified_at) : null,
      createdAtWat: formatWat(c.created_at),
    },
    devices: devices.map((d) => ({
      id: d.id, slot: d.slot, label: d.label, macAddress: d.mac_address, status: d.status,
      lockedToThisAccount: bindings.some((b) => b.mac_address === d.mac_address && b.customer_id === c.id && !b.released_at),
      registeredAtWat: formatWat(d.registered_at), removedAtWat: d.removed_at ? formatWat(d.removed_at) : null,
    })),
    activeDeviceCount: devices.filter((d) => d.status === "active").length,
    entitlements: entitlements.map((e) => ({
      id: e.id, sourceType: e.source_type, status: e.status, packageCode: e.package_code, packageName: e.package_name,
      timeAllowanceSeconds: e.time_allowance_seconds, timeUsedSeconds: e.time_used_seconds,
      timeRemainingSeconds: e.time_allowance_seconds === null ? null : e.time_allowance_seconds - e.time_used_seconds,
      dataAllowanceBytes: e.data_allowance_bytes, dataUsedBytes: e.data_used_bytes,
      dataRemainingBytes: e.data_allowance_bytes === null ? null : e.data_allowance_bytes - e.data_used_bytes,
      validUntilWat: e.valid_until ? formatWat(e.valid_until) : null, endedReason: e.ended_reason,
    })),
    recentPayments: payments.map((p) => ({
      id: p.id, kind: p.kind, reference: p.provider_reference, provider: p.provider, mode: p.provider_mode,
      amountMinor: p.amount_minor, currency: p.currency, status: p.status, packageCode: p.package_code,
      createdAtWat: formatWat(p.created_at),
    })),
    openSessions: sessions.map((s) => ({ id: s.id, deviceId: s.device_id, status: s.status, startedAtWat: formatWat(s.started_at) })),
    recentDeviceEvents: events.map((e) => ({ id: e.id, eventType: e.event_type, deviceId: e.device_id, observedMac: e.observed_mac,
      details: e.details, occurredAtWat: formatWat(e.occurred_at) })),
  };
}

const snapshot = (c: Customer) => ({ account_status: c.account_status, trial_status: c.trial_status });

async function openSessionIds(tx: Queryable, customerId: string, deviceId?: string): Promise<string[]> {
  const rows = await tx.query<{ id: string }>(
    `SELECT id FROM radius_sessions WHERE customer_id = $1 AND status <> 'stopped' AND ($2::uuid IS NULL OR device_id = $2)
      ORDER BY started_at`, [customerId, deviceId ?? null]);
  return rows.map((r) => r.id);
}

async function callHook(
  hook: DisconnectHook, req: DisconnectRequest, tx: Queryable,
): Promise<DisconnectResult | { mode: "hook_error"; sent: false; error: string }> {
  try {
    return await hook.requestDisconnect(req, { tx });
  } catch (err) {
    return { mode: "hook_error", sent: false, error: (err as Error).message };
  }
}

export async function setCustomerSuspended(
  db: Db, hook: DisconnectHook,
  input: { customerId: string; adminUserId: string; suspend: boolean; reason: string },
) {
  return db.transaction(async (tx) => {
    const before = await lockCustomer(tx, input.customerId);
    const from = input.suspend ? "active" : "suspended";
    if (before.account_status !== from) {
      throw new AdminInputError(input.suspend ? "not_active" : "not_suspended",
        `customer is ${before.account_status}; only a${input.suspend ? "n active" : " suspended"} account can be ${input.suspend ? "suspended" : "unsuspended"}`, 409);
    }
    const [after] = await tx.query<Customer>(
      "UPDATE customers SET account_status = $2 WHERE id = $1 RETURNING *", [before.id, input.suspend ? "suspended" : "active"]);
    let disconnect: unknown = null;
    if (input.suspend) {
      const ids = await openSessionIds(tx, before.id);
      disconnect = await callHook(hook, { customerId: before.id, adminUserId: input.adminUserId, reason: input.reason,
        activeSessionIds: ids, trigger: "customer_suspended" }, tx);
    }
    await adminAudit(tx, {
      adminUserId: input.adminUserId, action: input.suspend ? "admin.customer_suspended" : "admin.customer_unsuspended",
      entityType: "customers", entityId: before.id, before: snapshot(before),
      after: { ...snapshot(after), reason: input.reason, ...(disconnect ? { disconnect } : {}) },
    });
    return { customerId: after.id, accountStatus: after.account_status, disconnect };
  });
}

export async function removeCustomerDevice(
  db: Db, hook: DisconnectHook, input: { customerId: string; deviceId: string; adminUserId: string; reason: string },
) {
  return db.transaction(async (tx) => {
    await lockCustomer(tx, input.customerId);
    const [device] = await tx.query<RegisteredDevice>(
      `UPDATE registered_devices SET status = 'removed', removed_at = now()
        WHERE id = $1 AND customer_id = $2 AND status = 'active' RETURNING *`, [input.deviceId, input.customerId]);
    if (!device) throw new AdminInputError("device_not_found", "no active device with that id on this customer", 404);
    await tx.query(
      `INSERT INTO device_events (customer_id, device_id, event_type, observed_mac, details)
       VALUES ($1, $2, 'removed', $3, $4)`,
      [device.customer_id, device.id, device.mac_address, { reason: input.reason, removed_by: "admin", admin_user_id: input.adminUserId }]);
    const ids = await openSessionIds(tx, input.customerId, device.id);
    const disconnect = ids.length
      ? await callHook(hook, { customerId: input.customerId, adminUserId: input.adminUserId, reason: input.reason, activeSessionIds: ids, trigger: "device_removed" }, tx)
      : null;
    await adminAudit(tx, {
      adminUserId: input.adminUserId, action: "admin.device_removed", entityType: "registered_devices", entityId: device.id,
      before: { status: "active", slot: device.slot, mac_address: device.mac_address, customer_id: device.customer_id },
      after: { status: device.status, reason: input.reason, ...(disconnect ? { disconnect } : {}) },
    });
    return { deviceId: device.id, status: device.status, slotFreed: device.slot, disconnect };
  });
}

export async function requestCustomerDisconnect(
  db: Db, hook: DisconnectHook, input: { customerId: string; adminUserId: string; reason: string },
) {
  return db.transaction(async (tx) => {
    const customer = await lockCustomer(tx, input.customerId);
    const ids = await openSessionIds(tx, customer.id);
    const result = await callHook(hook, { customerId: customer.id, adminUserId: input.adminUserId, reason: input.reason,
      activeSessionIds: ids, trigger: "admin_disconnect" }, tx);
    await adminAudit(tx, {
      adminUserId: input.adminUserId, action: "admin.customer_disconnect_requested", entityType: "customers", entityId: customer.id,
      before: { account_status: customer.account_status, open_session_ids: ids },
      after: { reason: input.reason, ...result },
    });
    return { customerId: customer.id, activeSessionIds: ids, ...result };
  });
}

/**
 * Forgotten password: sets a one-time temporary password and returns it ONCE so the admin can
 * pass it to the customer (no e-mail is sent). The customer should change it on /portal.
 */
export async function resetCustomerPassword(db: Db, adminUserId: string, customerId: string, reason: string) {
  return db.transaction(async (tx) => {
    const c = await lockCustomer(tx, customerId).catch(() => null);
    if (!c) return null;
    if (!c.email) throw new AdminInputError("no_email", "this is a phone-only account; it has no e-mail login to reset", 409);
    const temporaryPassword = generateTemporaryPassword();
    await tx.query("UPDATE customers SET password_hash = $2, password_set_at = now() WHERE id = $1",
      [c.id, hashCustomerPassword(temporaryPassword)]);
    await adminAudit(tx, { adminUserId, action: "admin.customer_password_reset", entityType: "customers", entityId: c.id,
      after: { email: c.email, reason, password_logged: false } });
    return { customerId: c.id, email: c.email, temporaryPassword };
  });
}

// ---- device ownership (0012) -------------------------------------------------------------

/**
 * A MAC belongs to the first account that registered it. Releasing frees it so the NEXT
 * account to register it owns it (e.g. the phone was sold). Refused while the device is still
 * active on its owner: remove it from that customer first.
 */
export async function releaseDeviceMac(db: Db, adminUserId: string, rawMac: unknown, reason: string) {
  const mac = normalizeMac(rawMac);
  if (!mac.ok) throw new AdminInputError("invalid_mac", mac.message);
  return db.transaction(async (tx) => {
    const [b] = await tx.query<{ customer_id: string; released_at: Date | null }>(
      "SELECT customer_id, released_at FROM device_mac_bindings WHERE mac_address = $1 FOR UPDATE", [mac.mac]);
    if (!b) throw new AdminInputError("mac_not_bound", "no account owns this MAC; any account can register it", 404);
    if (b.released_at) throw new AdminInputError("already_released", "this MAC is already released", 409);
    const [active] = await tx.query("SELECT 1 FROM registered_devices WHERE mac_address = $1 AND status = 'active'", [mac.mac]);
    if (active) {
      throw new AdminInputError("device_still_active", "remove this device from its current customer first, then release it", 409);
    }
    await tx.query(
      `UPDATE device_mac_bindings SET released_at = now(), released_by_admin_id = $2, release_reason = $3 WHERE mac_address = $1`,
      [mac.mac, adminUserId, reason]);
    await adminAudit(tx, { adminUserId, action: "admin.device_mac_released", entityType: "customers", entityId: b.customer_id,
      before: { mac_address: mac.mac, owner_customer_id: b.customer_id }, after: { released: true, reason } });
    return { macAddress: mac.mac, previousOwnerCustomerId: b.customer_id, released: true };
  });
}

/** Recent attempts to register a device that belongs to another account (possible trial abuse). */
export async function listForeignDeviceAttempts(db: Queryable, limit = 20) {
  const rows = await db.query<{ id: number; entity_id: string; after_state: { mac_address?: string; owner_customer_id?: string }; occurred_at: Date;
    tried_by: string | null; owner: string | null }>(
    `SELECT a.id, a.entity_id, a.after_state, a.occurred_at,
            COALESCE(t.email, t.phone_e164) AS tried_by, COALESCE(o.email, o.phone_e164) AS owner
       FROM audit_logs a
       LEFT JOIN customers t ON t.id::text = a.entity_id
       LEFT JOIN customers o ON o.id::text = a.after_state->>'owner_customer_id'
      WHERE a.action = 'device.mac_bound_to_other_account'
      ORDER BY a.occurred_at DESC, a.id DESC LIMIT $1`, [limit]);
  return rows.map((r) => ({
    id: r.id, customerId: r.entity_id, triedBy: r.tried_by, macAddress: r.after_state?.mac_address ?? null,
    ownerCustomerId: r.after_state?.owner_customer_id ?? null, owner: r.owner, occurredAtWat: formatWat(r.occurred_at),
  }));
}
