import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Db } from "../src/db/client.ts";
import { registerDevice, removeDevice } from "../src/db/devices.ts";
import { count, createCustomer, freshDb } from "./helpers.ts";

describe("two-device limit", () => {
  let db: Db;
  before(async () => { db = await freshDb(); });
  after(() => db.close());

  it("accepts two devices and rejects a third, logging the attempt", async () => {
    const c = await createCustomer(db);
    const a = await registerDevice(db, { customerId: c.id, macAddress: "02:00:00:00:01:01" });
    const b = await registerDevice(db, { customerId: c.id, macAddress: "02:00:00:00:01:02" });
    assert.ok(a.ok && b.ok);
    assert.deepEqual([a.device.slot, b.device.slot], [1, 2]);

    const third = await registerDevice(db, { customerId: c.id, macAddress: "02:00:00:00:01:03" });
    assert.deepEqual(third, { ok: false, reason: "device_limit_reached" });
    assert.equal(await count(db, "SELECT count(*) AS n FROM registered_devices WHERE customer_id = $1 AND status = 'active'", [c.id]), 2);
    assert.equal(await count(db, "SELECT count(*) AS n FROM device_events WHERE customer_id = $1 AND event_type = 'third_device_rejected'", [c.id]), 1);
  });

  it("the database itself rejects a third active device inserted directly", async () => {
    const c = await createCustomer(db);
    await registerDevice(db, { customerId: c.id, macAddress: "02:00:00:00:02:01" });
    await registerDevice(db, { customerId: c.id, macAddress: "02:00:00:00:02:02" });
    await assert.rejects(
      db.query("INSERT INTO registered_devices (customer_id, slot, mac_address) VALUES ($1, 1, '02:00:00:00:02:03')", [c.id]),
      /device_limit_reached/);
  });

  it("frees a slot when a device is removed (replacement policy itself is D5)", async () => {
    const c = await createCustomer(db);
    const a = await registerDevice(db, { customerId: c.id, macAddress: "02:00:00:00:03:01" });
    await registerDevice(db, { customerId: c.id, macAddress: "02:00:00:00:03:02" });
    assert.ok(a.ok);
    await removeDevice(db, { deviceId: a.device.id, reason: "test" });
    const c3 = await registerDevice(db, { customerId: c.id, macAddress: "02:00:00:00:03:03" });
    assert.ok(c3.ok);
    assert.equal(c3.device.slot, 1);
  });

  it("rejects devices for an unverified phone and a MAC already active elsewhere", async () => {
    const unverified = await createCustomer(db, { verified: false });
    assert.deepEqual(await registerDevice(db, { customerId: unverified.id, macAddress: "02:00:00:00:04:01" }),
      { ok: false, reason: "phone_not_verified" });
    const x = await createCustomer(db);
    const y = await createCustomer(db);
    await registerDevice(db, { customerId: x.id, macAddress: "02:00:00:00:04:02" });
    assert.deepEqual(await registerDevice(db, { customerId: y.id, macAddress: "02:00:00:00:04:02" }),
      { ok: false, reason: "mac_bound_to_other_account" }); // 0012: a MAC belongs to its first account
  });
});
