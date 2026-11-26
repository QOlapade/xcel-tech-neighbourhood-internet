import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Db } from "../src/db/client.ts";
import { registerDevice, removeDevice } from "../src/db/devices.ts";
import { connectDevice, expireEntitlement, getAccountState, recordUsage } from "../src/db/entitlements.ts";
import { createPayment, ingestPaymentWebhook } from "../src/db/payments.ts";
import {
  assertTransition, deriveTrialStatus, IllegalTrialTransition, isAllowedTransition, TRIAL_EDGES, type TrialFacts,
} from "../src/db/trial-state.ts";
import { TRIAL_STATUSES, type Package, type TrialStatus } from "../src/db/types.ts";
import { createCustomer, createTestPackage, customerAfterTrial, freshDb, nextMac, stubVerifier, success, webhook } from "./helpers.ts";

describe("trial-state contract (pure)", () => {
  it("derives every trial state from persisted facts", () => {
    const cases: [TrialFacts, TrialStatus][] = [
      [{ activePaidCount: 0, openTrial: null, trialCycleCount: 0 }, "new_customer"],
      [{ activePaidCount: 0, openTrial: { status: "active", cycleNumber: 1 }, trialCycleCount: 1 }, "free_trial"],
      [{ activePaidCount: 0, openTrial: null, trialCycleCount: 1 }, "payment_required"],
      [{ activePaidCount: 1, openTrial: null, trialCycleCount: 1 }, "paid_access"],
      [{ activePaidCount: 0, openTrial: { status: "eligible", cycleNumber: 2 }, trialCycleCount: 2 }, "trial_eligible"],
    ];
    for (const [facts, expected] of cases) assert.equal(deriveTrialStatus(facts), expected);
    assert.deepEqual(new Set(cases.map(([, s]) => s)), new Set(TRIAL_STATUSES));
  });

  it("allows every edge in the spec diagram", () => {
    const spec: [TrialStatus, TrialStatus][] = [
      ["new_customer", "free_trial"], ["free_trial", "payment_required"], ["payment_required", "paid_access"],
      ["paid_access", "trial_eligible"], ["trial_eligible", "free_trial"],
    ];
    for (const [from, to] of spec) {
      assert.ok(isAllowedTransition(from, to), `${from} -> ${to}`);
      assert.ok(TRIAL_EDGES.some((e) => e.from === from && e.to === to && e.source === "spec"));
    }
  });

  it("forbids any path to a trial that is not earned by exhausting a paid allowance", () => {
    for (const [from, to] of [
      ["payment_required", "free_trial"], ["payment_required", "trial_eligible"], ["free_trial", "trial_eligible"],
      ["new_customer", "trial_eligible"], ["new_customer", "payment_required"],
    ] as [TrialStatus, TrialStatus][]) {
      assert.throws(() => assertTransition(from, to), IllegalTrialTransition, `${from} -> ${to}`);
    }
  });
});

