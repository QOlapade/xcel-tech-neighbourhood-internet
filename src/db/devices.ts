// Device registration contract: one account, at most two ACTIVE devices sharing one balance.
// The database enforces the limit too (trigger + partial unique index on slot); this module
// turns it into a clean result and records rejected attempts in device_events.
import type { Db } from "./client.ts";
import { ContractError, lockCustomer, writeAudit } from "./common.ts";
import type { RegisteredDevice } from "./types.ts";

export const MAX_ACTIVE_DEVICES = 2;

export type RegisterDeviceResult =
  | { ok: true; device: RegisteredDevice }
  | { ok: false; reason: "phone_not_verified" | "device_limit_reached" | "mac_already_registered" | "mac_bound_to_other_account" };

export function registerDevice(
  db: Db,
  input: { customerId: string; macAddress: string; label?: string },
): Promise<RegisterDeviceResult> {
  return db.transaction(async (tx) => {
    const customer = await lockCustomer(tx, input.customerId);
    if (!customer.identity_verified_at) return { ok: false, reason: "phone_not_verified" };

    const active = await tx.query<RegisteredDevice>(
      "SELECT * FROM registered_devices WHERE customer_id = $1 AND status = 'active' ORDER BY slot",
      [customer.id]);
    if (active.length >= MAX_ACTIVE_DEVICES) {
      await tx.query(
        `INSERT INTO device_events (customer_id, event_type, observed_mac, details)
         VALUES ($1, 'third_device_rejected', $2, $3)`,
        [customer.id, input.macAddress, { active_device_ids: active.map((d) => d.id) }]);
      return { ok: false, reason: "device_limit_reached" };
    }

    // 0012: a MAC belongs for good to the first account that registered it (unless an admin
    // released it). Another account trying it is refused and the attempt is audited.
    const [binding] = await tx.query<{ customer_id: string; released_at: Date | null }>(
      "SELECT customer_id, released_at FROM device_mac_bindings WHERE mac_address = $1", [input.macAddress]);
    if (binding && binding.customer_id !== customer.id && binding.released_at === null) {
      await writeAudit(tx, {
        actor_type: "customer", action: "device.mac_bound_to_other_account", entity_type: "customers", entity_id: customer.id,
        after_state: { mac_address: input.macAddress, owner_customer_id: binding.customer_id },
      });
      return { ok: false, reason: "mac_bound_to_other_account" };
    }

    const [macInUse] = await tx.query(
      "SELECT 1 FROM registered_devices WHERE mac_address = $1 AND status = 'active'", [input.macAddress]);
    if (macInUse) return { ok: false, reason: "mac_already_registered" };

    const slot = active.some((d) => d.slot === 1) ? 2 : 1;
    const [device] = await tx.query<RegisteredDevice>(
      `INSERT INTO registered_devices (customer_id, slot, mac_address, label)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [customer.id, slot, input.macAddress, input.label ?? null]);
    await tx.query(
      `INSERT INTO device_events (customer_id, device_id, event_type, observed_mac)
       VALUES ($1, $2, 'registered', $3)`,
      [customer.id, device.id, input.macAddress]);
    return { ok: true, device };
  });
}

/**
 * Frees a device slot. The replacement POLICY for MAC randomisation (who may do this, how
 * often) is open decision D5 and is deliberately not encoded here.
 */
export function removeDevice(db: Db, input: { deviceId: string; reason: string }): Promise<RegisteredDevice> {
  return db.transaction(async (tx) => {
    const [device] = await tx.query<RegisteredDevice>(
      `UPDATE registered_devices SET status = 'removed', removed_at = now()
       WHERE id = $1 AND status = 'active' RETURNING *`, [input.deviceId]);
    if (!device) throw new ContractError("device_not_found", `active device ${input.deviceId} not found`);
    await tx.query(
      `INSERT INTO device_events (customer_id, device_id, event_type, details)
       VALUES ($1, $2, 'removed', $3)`,
      [device.customer_id, device.id, { reason: input.reason }]);
    return device;
  });
}
