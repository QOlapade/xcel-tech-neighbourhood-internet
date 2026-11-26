// DEVICE REPLACEMENT HOOK (MAC randomisation), NOT ACTIVATED.
//
// Phones and laptops can present a new "private" MAC per network or after a reset, so a
// customer's existing device may look like a third device. The schema already models a
// replacement (registered_devices.status = 'replaced' + replaced_by_device_id, and
// device_events 'replacement_requested' / 'replaced'). WHO may replace a device, HOW OFTEN,
// and whether it needs admin approval is open decision D5. Quadri has not approved a policy,
// so this module enacts none:
//
//   * DEVICE_REPLACEMENT_POLICY is `null`.
//   * replaceDevice() refuses with "replacement_policy_not_approved" and changes nothing.
//   * The portal shows no "replace device" button. A rejected third device is only logged
//     ('third_device_rejected'), which is the evidence an approved policy would act on.
//
// To activate later: Quadri approves a D5 policy -> implement DeviceReplacementPolicy, set
// DEVICE_REPLACEMENT_POLICY, implement replaceDevice() in one transaction (mark the old row
// 'replaced', insert the new row in the same slot, write 'replaced' device_events + audit),
// and add tests. Trial history is never touched by a replacement.
import type { Db } from "../db/client.ts";
import type { RegisteredDevice } from "../db/types.ts";

export interface DeviceReplacementRequest {
  customerId: string;
  /** The active device being replaced (its MAC changed or the hardware was swapped). */
  oldDeviceId: string;
  newMacAddress: string;
  requestedBy: "customer" | "admin";
}

export interface DeviceReplacementPolicy {
  /** e.g. limits per 30 days, admin approval, cooldowns: all D5, all undecided. */
  readonly id: string;
  allow(db: Db, request: DeviceReplacementRequest): Promise<{ allowed: true } | { allowed: false; reason: string }>;
}

/** No policy approved (D5). Keep null until Quadri signs one off. */
export const DEVICE_REPLACEMENT_POLICY: DeviceReplacementPolicy | null = null;

export type DeviceReplacementResult =
  | { ok: true; oldDevice: RegisteredDevice; newDevice: RegisteredDevice }
  | { ok: false; reason: "replacement_policy_not_approved"; decision: "D5" };

export async function replaceDevice(
  _db: Db,
  _request: DeviceReplacementRequest,
  policy: DeviceReplacementPolicy | null = DEVICE_REPLACEMENT_POLICY,
): Promise<DeviceReplacementResult> {
  if (!policy) return { ok: false, reason: "replacement_policy_not_approved", decision: "D5" };
  // Deliberately unimplemented until a policy exists; see the header comment.
  throw new Error("device replacement is not implemented: approve a D5 policy first");
}