describe("trial-state contract (database)", () => {
  let db: Db;
  let hour: Package;
  before(async () => {
    db = await freshDb();
    hour = await createTestPackage(db, { timeSeconds: 3600 });
  });
  after(() => db.close());

  let refCounter = 0;
  async function buy(customerId: string, packageId = hour.id) {
    const reference = `REF-TRIAL-${++refCounter}`;
    await createPayment(db, { customerId, packageId, provider: "test_stub", mode: "test", reference });
    return ingestPaymentWebhook(db, webhook(reference), stubVerifier({ [reference]: success(reference) }));
  }
  let usageCounter = 0;
  const use = (customerId: string, connectedSeconds: number, dataBytes = 0) =>
    recordUsage(db, { customerId, idempotencyKey: `u-${++usageCounter}`, connectedSeconds, dataBytes });
  const status = async (customerId: string) => (await getAccountState(db, customerId)).trial_status;

  it("runs the full spec journey deterministically", async () => {
    const c = await createCustomer(db);
    const reg = await registerDevice(db, { customerId: c.id, macAddress: nextMac() });
    assert.ok(reg.ok);
    assert.equal(await status(c.id), "new_customer");

    // First verified connection -> 60-minute trial starts.
    const first = await connectDevice(db, { customerId: c.id, deviceId: reg.device.id });
    assert.deepEqual(first, { trialStatus: "free_trial", accessAllowed: true, startedTrialCycle: 1 });

    // 20 minutes used -> 40 remain; reconnecting later continues from 40 (no daily reset).
    await use(c.id, 1200);
    const again = await connectDevice(db, { customerId: c.id, deviceId: reg.device.id });
    assert.equal(again.startedTrialCycle, null);
    let state = await getAccountState(db, c.id);
    assert.equal(state.trials[0].allowance_seconds - state.trials[0].used_seconds, 2400);
    assert.equal(state.trials.length, 1);

    // Trial exhausted -> payment required; connecting does not grant access or a new trial.
    const done = await use(c.id, 2400);
    assert.ok(done.status === "debited" && done.exhausted);
    assert.equal(await status(c.id), "payment_required");
    assert.deepEqual(await connectDevice(db, { customerId: c.id, deviceId: reg.device.id }),
      { trialStatus: "payment_required", accessAllowed: false, startedTrialCycle: null });

    // Payment -> paid access only; still exactly one trial cycle.
    assert.equal((await buy(c.id)).trialStatus, "paid_access");
    assert.equal((await getAccountState(db, c.id)).trial_cycle_count, 1);

    // Paid allowance exhausted -> later trial issued (eligible, not started).
    const paidDone = await use(c.id, 3600);
    assert.ok(paidDone.status === "debited" && paidDone.laterTrialIssued);
    assert.equal(paidDone.trialStatus, "trial_eligible");
    state = await getAccountState(db, c.id);
    assert.deepEqual(state.trials.map((t) => [t.cycle_number, t.issued_reason, t.status]),
      [[1, "first_registration", "exhausted"], [2, "paid_allowance_exhausted", "eligible"]]);
    assert.equal(state.trials[1].triggering_entitlement_id, paidDone.entitlementId);

    // Connect -> next trial starts; exhausted -> payment required again.
    assert.equal((await connectDevice(db, { customerId: c.id, deviceId: reg.device.id })).startedTrialCycle, 2);
    assert.equal(await status(c.id), "free_trial");
    await use(c.id, 3600);
    assert.equal(await status(c.id), "payment_required");
    assert.equal((await getAccountState(db, c.id)).trial_cycle_count, 2);
  });

  it("a MAC change or new device cannot reset trial eligibility", async () => {
    const { customer, deviceId } = await customerAfterTrial(db);
    await removeDevice(db, { deviceId, reason: "MAC randomised" });
    const fresh = await registerDevice(db, { customerId: customer.id, macAddress: nextMac() });
    assert.ok(fresh.ok);
    const r = await connectDevice(db, { customerId: customer.id, deviceId: fresh.device.id });
    assert.deepEqual(r, { trialStatus: "payment_required", accessAllowed: false, startedTrialCycle: null });
    assert.equal((await getAccountState(db, customer.id)).trial_cycle_count, 1);
  });

  it("usage is idempotent per key", async () => {
    const { customer } = await customerAfterTrial(db);
    await buy(customer.id);
    const once = await recordUsage(db, { customerId: customer.id, idempotencyKey: "same", connectedSeconds: 60, dataBytes: 0 });
    const twice = await recordUsage(db, { customerId: customer.id, idempotencyKey: "same", connectedSeconds: 60, dataBytes: 0 });
    assert.equal(once.status, "debited");
    assert.deepEqual(twice, { status: "duplicate" });
    const paid = (await getAccountState(db, customer.id)).entitlements.find((e) => e.source_type === "paid");
    assert.equal(paid?.time_used_seconds, 60);
  });

  it("data packages exhaust on data and then make the customer trial-eligible", async () => {
    const data = await createTestPackage(db, { type: "data", dataBytes: 500_000_000 });
    const { customer } = await customerAfterTrial(db);
    await buy(customer.id, data.id);
    const r = await use(customer.id, 99_999, 500_000_000);
    assert.ok(r.status === "debited" && r.exhausted && r.timeDebited === 0 && r.laterTrialIssued);
    const ent = (await getAccountState(db, customer.id)).entitlements.find((e) => e.id === r.entitlementId);
    assert.equal(ent?.ended_reason, "data_exhausted");
    assert.equal(await status(customer.id), "trial_eligible");
  });

  it("D4: stacked paid packages are used earliest-expiry first; the trial comes after the last one", async () => {
    const { customer } = await customerAfterTrial(db);
    await buy(customer.id);
    await buy(customer.id);
    const first = await use(customer.id, 3600);
    assert.ok(first.status === "debited" && first.exhausted && !first.laterTrialIssued);
    assert.equal(await status(customer.id), "paid_access");
    const second = await use(customer.id, 3600);
    assert.ok(second.status === "debited" && second.laterTrialIssued);
    assert.notEqual(second.entitlementId, first.entitlementId);
    assert.equal(await status(customer.id), "trial_eligible");
  });

  it("D6: paying while trial-eligible keeps that trial; it is not duplicated later", async () => {
    const { customer } = await customerAfterTrial(db);
    await buy(customer.id);
    await use(customer.id, 3600); // -> trial_eligible (cycle 2)
    assert.equal((await buy(customer.id)).trialStatus, "paid_access");
    await use(customer.id, 3600); // paid exhausted again; cycle 2 still open
    const state = await getAccountState(db, customer.id);
    assert.equal(state.trial_status, "trial_eligible");
    assert.equal(state.trials.length, 2);
  });

  it("D7: a paid package that expires by validity does not create a trial", async () => {
    const { customer } = await customerAfterTrial(db);
    const credited = await buy(customer.id);
    const future = new Date(Date.now() + 2 * 86400 * 1000);
    assert.equal(await expireEntitlement(db, { entitlementId: credited.entitlementId!, at: future }), "payment_required");
    assert.equal((await getAccountState(db, customer.id)).trial_cycle_count, 1);
  });

  it("every trial state is persisted on a real customer row", async () => {
    const seen = new Set<TrialStatus>();
    const c = await createCustomer(db);
    seen.add(await status(c.id));
    const reg = await registerDevice(db, { customerId: c.id, macAddress: nextMac() });
    assert.ok(reg.ok);
    seen.add((await connectDevice(db, { customerId: c.id, deviceId: reg.device.id })).trialStatus);
    await use(c.id, 3600);
    seen.add(await status(c.id));
    seen.add((await buy(c.id)).trialStatus!);
    await use(c.id, 3600);
    seen.add(await status(c.id));
    assert.deepEqual([...seen].sort(), [...TRIAL_STATUSES].sort());
  });
});
