// P2-DEV-05 billing and trial entitlement engine.
// Test names start with the acceptance-row id used in docs/VERIFICATION-P2-DEV-05.md:
//   A01..A14 = the spec's "Testing requirements" acceptance table (chatgpt-spec.md, section 8),
//   E-*      = engine scope items from dev-queue.md P2-DEV-05 and defaults D4/D6/D7/D8.
// Every database test drives the real migrations + contract on in-memory PGlite. Packages are
// FICTIONAL TEST DATA inserted only into the test database; payments use the local stub
// verifier (no provider, no keys, no network). Times are whole seconds relative to BASE.
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import type { Db } from "../src/db/client.ts";
import { registerDevice, removeDevice } from "../src/db/devices.ts";
import { createPayment, ingestPaymentWebhook, recordPaymentReversal } from "../src/db/payments.ts";
import type { Entitlement, Package, RadiusSession, TrialCycle } from "../src/db/types.ts";
import {
  allocateUsage, assertCount, configureEngine, resolveEngineOptions, ENGINE_DEFAULTS, BYTES_PER_GB, BYTES_PER_KB, BYTES_PER_MB, connectOutcome, deriveLifecyclePhase,
  evaluateExpiries, getAccountBalance, gb, InvalidQuantity, isAllowedLifecycleTransition, LIFECYCLE_EDGES, LIFECYCLE_PHASES,
  mb, minutes, newlyCoveredSeconds, normalize, orderGrants, PHASE_TO_TRIAL_STATUS, recordAccountingTick,
  recordSessionInterruption, recordWanInterruption, recordWanRestored, startDeviceSession, subtract, totalLength,
  TRIAL_CYCLE_SECONDS, type GrantBalance, type LifecyclePhase, type TickResult,
} from "../src/engine/index.ts";
import { expireEntitlementTx } from "../src/db/entitlements.ts";
import type { Queryable } from "../src/db/client.ts";
import { count, createCustomer, createTestPackage, freshDb, nextMac, stubVerifier, success, webhook } from "./helpers.ts";

const BASE = Math.floor(Date.now() / 1000);
const t = (s: number) => new Date((BASE + s) * 1000);
/** valid_until as a whole-second offset from BASE, rounded up like the engine's validity boundary. */
const toBase = (d: Date) => Math.ceil(d.getTime() / 1000) - BASE;
const DAY = 86_400;
// The scenarios run on a synthetic timeline up to a few days ahead of BASE, so the engine's
// server clock is pinned 30 days ahead for this file, and the Acct-Start lag tolerance is widened
// to 31 days so those synthetic Starts (dated BASE..BASE+few days) stay inside it. The router-clock
// guard tests below pass their own `now` / tolerances per call (production defaults: 300 s each).
configureEngine({ now: () => t(30 * DAY), maxStartLagSeconds: 31 * DAY });

// ---- harness -----------------------------------------------------------------------------

interface Account { customerId: string; devices: string[] }

async function newAccount(db: Db, deviceCount = 1): Promise<Account> {
  const customer = await createCustomer(db);
  const devices: string[] = [];
  for (let i = 0; i < deviceCount; i++) {
    const r = await registerDevice(db, { customerId: customer.id, macAddress: nextMac() });
    if (!r.ok) throw new Error(r.reason);
    devices.push(r.device.id);
  }
  return { customerId: customer.id, devices };
}

/** One device's accounting session with cumulative octet counters (as a NAS reports them). */
class Sess {
  readonly db: Db;
  readonly s: RadiusSession;
  octetsIn = 0;
  constructor(db: Db, s: RadiusSession) { this.db = db; this.s = s; }
  /** Interim-Update at `at` after `bytes` more traffic on this device. */
  tick(at: number, bytes = 0): Promise<TickResult> {
    this.octetsIn += bytes;
    return recordAccountingTick(this.db, { acctUniqueId: this.s.acct_unique_id, kind: "interim", at: t(at), inputOctets: this.octetsIn, outputOctets: 0 });
  }
  stop(at: number, bytes = 0): Promise<TickResult> {
    this.octetsIn += bytes;
    return recordAccountingTick(this.db, { acctUniqueId: this.s.acct_unique_id, kind: "stop", at: t(at), inputOctets: this.octetsIn, outputOctets: 0 });
  }
}

let sessionSeq = 0;
async function connect(db: Db, a: Account, device: number, at: number): Promise<Sess> {
  const r = await startDeviceSession(db, { customerId: a.customerId, deviceId: a.devices[device], acctSessionId: `S${++sessionSeq}`, at: t(at) });
  if (!r.ok) throw new Error(`connect refused: ${r.reason} (${r.phase})`);
  return new Sess(db, r.session);
}

let refSeq = 0;
async function pay(db: Db, a: Account, pkg: Package): Promise<string> {
  const reference = `P205-${++refSeq}-${a.customerId.slice(0, 8)}`;
  await createPayment(db, { customerId: a.customerId, packageId: pkg.id, provider: "test_stub", mode: "test", reference });
  const out = await ingestPaymentWebhook(db, webhook(reference), stubVerifier({ [reference]: success(reference) }));
  assert.equal(out.result, "credited");
  return out.entitlementId!;
}

const bal = (db: Db, a: Account, at?: number) => getAccountBalance(db, a.customerId, at === undefined ? undefined : t(at));
const applied = (r: TickResult) => { assert.equal(r.status, "applied"); return r as Extract<TickResult, { status: "applied" }>; };
const ent = async (db: Db, id: string) => (await db.query<Entitlement>("SELECT * FROM entitlements WHERE id = $1", [id]))[0];
const cycles = (db: Db, a: Account) => db.query<TrialCycle>("SELECT * FROM trial_cycles WHERE customer_id = $1 ORDER BY cycle_number", [a.customerId]);

/** New account whose first 60-minute trial is fully used (phase trial_exhausted). */
async function afterFirstTrial(db: Db, deviceCount = 1): Promise<Account> {
  const a = await newAccount(db, deviceCount);
  const s = await connect(db, a, 0, 0);
  await s.stop(TRIAL_CYCLE_SECONDS);
  assert.equal((await bal(db, a)).phase, "trial_exhausted");
  return a;
}

// ---- pure functions ----------------------------------------------------------------------

describe("P2-DEV-05 pure engine functions", () => {
  it("E-D8 decimal data units: 1 KB = 1,000, 1 MB = 1,000,000, 1 GB = 1,000,000,000 bytes", () => {
    assert.equal(BYTES_PER_KB, 1_000);
    assert.equal(BYTES_PER_MB, 1_000_000);
    assert.equal(BYTES_PER_GB, 1_000_000_000);
    assert.equal(gb(2), 2_000_000_000);
    assert.equal(mb(500), 500_000_000);
    assert.equal(minutes(60), TRIAL_CYCLE_SECONDS);
    assert.equal(TRIAL_CYCLE_SECONDS, 3600);
    assert.throws(() => assertCount("x", -1), InvalidQuantity);
    assert.throws(() => assertCount("x", 1.5), InvalidQuantity);
    assert.throws(() => assertCount("x", 2 ** 53), InvalidQuantity);
  });

  it("E-INT interval union: overlaps, touching, containment and subtraction are exact", () => {
    assert.deepEqual(normalize([{ start: 5, end: 10 }, { start: 0, end: 5 }, { start: 8, end: 12 }, { start: 20, end: 20 }]), [{ start: 0, end: 12 }]);
    assert.equal(totalLength([{ start: 0, end: 600 }, { start: 300, end: 900 }]), 900);
    assert.equal(totalLength([{ start: 0, end: 300 }, { start: 600, end: 900 }]), 600);
    assert.deepEqual(subtract({ start: 0, end: 100 }, [{ start: 10, end: 20 }, { start: 50, end: 200 }]), [{ start: 0, end: 10 }, { start: 20, end: 50 }]);
    assert.equal(newlyCoveredSeconds({ start: 0, end: 600 }, [{ start: 0, end: 600 }]), 0);
    assert.equal(newlyCoveredSeconds({ start: 300, end: 900 }, [{ start: 0, end: 600 }]), 300);
    assert.equal(newlyCoveredSeconds({ start: 0, end: 900 }, [{ start: 100, end: 200 }, { start: 400, end: 500 }]), 700);
  });

  it("E-ALLOC grants are ordered paid earliest-expiry first, trial last (D4, D6)", () => {
    const g = (id: string, source: "paid" | "trial", validUntil: number | null, activatedAt = 0): GrantBalance =>
      ({ id, source, timeRemaining: 10, dataRemaining: null, validUntil, activatedAt });
    assert.deepEqual(orderGrants([g("trial", "trial", null), g("late", "paid", 700), g("early", "paid", 100), g("tie-b", "paid", 300, 5), g("tie-a", "paid", 300, 1)])
      .map((x) => x.id), ["early", "tie-a", "tie-b", "late", "trial"]);
  });

  it("E-ALLOC spill: a tick that finishes one grant carries the pro-rata residual of both dimensions to the next", () => {
    const grants: GrantBalance[] = [
      { id: "A", source: "paid", timeRemaining: 100, dataRemaining: null, validUntil: 10, activatedAt: 0 },
      { id: "B", source: "paid", timeRemaining: 500, dataRemaining: null, validUntil: 20, activatedAt: 0 },
    ];
    const r = allocateUsage(grants, { seconds: 250, bytes: 7 });
    assert.deepEqual(r.debits.map((d) => [d.grantId, d.seconds, d.exhaustedBy]), [["A", 100, "time"], ["B", 150, null]]);
    assert.equal(r.unbilledSeconds, 0);
    // Combined grant: data hits first; the residual data moves on, time was absorbed.
    // Combined grant: data hits first at 50/80 of the tick; time used up to then is
    // floor(10 * 50 / 80) = 6 s; the residual 4 s and 30 bytes move on (here: unbilled).
    const c = allocateUsage([{ id: "C", source: "paid", timeRemaining: 1000, dataRemaining: 50, validUntil: 1, activatedAt: 0 }], { seconds: 10, bytes: 80 });
    assert.deepEqual(c.debits.map((d) => [d.seconds, d.bytes, d.exhaustedBy]), [[6, 50, "data"]]);
    assert.equal(c.unbilledBytes, 30);
    assert.equal(c.unbilledSeconds, 4);
  });

  it("E-ALLOC invariant: debits never exceed usage or any remaining balance (10,000 seeded cases)", () => {
    let seed = 20261127;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    for (let i = 0; i < 10_000; i++) {
      const grants: GrantBalance[] = Array.from({ length: rnd(4) }, (_, k) => {
        const kind = rnd(3);
        return { id: `g${k}`, source: k === 3 ? "trial" : "paid", timeRemaining: kind === 1 ? null : rnd(500) + 1,
          dataRemaining: kind === 0 ? null : rnd(5000) + 1, validUntil: rnd(10), activatedAt: rnd(10) } as GrantBalance;
      });
      const usage = { seconds: rnd(1500), bytes: rnd(15000) };
      const r = allocateUsage(grants, usage);
      const sumS = r.debits.reduce((s, d) => s + d.seconds, 0);
      const sumB = r.debits.reduce((s, d) => s + d.bytes, 0);
      assert.ok(sumS + r.unbilledSeconds <= usage.seconds && sumB + r.unbilledBytes <= usage.bytes);
      for (const d of r.debits) {
        const g = grants.find((x) => x.id === d.grantId)!;
        assert.ok(g.timeRemaining === null ? d.seconds === 0 : d.seconds <= g.timeRemaining);
        assert.ok(g.dataRemaining === null ? d.bytes === 0 : d.bytes <= g.dataRemaining);
        assert.ok(Number.isSafeInteger(d.seconds) && Number.isSafeInteger(d.bytes));
      }
      assert.deepEqual(allocateUsage(grants, usage), r, "deterministic");
    }
  });

  it("E-SM lifecycle phases derive from facts and map onto the persisted trial_status", () => {
    const cases: [Parameters<typeof deriveLifecyclePhase>[0], LifecyclePhase][] = [
      [{ activePaidCount: 0, openTrial: null, trialCycleCount: 0, lastCycleNumber: null }, "new_customer"],
      [{ activePaidCount: 0, openTrial: { status: "active", cycleNumber: 1 }, trialCycleCount: 1, lastCycleNumber: 1 }, "trial_active"],
      [{ activePaidCount: 0, openTrial: null, trialCycleCount: 1, lastCycleNumber: 1 }, "trial_exhausted"],
      [{ activePaidCount: 2, openTrial: null, trialCycleCount: 1, lastCycleNumber: 1 }, "paid_active"],
      [{ activePaidCount: 0, openTrial: { status: "eligible", cycleNumber: 2 }, trialCycleCount: 2, lastCycleNumber: 2 }, "post_paid_trial_eligible"],
      [{ activePaidCount: 0, openTrial: { status: "active", cycleNumber: 2 }, trialCycleCount: 2, lastCycleNumber: 2 }, "post_paid_trial_active"],
      [{ activePaidCount: 0, openTrial: null, trialCycleCount: 3, lastCycleNumber: 3 }, "post_paid_trial_exhausted"],
    ];
    for (const [facts, phase] of cases) assert.equal(deriveLifecyclePhase(facts), phase);
    assert.deepEqual(new Set(cases.map(([, p]) => p)), new Set(LIFECYCLE_PHASES));
    assert.equal(PHASE_TO_TRIAL_STATUS.post_paid_trial_eligible, "trial_eligible");
    assert.equal(connectOutcome("trial_exhausted"), "payment_required");
    assert.equal(connectOutcome("post_paid_trial_eligible"), "starts_trial");
  });

  it("E-SM forbids every path to a trial not earned by first registration or paid exhaustion", () => {
    for (const [from, to] of [
      ["trial_exhausted", "trial_active"], ["trial_exhausted", "post_paid_trial_eligible"], ["trial_exhausted", "post_paid_trial_active"],
      ["post_paid_trial_exhausted", "post_paid_trial_eligible"], ["post_paid_trial_exhausted", "post_paid_trial_active"],
      ["trial_active", "post_paid_trial_eligible"], ["new_customer", "post_paid_trial_eligible"], ["new_customer", "trial_exhausted"],
    ] as [LifecyclePhase, LifecyclePhase][]) {
      assert.equal(isAllowedLifecycleTransition(from, to), false, `${from} -> ${to}`);
    }
    for (const e of LIFECYCLE_EDGES) assert.ok(isAllowedLifecycleTransition(e.from, e.to));
  });
});

// ---- acceptance table --------------------------------------------------------------------

describe("P2-DEV-05 spec acceptance table (engine, no live radio)", () => {
  let db: Db;
  before(async () => { db = await freshDb(); });

  it("A01 new customer connects: first registration + device authentication starts the 60-minute trial", async () => {
    const a = await newAccount(db);
    assert.equal((await bal(db, a)).phase, "new_customer");
    const r = await startDeviceSession(db, { customerId: a.customerId, deviceId: a.devices[0], acctSessionId: "A01", at: t(0) });
    assert.ok(r.ok);
    assert.equal(r.startedTrialCycle, 1);
    const b = await bal(db, a);
    assert.equal(b.phase, "trial_active");
    assert.equal(b.trialStatus, "free_trial");
    assert.equal(b.trialSecondsRemaining, 3600);
    assert.equal(b.accessAllowed, true);
    // A repeated Acct-Start is idempotent: no second session, no second trial.
    const again = await startDeviceSession(db, { customerId: a.customerId, deviceId: a.devices[0], acctSessionId: "A01", at: t(0) });
    assert.ok(again.ok && again.duplicate);
    assert.equal((await cycles(db, a)).length, 1);
  });

  it("A02 customer disconnects after 20 minutes: 40 minutes remain", async () => {
    const a = await newAccount(db);
    const s = await connect(db, a, 0, 0);
    await s.tick(600);
    const stop = applied(await s.stop(1200));
    assert.equal(stop.accountSeconds, 600);
    assert.equal((await bal(db, a)).trialSecondsRemaining, 2400);
  });

  it("A03 customer reconnects tomorrow (and days later): the remaining 40 minutes, not a fresh hour", async () => {
    const a = await newAccount(db);
    await (await connect(db, a, 0, 0)).stop(1200);
    const next = await connect(db, a, 0, DAY + 30);
    let b = await bal(db, a);
    assert.equal(b.trialSecondsRemaining, 2400);
    assert.equal(b.phase, "trial_active");
    applied(await next.stop(DAY + 30 + 600));
    await connect(db, a, 0, 3 * DAY);
    b = await bal(db, a);
    assert.equal(b.trialSecondsRemaining, 1800);
    assert.equal((await cycles(db, a)).length, 1, "no daily reset: still trial cycle 1");
  });

  it("A04 trial expires: access blocked, and stays blocked the next day while unpaid", async () => {
    const a = await newAccount(db);
    const s = await connect(db, a, 0, 0);
    await s.tick(3000);
    const last = applied(await s.tick(3700));
    assert.equal(last.accountSeconds, 700);
    assert.deepEqual(last.debits.map((d) => d.seconds), [600]);
    assert.equal(last.unbilledSeconds, 100);
    assert.equal(last.phase, "trial_exhausted");
    assert.equal(last.disconnectRequired, true);
    for (const day of [0, 1, 2]) {
      const r = await startDeviceSession(db, { customerId: a.customerId, deviceId: a.devices[0], acctSessionId: `A04-${day}`, at: t(4000 + day * DAY) });
      assert.equal(r.ok, false);
      assert.equal(!r.ok && r.reason, "payment_required");
    }
    assert.equal((await cycles(db, a)).length, 1);
  });

  it("A05 customer changes MAC: replacing the device cannot reset the account's trial", async () => {
    const a = await afterFirstTrial(db);
    await removeDevice(db, { deviceId: a.devices[0], reason: "phone MAC randomised (test)" });
    const r = await registerDevice(db, { customerId: a.customerId, macAddress: nextMac() });
    assert.ok(r.ok);
    const s = await startDeviceSession(db, { customerId: a.customerId, deviceId: r.device.id, acctSessionId: "A05", at: t(5000) });
    assert.equal(s.ok, false);
    assert.equal((await cycles(db, a)).length, 1);
    assert.equal((await bal(db, a)).phase, "trial_exhausted");
  });

  it("A06 third device attempts connection: registration rejected (2-device limit), no session possible", async () => {
    const a = await newAccount(db, 2);
    const third = await registerDevice(db, { customerId: a.customerId, macAddress: nextMac() });
    assert.equal(third.ok, false);
    assert.equal(!third.ok && third.reason, "device_limit_reached");
    assert.equal(await count(db, "SELECT count(*) AS n FROM registered_devices WHERE customer_id = $1 AND status = 'active'", [a.customerId]), 2);
  });

  it("A07 payment succeeds (local test double): exactly the purchased package is activated, never a trial", async () => {
    const a = await afterFirstTrial(db);
    const pkg = await createTestPackage(db, { type: "combined", timeSeconds: 6 * 3600, dataBytes: gb(2), validitySeconds: 7 * DAY });
    const id = await pay(db, a, pkg);
    const e = await ent(db, id);
    assert.equal(e.source_type, "paid");
    assert.equal(e.package_id, pkg.id);
    assert.equal(e.time_allowance_seconds, 21_600);
    assert.equal(e.data_allowance_bytes, 2_000_000_000);
    const b = await bal(db, a);
    assert.equal(b.phase, "paid_active");
    assert.equal(b.paidSecondsRemaining, 21_600);
    assert.equal(b.paidBytesRemaining, 2_000_000_000);
    assert.equal((await cycles(db, a)).length, 1, "payment never issues a trial");
    assert.ok((await startDeviceSession(db, { customerId: a.customerId, deviceId: a.devices[0], acctSessionId: "A07", at: t(4000) })).ok);
  });

  it("A08 payment webhook is duplicated (sequential and concurrent): no duplicate credit", async () => {
    const a = await afterFirstTrial(db);
    const pkg = await createTestPackage(db, { type: "time", timeSeconds: 3600 });
    const reference = `A08-${a.customerId.slice(0, 8)}`;
    await createPayment(db, { customerId: a.customerId, packageId: pkg.id, provider: "test_stub", mode: "test", reference });
    const verify = stubVerifier({ [reference]: success(reference) });
    const results = await Promise.all([1, 2, 3].map(() => ingestPaymentWebhook(db, webhook(reference), verify)));
    const again = await ingestPaymentWebhook(db, webhook(reference), verify);
    assert.deepEqual([...results.map((r) => r.result), again.result].sort(),
      ["credited", "duplicate_ignored", "duplicate_ignored", "duplicate_ignored"]);
    assert.equal(await count(db, "SELECT count(*) AS n FROM entitlements WHERE customer_id = $1 AND source_type = 'paid'", [a.customerId]), 1);
    assert.equal(await count(db, "SELECT count(*) AS n FROM entitlement_ledger WHERE customer_id = $1 AND entry_type = 'credit' AND payment_transaction_id IS NOT NULL", [a.customerId]), 1);
    assert.equal((await bal(db, a)).paidSecondsRemaining, 3600);
  });

  it("A09 payment fails: no access granted, no entitlement, no trial", async () => {
    const a = await afterFirstTrial(db);
    const pkg = await createTestPackage(db, { type: "time" });
    const reference = `A09-${a.customerId.slice(0, 8)}`;
    await createPayment(db, { customerId: a.customerId, packageId: pkg.id, provider: "test_stub", mode: "test", reference });
    const out = await ingestPaymentWebhook(db, webhook(reference), stubVerifier({ [reference]: { status: "failed", reference, amountMinor: 12345, currency: "NGN" } }));
    assert.equal(out.result, "rejected_verification");
    assert.equal(await count(db, "SELECT count(*) AS n FROM entitlements WHERE customer_id = $1 AND source_type = 'paid'", [a.customerId]), 0);
    const r = await startDeviceSession(db, { customerId: a.customerId, deviceId: a.devices[0], acctSessionId: "A09", at: t(4000) });
    assert.equal(r.ok, false);
    assert.equal((await bal(db, a)).phase, "trial_exhausted");
  });

  it("A10 data allowance reaches zero (exact decimal boundary, two devices): access suspended", async () => {
    const a = await afterFirstTrial(db, 2);
    const id = await pay(db, a, await createTestPackage(db, { type: "data", dataBytes: mb(500), validitySeconds: 7 * DAY }));
    const d1 = await connect(db, a, 0, 4000);
    const d2 = await connect(db, a, 1, 4000);
    applied(await d1.tick(4300, mb(200)));
    const near = applied(await d2.tick(4300, mb(300) - 1));
    assert.equal(near.phase, "paid_active");
    assert.equal((await bal(db, a)).paidBytesRemaining, 1, "1 byte left: 499,999,999 of 500,000,000 used");
    const zero = applied(await d1.tick(4600, 1));
    assert.equal(zero.debits[0].exhaustedBy, "data");
    assert.equal(zero.disconnectRequired, true);
    const e = await ent(db, id);
    assert.equal(e.status, "exhausted");
    assert.equal(e.ended_reason, "data_exhausted");
    assert.equal(e.data_used_bytes, 500_000_000);
  });

  it("A11 Airtel fails and Starlink takes over (engine side): a failover with service kept is logged and billing is unchanged", async () => {
    const a = await afterFirstTrial(db);
    await pay(db, a, await createTestPackage(db, { type: "time", timeSeconds: 7200 }));
    const s = await connect(db, a, 0, 4000);
    await recordWanInterruption(db, { interruptionId: `A11-${a.customerId}`, wanLabel: "airtel", startedAt: t(4100), serviceInterrupted: false });
    const r = applied(await s.tick(4600));
    assert.equal(r.accountSeconds, 600, "service stayed up on Starlink, so all connected time counts");
    assert.equal((await bal(db, a)).paidSecondsRemaining, 6600);
  });

  it("A12 WAN changes: an interrupted session keeps the unused time and data balances; late packets are ignored", async () => {
    const a = await afterFirstTrial(db);
    await pay(db, a, await createTestPackage(db, { type: "combined", timeSeconds: 7200, dataBytes: gb(1) }));
    const s = await connect(db, a, 0, 4000);
    applied(await s.tick(4600, mb(100)));
    const before = await bal(db, a);
    assert.equal(before.paidSecondsRemaining, 6600);
    assert.equal(before.paidBytesRemaining, 900_000_000);
    // WAN drops; the NAS loses the session (no Acct-Stop). Closed at its last accounted point.
    const closed = await recordSessionInterruption(db, { acctUniqueId: s.s.acct_unique_id, reason: "wan_outage" });
    assert.equal(closed.status, "closed");
    assert.deepEqual(closed.closedAt, t(4600));
    assert.equal((await recordSessionInterruption(db, { acctUniqueId: s.s.acct_unique_id, reason: "wan_outage" })).status, "already_closed");
    // A late interim for the dead session (counters from after the outage) is ignored.
    assert.equal((await s.tick(9000, mb(50))).status, "session_closed");
    let b = await bal(db, a);
    assert.equal(b.paidSecondsRemaining, 6600);
    assert.equal(b.paidBytesRemaining, 900_000_000);
    // Reconnects on the other WAN (new session, new IP): balances carry on.
    const s2 = await connect(db, a, 0, 9000);
    applied(await s2.tick(9300, mb(10)));
    b = await bal(db, a);
    assert.equal(b.paidSecondsRemaining, 6300);
    assert.equal(b.paidBytesRemaining, 890_000_000);
  });

  it("A13 paid package is exhausted: the next 60-minute trial becomes available (and starts on connect)", async () => {
    const a = await afterFirstTrial(db);
    const id = await pay(db, a, await createTestPackage(db, { type: "time", timeSeconds: 1800 }));
    const s = await connect(db, a, 0, 4000);
    const r = applied(await s.tick(5800));
    assert.equal(r.laterTrialIssued, true);
    assert.equal(r.phase, "post_paid_trial_eligible");
    assert.equal(r.disconnectRequired, true, "paid allowance at zero: disconnect, trial waits for the next connection");
    const c = await cycles(db, a);
    assert.equal(c.length, 2);
    assert.equal(c[1].issued_reason, "paid_allowance_exhausted");
    assert.equal(c[1].triggering_entitlement_id, id);
    assert.equal(c[1].status, "eligible");
    const next = await startDeviceSession(db, { customerId: a.customerId, deviceId: a.devices[0], acctSessionId: "A13", at: t(6000) });
    assert.ok(next.ok);
    assert.equal(next.phase, "post_paid_trial_active");
    assert.equal(next.startedTrialCycle, 2);
  });

  it("A14 next trial is exhausted: payment required again; paying restarts the cycle", async () => {
    const a = await afterFirstTrial(db);
    await pay(db, a, await createTestPackage(db, { type: "time", timeSeconds: 600 }));
    await (await connect(db, a, 0, 4000)).stop(4600);
    assert.equal((await bal(db, a)).phase, "post_paid_trial_eligible");
    const tr = await connect(db, a, 0, 5000);
    const done = applied(await tr.stop(5000 + 3600));
    assert.equal(done.phase, "post_paid_trial_exhausted");
    assert.equal(done.trialStatus, "payment_required");
    const blocked = await startDeviceSession(db, { customerId: a.customerId, deviceId: a.devices[0], acctSessionId: "A14", at: t(DAY) });
    assert.equal(blocked.ok, false);
    await pay(db, a, await createTestPackage(db, { type: "time", timeSeconds: 600 }));
    assert.equal((await bal(db, a)).phase, "paid_active");
    await (await connect(db, a, 0, 9000)).stop(9600);
    assert.equal((await bal(db, a)).phase, "post_paid_trial_eligible");
    assert.deepEqual((await cycles(db, a)).map((c) => c.cycle_number), [1, 2, 3]);
  });
});

// ---- engine scope ------------------------------------------------------------------------

describe("P2-DEV-05 account-level consumption across two devices", () => {
  let db: Db;
  let pkg: Package;
  before(async () => {
    db = await freshDb();
    pkg = await createTestPackage(db, { type: "combined", timeSeconds: 10 * 3600, dataBytes: gb(10), validitySeconds: 7 * DAY });
  });
  async function paidTwoDevices() {
    const a = await afterFirstTrial(db, 2);
    await pay(db, a, pkg);
    return a;
  }
  const used = async (a: Account) => { const b = await bal(db, a); return { s: 36_000 - b.paidSecondsRemaining, b: 10_000_000_000 - b.paidBytesRemaining }; };

  it("E-2DEV exact overlap: two devices connected for the same 10 minutes are charged 600 s once; data is summed", async () => {
    const a = await paidTwoDevices();
    const d1 = await connect(db, a, 0, 10_000);
    const d2 = await connect(db, a, 1, 10_000);
    const r1 = applied(await d1.tick(10_600, mb(100)));
    const r2 = applied(await d2.tick(10_600, mb(50)));
    assert.equal(r1.accountSeconds, 600);
    assert.equal(r2.accountSeconds, 0);
    assert.equal(r2.deviceSeconds, 600);
    assert.deepEqual(await used(a), { s: 600, b: 150_000_000 });
  });

  it("E-2DEV partial overlap: [0,600) + [300,900) charges 900 s", async () => {
    const a = await paidTwoDevices();
    const d1 = await connect(db, a, 0, 10_000);
    const d2 = await connect(db, a, 1, 10_300);
    await d1.stop(10_600);
    await d2.stop(10_900);
    assert.equal((await used(a)).s, 900);
  });

  it("E-2DEV staggered disconnect with out-of-order delivery: union is exact regardless of order", async () => {
    const a = await paidTwoDevices();
    const d1 = await connect(db, a, 0, 10_000);
    const d2 = await connect(db, a, 1, 10_600);
    // Device 2's ticks arrive before device 1's.
    await d2.tick(11_200, mb(1));
    await d2.stop(11_800, mb(1));
    await d1.tick(10_900, mb(1));
    await d1.stop(11_200, mb(1));
    assert.deepEqual(await used(a), { s: 1800, b: 4_000_000 });
  });

  it("E-2DEV non-overlapping sessions sum: [0,300) + [600,900) charges 600 s (no time while disconnected)", async () => {
    const a = await paidTwoDevices();
    await (await connect(db, a, 0, 10_000)).stop(10_300);
    await (await connect(db, a, 1, 10_600)).stop(10_900);
    assert.equal((await used(a)).s, 600);
  });

  it("E-2DEV concurrent ticks from both devices never double-count (transactional, customer row locked)", async () => {
    const a = await paidTwoDevices();
    const d1 = await connect(db, a, 0, 10_000);
    const d2 = await connect(db, a, 1, 10_000);
    const rs = await Promise.all([d1.tick(10_600, mb(7)), d2.tick(10_600, mb(3))]);
    assert.equal(rs.map((r) => applied(r).accountSeconds).reduce((x, y) => x + y, 0), 600);
    assert.deepEqual(await used(a), { s: 600, b: 10_000_000 });
  });

  it("E-IDEM duplicate and stale accounting ticks (sequential and concurrent) never double-deduct", async () => {
    const a = await paidTwoDevices();
    const d1 = await connect(db, a, 0, 10_000);
    const tick = () => recordAccountingTick(db, { acctUniqueId: d1.s.acct_unique_id, kind: "interim", at: t(10_600), inputOctets: mb(5), outputOctets: 0 });
    const rs = await Promise.all([tick(), tick(), tick()]);
    assert.deepEqual(rs.map((r) => r.status).sort(), ["applied", "duplicate", "duplicate"]);
    assert.equal((await tick()).status, "duplicate");
    const stale = await recordAccountingTick(db, { acctUniqueId: d1.s.acct_unique_id, kind: "interim", at: t(10_300), inputOctets: mb(2), outputOctets: 0 });
    assert.equal(stale.status, "stale");
    // Counters that go backwards never credit or debit.
    const back = applied(await recordAccountingTick(db, { acctUniqueId: d1.s.acct_unique_id, kind: "stop", at: t(10_700), inputOctets: mb(1), outputOctets: 0 }));
    assert.equal(back.dataBytes, 0);
    assert.equal((await recordAccountingTick(db, { acctUniqueId: d1.s.acct_unique_id, kind: "stop", at: t(10_700), inputOctets: mb(9), outputOctets: 0 })).status, "session_closed");
    assert.deepEqual(await used(a), { s: 700, b: 5_000_000 });
    assert.equal(await count(db, "SELECT count(*) AS n FROM usage_records WHERE radius_session_id = $1", [d1.s.id]), 2);
  });

  it("E-AUDIT every debit is an append-only ledger row linked to its usage record; counters match the ledger", async () => {
    const a = await paidTwoDevices();
    const d1 = await connect(db, a, 0, 10_000);
    await d1.tick(10_600, mb(42));
    const [row] = await db.query<{ t: number; d: number; used_t: number; used_d: number }>(
      `SELECT (-sum(l.time_seconds_delta) FILTER (WHERE l.entry_type = 'debit_time'))::bigint AS t,
              (-sum(l.data_bytes_delta) FILTER (WHERE l.entry_type = 'debit_data'))::bigint AS d,
              max(e.time_used_seconds) AS used_t, max(e.data_used_bytes) AS used_d
         FROM entitlement_ledger l JOIN entitlements e ON e.id = l.entitlement_id
        WHERE l.customer_id = $1 AND e.source_type = 'paid' AND l.usage_record_id IS NOT NULL`, [a.customerId]);
    assert.deepEqual(row, { t: 600, d: 42_000_000, used_t: 600, used_d: 42_000_000 });
  });
});

describe("P2-DEV-05 packages, validity and stacking (D4, D6, D7)", () => {
  let db: Db;
  before(async () => { db = await freshDb(); });

  it("E-TIME time-only package: exhausts exactly at its seconds; data is not limited", async () => {
    const a = await afterFirstTrial(db);
    const id = await pay(db, a, await createTestPackage(db, { type: "time", timeSeconds: 3 * 3600 }));
    const s = await connect(db, a, 0, 4000);
    const mid = applied(await s.tick(4000 + 3 * 3600 - 1, gb(5)));
    assert.equal(mid.phase, "paid_active");
    assert.equal(mid.debits[0].bytes, 0);
    const end = applied(await s.tick(4000 + 3 * 3600));
    assert.equal(end.debits[0].exhaustedBy, "time");
    assert.equal((await ent(db, id)).ended_reason, "time_exhausted");
  });

  it("E-COMB combined package: the TIME limit hits first and ends the grant with data left", async () => {
    const a = await afterFirstTrial(db);
    const id = await pay(db, a, await createTestPackage(db, { type: "combined", timeSeconds: 6 * 3600, dataBytes: gb(2) }));
    const s = await connect(db, a, 0, 4000);
    const r = applied(await s.tick(4000 + 6 * 3600, mb(700)));
    assert.equal(r.debits[0].exhaustedBy, "time");
    const e = await ent(db, id);
    assert.equal(e.ended_reason, "time_exhausted");
    assert.equal(e.data_used_bytes, 700_000_000);
    assert.equal(r.phase, "post_paid_trial_eligible");
  });

  it("E-COMB combined package: the DATA limit hits first and ends the grant with time left", async () => {
    const a = await afterFirstTrial(db, 2);
    const id = await pay(db, a, await createTestPackage(db, { type: "combined", timeSeconds: 6 * 3600, dataBytes: gb(2) }));
    const d1 = await connect(db, a, 0, 4000);
    const d2 = await connect(db, a, 1, 4000);
    applied(await d1.tick(4600, gb(1)));
    const r = applied(await d2.tick(4600, gb(1)));
    assert.equal(r.debits[0].exhaustedBy, "data");
    const e = await ent(db, id);
    assert.equal(e.ended_reason, "data_exhausted");
    assert.equal(e.time_used_seconds, 600);
    assert.equal(e.data_used_bytes, 2_000_000_000);
    assert.equal(r.phase, "post_paid_trial_eligible");
  });

  it("E-VALID validity expiry before allowance exhaustion: expired by the sweep, NO trial earned (D7)", async () => {
    const a = await afterFirstTrial(db);
    const id = await pay(db, a, await createTestPackage(db, { type: "time", timeSeconds: 6 * 3600, validitySeconds: DAY }));
    await (await connect(db, a, 0, 4000)).stop(4600);
    const e = await ent(db, id);
    const after = new Date(e.valid_until!.getTime() + 1000);
    const out = await evaluateExpiries(db, after, { customerId: a.customerId });
    assert.deepEqual(out.map((o) => [o.expiredGrantIds, o.phaseBefore, o.phaseAfter]), [[[id], "paid_active", "trial_exhausted"]]);
    assert.equal((await ent(db, id)).ended_reason, "validity_expired");
    assert.equal((await cycles(db, a)).length, 1, "validity expiry never earns a trial");
    assert.deepEqual(await evaluateExpiries(db, after, { customerId: a.customerId }), [], "re-running the sweep is a no-op");
    const r = await startDeviceSession(db, { customerId: a.customerId, deviceId: a.devices[0], acctSessionId: "VALID", at: after });
    assert.equal(r.ok, false);
  });

  it("E-VALID expiry keeps a still-valid stacked grant's balance untouched", async () => {
    const a = await afterFirstTrial(db);
    const short = await pay(db, a, await createTestPackage(db, { type: "time", timeSeconds: 3600, validitySeconds: DAY }));
    const long = await pay(db, a, await createTestPackage(db, { type: "data", dataBytes: gb(1), validitySeconds: 7 * DAY }));
    const s = await connect(db, a, 0, 4000);
    applied(await s.tick(4600, mb(100)));
    const after = new Date((await ent(db, short)).valid_until!.getTime() + 1000);
    await evaluateExpiries(db, after, { customerId: a.customerId });
    assert.equal((await ent(db, short)).status, "expired");
    const l = await ent(db, long);
    assert.equal(l.status, "active");
    assert.equal(l.data_used_bytes, 0, "usage went to the earliest-expiring grant only");
    assert.equal((await bal(db, a)).phase, "paid_active");
  });

  it("E-REFUND refund / payment reversal revokes the unused allowance and does NOT earn a trial (D7)", async () => {
    const a = await afterFirstTrial(db);
    const pkg = await createTestPackage(db, { type: "time", timeSeconds: 3600 });
    const id = await pay(db, a, pkg);
    await (await connect(db, a, 0, 4000)).stop(4600);
    const e = await ent(db, id);
    const out = await recordPaymentReversal(db, { chargeId: e.payment_transaction_id!, reference: `REF-${id.slice(0, 8)}`, reason: "test refund" });
    assert.equal(out.revokedEntitlementId, id);
    assert.equal((await ent(db, id)).ended_reason, "reversed");
    const b = await bal(db, a);
    assert.equal(b.phase, "trial_exhausted");
    assert.equal(b.paidSecondsRemaining, 0);
    assert.equal((await cycles(db, a)).length, 1);
  });

  it("E-D4 stacked packages: earliest-expiring consumed first, a tick spills across the boundary, trial only after the LAST", async () => {
    const a = await afterFirstTrial(db);
    const longer = await pay(db, a, await createTestPackage(db, { type: "time", timeSeconds: 1200, validitySeconds: 7 * DAY }));
    const sooner = await pay(db, a, await createTestPackage(db, { type: "time", timeSeconds: 600, validitySeconds: DAY }));
    const s = await connect(db, a, 0, 4000);
    const spill = applied(await s.tick(4900));
    assert.deepEqual(spill.debits.map((d) => [d.grantId, d.seconds, d.exhaustedBy]), [[sooner, 600, "time"], [longer, 300, null]]);
    assert.equal(spill.laterTrialIssued, false, "another paid grant is still active");
    assert.equal(spill.phase, "paid_active");
    assert.equal((await cycles(db, a)).length, 1);
    const last = applied(await s.tick(5900));
    assert.deepEqual(last.debits.map((d) => [d.grantId, d.seconds]), [[longer, 900]]);
    assert.equal(last.unbilledSeconds, 100);
    assert.equal(last.laterTrialIssued, true);
    assert.equal((await cycles(db, a))[1].triggering_entitlement_id, longer);
  });

  it("E-D6 paying while trial-eligible keeps that trial: no duplicate trial when the new package runs out", async () => {
    const a = await afterFirstTrial(db);
    await pay(db, a, await createTestPackage(db, { type: "time", timeSeconds: 300 }));
    await (await connect(db, a, 0, 4000)).stop(4300);
    assert.equal((await bal(db, a)).phase, "post_paid_trial_eligible");
    await pay(db, a, await createTestPackage(db, { type: "time", timeSeconds: 300 }));
    let b = await bal(db, a);
    assert.equal(b.phase, "paid_active");
    assert.deepEqual(b.openTrial, { cycleNumber: 2, status: "eligible", remainingSeconds: 3600 });
    const s = await connect(db, a, 0, 5000);
    const r = applied(await s.tick(5300));
    assert.equal(r.laterTrialIssued, false, "the kept trial is not duplicated");
    assert.equal(r.phase, "post_paid_trial_eligible");
    assert.equal((await cycles(db, a)).length, 2);
    b = await bal(db, a);
    assert.equal(b.trialSecondsRemaining, 3600);
  });

  it("E-D6 paying during an active trial: paid is used first, then the kept trial resumes in the same tick", async () => {
    const a = await newAccount(db);
    const s = await connect(db, a, 0, 0);
    await s.tick(1200);
    await pay(db, a, await createTestPackage(db, { type: "time", timeSeconds: 600 }));
    assert.equal((await bal(db, a)).phase, "paid_active");
    const r = applied(await s.tick(2000));
    assert.deepEqual(r.debits.map((d) => [d.source, d.seconds, d.exhaustedBy]), [["paid", 600, "time"], ["trial", 200, null]]);
    assert.equal(r.phase, "trial_active");
    assert.equal(r.laterTrialIssued, false);
    assert.equal((await bal(db, a)).trialSecondsRemaining, 3600 - 1200 - 200);
  });

  it("E-ORDER paying before the first connection: paid used first and the first trial is still owed", async () => {
    const a = await newAccount(db);
    await pay(db, a, await createTestPackage(db, { type: "time", timeSeconds: 600 }));
    const s = await connect(db, a, 0, 0);
    assert.equal((await cycles(db, a)).length, 0);
    const r = applied(await s.stop(600));
    assert.equal(r.phase, "new_customer");
    const again = await startDeviceSession(db, { customerId: a.customerId, deviceId: a.devices[0], acctSessionId: "ORDER", at: t(700) });
    assert.ok(again.ok);
    assert.equal(again.startedTrialCycle, 1);
    assert.equal(again.phase, "trial_active");
  });
});

describe("P2-DEV-05 WAN / session interruption", () => {
  let db: Db;
  before(async () => { db = await freshDb(); });

  it("E-WAN seconds inside a recorded service-interrupting WAN outage are never charged (two devices)", async () => {
    const a = await afterFirstTrial(db, 2);
    await pay(db, a, await createTestPackage(db, { type: "time", timeSeconds: 7200 }));
    const d1 = await connect(db, a, 0, 10_000);
    const d2 = await connect(db, a, 1, 10_000);
    const id = `WAN-${a.customerId}`;
    assert.deepEqual(await recordWanInterruption(db, { interruptionId: id, wanLabel: "airtel", startedAt: t(10_200), serviceInterrupted: true }), { duplicate: false });
    assert.deepEqual(await recordWanInterruption(db, { interruptionId: id, wanLabel: "airtel", startedAt: t(10_200), serviceInterrupted: true }), { duplicate: true });
    // While the outage is still open, ticks charge only up to its start.
    assert.equal(applied(await d1.tick(10_300)).accountSeconds, 200);
    await recordWanRestored(db, { interruptionId: id, wanLabel: "airtel", restoredAt: t(10_500) });
    assert.deepEqual(await recordWanRestored(db, { interruptionId: id, wanLabel: "airtel", restoredAt: t(10_500) }), { duplicate: true });
    assert.equal(applied(await d1.tick(10_600)).accountSeconds, 100);
    assert.equal(applied(await d2.tick(10_600)).accountSeconds, 0);
    assert.equal((await bal(db, a)).paidSecondsRemaining, 7200 - 300, "600 s connected, 300 s inside the outage");
  });

  it("E-WAN an abrupt session interruption preserves the trial balance across the reconnect", async () => {
    const a = await newAccount(db);
    const s = await connect(db, a, 0, 0);
    await s.tick(900);
    await recordSessionInterruption(db, { acctUniqueId: s.s.acct_unique_id, reason: "session_interrupted" });
    assert.equal((await s.stop(5000)).status, "session_closed", "a late Acct-Stop cannot charge the downtime");
    assert.equal((await bal(db, a)).trialSecondsRemaining, 2700);
    const s2 = await connect(db, a, 0, 6000);
    applied(await s2.stop(6300));
    assert.equal((await bal(db, a)).trialSecondsRemaining, 2400);
  });
});

// ---- SWE review fixes (review of 1b6655b, repro /workspace/review-p2dev05/repro.ts) --------

describe("P2-DEV-05 SWE review regressions", () => {
  let db: Db;
  before(async () => { db = await freshDb(); });

  it("E-SWE1 D6 single-tick vs split-tick equivalence: paid 600 s + kept trial 600 s, 1,300 s used, no cycle-2 trial either way", async () => {
    const pkg = await createTestPackage(db, { type: "time", timeSeconds: 600, validitySeconds: 7 * DAY });
    const outcomes: unknown[] = [];
    for (const split of [false, true]) {
      const a = await newAccount(db);
      const s = await connect(db, a, 0, 0);
      await s.tick(3000);
      assert.equal((await bal(db, a)).trialSecondsRemaining, 600);
      await pay(db, a, pkg);
      const results = split ? [await s.tick(3600), await s.tick(4300)] : [await s.tick(4300)];
      const r = applied(results[results.length - 1]);
      const b = await bal(db, a);
      const charged = results.reduce((n, x) => n + applied(x).debits.reduce((m, d) => m + d.seconds, 0), 0);
      outcomes.push({
        phase: b.phase, trialStatus: b.trialStatus, laterTrialIssued: results.some((x) => applied(x).laterTrialIssued),
        cycles: (await cycles(db, a)).map((c) => [c.cycle_number, c.status]), charged, unbilled: r.unbilledSeconds,
      });
    }
    assert.deepEqual(outcomes[0], outcomes[1], "one 1,300 s tick == 600 s + 700 s ticks");
    assert.deepEqual(outcomes[0], {
      phase: "trial_exhausted", trialStatus: "payment_required", laterTrialIssued: false,
      cycles: [[1, "exhausted"]], charged: 1200, unbilled: 100,
    });
  });

  it("E-SWE2a router clock ahead: a future interim is rejected and audited, charges nothing, and later real packets still account", async () => {
    const a = await newAccount(db);
    const s = await connect(db, a, 0, 0);
    const opts = { now: () => t(100) };
    const future = await recordAccountingTick(db, { acctUniqueId: s.s.acct_unique_id, kind: "interim", at: t(DAY), inputOctets: mb(1), outputOctets: 0 }, opts);
    assert.equal(future.status, "rejected_future_timestamp");
    assert.equal(future.status === "rejected_future_timestamp" && future.sessionClosed, false);
    assert.equal((await bal(db, a)).trialSecondsRemaining, 3600, "nothing charged");
    const [audit] = await db.query<{ action: string; actor_type: string; after_state: Record<string, unknown> }>(
      "SELECT action, actor_type, after_state FROM audit_logs WHERE entity_id = $1", [s.s.id]);
    assert.equal(audit.action, "accounting.future_timestamp_rejected");
    assert.equal(audit.actor_type, "radius");
    assert.equal(audit.after_state.max_clock_skew_seconds, ENGINE_DEFAULTS.maxClockSkewSeconds);
    // Within tolerance (server now 100 s, tolerance 300 s): accepted.
    const real = applied(await recordAccountingTick(db, { acctUniqueId: s.s.acct_unique_id, kind: "interim", at: t(300), inputOctets: mb(1), outputOctets: 0 }, opts));
    assert.equal(real.accountSeconds, 300);
    assert.equal(real.dataBytes, 1_000_000);
    assert.equal((await bal(db, a)).trialSecondsRemaining, 3300);
    // Just past the tolerance is rejected; configurable tolerance.
    assert.equal((await recordAccountingTick(db, { acctUniqueId: s.s.acct_unique_id, kind: "interim", at: t(401), inputOctets: mb(1), outputOctets: 0 }, opts)).status, "rejected_future_timestamp");
    assert.equal((await recordAccountingTick(db, { acctUniqueId: s.s.acct_unique_id, kind: "interim", at: t(401), inputOctets: mb(1), outputOctets: 0 }, { ...opts, maxClockSkewSeconds: 301 })).status, "applied");
  });

  it("E-SWE2a a future-dated Stop closes the session at its watermark; a future Acct-Start is refused", async () => {
    const a = await newAccount(db);
    const s = await connect(db, a, 0, 0);
    await s.tick(600);
    const opts = { now: () => t(700) };
    const r = await recordAccountingTick(db, { acctUniqueId: s.s.acct_unique_id, kind: "stop", at: t(5 * DAY), inputOctets: 0, outputOctets: 0 }, opts);
    assert.equal(r.status, "rejected_future_timestamp");
    assert.equal(r.status === "rejected_future_timestamp" && r.sessionClosed, true);
    const [row] = await db.query<RadiusSession>("SELECT * FROM radius_sessions WHERE id = $1", [s.s.id]);
    assert.equal(row.status, "stopped");
    assert.deepEqual(row.stopped_at, t(600));
    assert.equal((await bal(db, a)).trialSecondsRemaining, 3000);
    const start = await startDeviceSession(db, { customerId: a.customerId, deviceId: a.devices[0], acctSessionId: "FUTURE", at: t(DAY) }, opts);
    assert.equal(start.ok, false);
    assert.equal(!start.ok && start.reason, "future_timestamp");
    assert.equal(await count(db, "SELECT count(*) AS n FROM audit_logs WHERE action = 'accounting.future_timestamp_rejected' AND (entity_id = $1 OR entity_id = $2)", [s.s.id, a.devices[0]]), 2);
  });

  it("E-SWE2b a Stop older than the last interim closes the session at the watermark with zero extra time", async () => {
    const a = await newAccount(db);
    const s = await connect(db, a, 0, 0);
    await s.tick(600);
    const r = await s.stop(590, mb(3));
    assert.equal(r.status, "stale_stop_closed");
    assert.deepEqual(r.status === "stale_stop_closed" && r.closedAt, t(600));
    const [row] = await db.query<RadiusSession>("SELECT * FROM radius_sessions WHERE id = $1", [s.s.id]);
    assert.equal(row.status, "stopped");
    assert.deepEqual(row.stopped_at, t(600));
    assert.equal((await bal(db, a)).trialSecondsRemaining, 3000, "only the 600 s before the watermark were charged");
    assert.equal((await s.tick(900)).status, "session_closed");
  });

  it("E-SWE3 a tick spanning valid_until is split: post-expiry seconds never hit the expired grant and earn no trial (D7)", async () => {
    const a = await afterFirstTrial(db);
    const id = await pay(db, a, await createTestPackage(db, { type: "time", timeSeconds: 600, validitySeconds: DAY }));
    const vu = toBase((await ent(db, id)).valid_until!);
    const s = await connect(db, a, 0, vu - 300);
    const r = applied(await s.tick(vu + 300));
    assert.deepEqual(r.debits.map((d) => [d.grantId, d.seconds, d.exhaustedBy]), [[id, 300, null]]);
    assert.equal(r.unbilledSeconds, 300);
    assert.deepEqual(r.expiredGrantIds, [id]);
    const e = await ent(db, id);
    assert.equal(e.status, "expired");
    assert.equal(e.ended_reason, "validity_expired");
    assert.equal(e.time_used_seconds, 300, "300 s left unused at expiry");
    assert.equal(r.laterTrialIssued, false);
    assert.equal((await cycles(db, a)).length, 1, "D7: no trial earned");
    assert.equal(r.phase, "trial_exhausted");
    assert.equal(r.disconnectRequired, true);
  });

  it("E-SWE3 the post-expiry part of a split tick rolls over to the next valid grant", async () => {
    const a = await afterFirstTrial(db);
    const shortId = await pay(db, a, await createTestPackage(db, { type: "time", timeSeconds: 600, validitySeconds: DAY }));
    const longId = await pay(db, a, await createTestPackage(db, { type: "time", timeSeconds: 3600, validitySeconds: 7 * DAY }));
    const vu = toBase((await ent(db, shortId)).valid_until!);
    const s = await connect(db, a, 0, vu - 300);
    const r = applied(await s.tick(vu + 300, mb(60)));
    assert.deepEqual(r.debits.map((d) => [d.grantId, d.seconds]), [[shortId, 300], [longId, 300]]);
    assert.equal(r.unbilledSeconds, 0);
    assert.equal((await ent(db, shortId)).ended_reason, "validity_expired");
    assert.equal((await ent(db, longId)).time_used_seconds, 300);
    assert.equal(r.phase, "paid_active");
  });

  it("E-SWE4 expireEntitlement locks the customer row before the entitlement row", async () => {
    const a = await afterFirstTrial(db);
    const id = await pay(db, a, await createTestPackage(db, { type: "time", timeSeconds: 600, validitySeconds: DAY }));
    const at = new Date((await ent(db, id)).valid_until!.getTime() + 1000);
    const locks: string[] = [];
    await db.transaction(async (tx) => {
      const spy: Queryable = {
        query: (sql, params) => {
          const m = /FROM\s+(\w+)\s+WHERE[\s\S]*FOR UPDATE/i.exec(sql);
          if (m) locks.push(m[1]);
          return tx.query(sql, params);
        },
        exec: (sql) => tx.exec(sql),
      };
      await expireEntitlementTx(spy, { entitlementId: id, at });
    });
    assert.equal(locks[0], "customers");
    assert.ok(locks.indexOf("customers") < locks.indexOf("entitlements"), `lock order ${locks.join(" -> ")}`);
    assert.equal((await ent(db, id)).ended_reason, "validity_expired");
  });

  it("E-SWE5 a service-interrupting WAN window with no recorded restore stops excluding time after maxOpenInterruptionSeconds", async () => {
    const db2 = await freshDb();
    const a = await newAccount(db2);
    const s = new Sess(db2, (await startDeviceSession(db2, { customerId: a.customerId, deviceId: a.devices[0], acctSessionId: "OPEN", at: t(0) }) as { session: RadiusSession }).session);
    await recordWanInterruption(db2, { interruptionId: "never-restored", wanLabel: "airtel", startedAt: t(100), serviceInterrupted: true });
    const r = applied(await s.tick(100 + 30 * DAY - 1));
    assert.equal(r.accountSeconds, 100 + 30 * DAY - 1 - ENGINE_DEFAULTS.maxOpenInterruptionSeconds);
    assert.equal((await bal(db2, a)).phase, "trial_exhausted", "usage is not free indefinitely");
    await db2.close();
  });

  it("E-SWE5 mixed stack: a time-only grant running out mid-tick hands the pro-rata data to the data grant", () => {
    const r = allocateUsage([
      { id: "a", source: "paid", timeRemaining: 60, dataRemaining: null, validUntil: 1, activatedAt: 0 },
      { id: "b", source: "paid", timeRemaining: null, dataRemaining: gb(5), validUntil: 2, activatedAt: 0 },
    ], { seconds: 600, bytes: gb(1) });
    assert.deepEqual(r.debits.map((d) => [d.grantId, d.seconds, d.bytes, d.exhaustedBy]), [["a", 60, 0, "time"], ["b", 0, 900_000_000, null]]);
    assert.deepEqual([r.unbilledSeconds, r.unbilledBytes], [0, 0]);
    const g = (id: string): GrantBalance => ({ id, source: "paid", timeRemaining: 10, dataRemaining: null, validUntil: 5, activatedAt: 5 });
    assert.deepEqual(orderGrants([g("b"), g("a")]).map((x) => x.id), orderGrants([g("a"), g("b")]).map((x) => x.id));
  });
  // ---- re-review of 4412f04 (repro /workspace/review-p2dev05/repro2.ts R4c) ----------------

  it("E-SWE6 a past-dated Acct-Start (30 days ago) is rejected and audited, creates no session, and leaves the balance untouched", async () => {
    const pkg = await createTestPackage(db, { type: "time", timeSeconds: 600, validitySeconds: 60 * DAY });
    const a = await afterFirstTrial(db);
    const id = await pay(db, a, pkg);
    // Production tolerance (300 s) on a server clock at t(4000), after the first trial ended at t(3600).
    const NOW = 4000;
    const opts = { now: () => t(NOW), maxStartLagSeconds: 300 };
    const balanceBefore = await bal(db, a, NOW);
    const sessionsBefore = await count(db, "SELECT count(*) AS n FROM radius_sessions WHERE customer_id = $1", [a.customerId]);
    const r = await startDeviceSession(db, { customerId: a.customerId, deviceId: a.devices[0], acctSessionId: "RTC-RESET", at: t(NOW - 30 * DAY) }, opts);
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.reason, "past_start_timestamp");
    assert.equal(await count(db, "SELECT count(*) AS n FROM radius_sessions WHERE customer_id = $1", [a.customerId]), sessionsBefore, "no session created");
    const audits = await db.query<{ actor_type: string; entity_type: string; after_state: Record<string, unknown> }>(
      "SELECT actor_type, entity_type, after_state FROM audit_logs WHERE action = 'accounting.past_start_timestamp_rejected' AND entity_id = $1", [a.devices[0]]);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].actor_type, "radius");
    assert.equal(audits[0].entity_type, "registered_devices");
    assert.equal(audits[0].after_state.packet, "start");
    assert.equal(audits[0].after_state.customer_id, a.customerId);
    assert.equal(audits[0].after_state.reported_at, t(NOW - 30 * DAY).toISOString());
    assert.equal(audits[0].after_state.server_now, t(NOW).toISOString());
    assert.equal(audits[0].after_state.max_start_lag_seconds, 300);
    assert.deepEqual(await bal(db, a, NOW), balanceBefore, "balance untouched");
    assert.equal((await ent(db, id)).time_used_seconds, 0, "zero deduction from the paid grant");
    // The next, correctly timed Acct-Start (same Acct-Session-Id) succeeds and accounts normally.
    const ok = await startDeviceSession(db, { customerId: a.customerId, deviceId: a.devices[0], acctSessionId: "RTC-RESET", at: t(NOW) }, opts);
    assert.equal(ok.ok, true);
    assert.equal(ok.ok && ok.duplicate, false, "a fresh session, not a replay of the rejected Start");
    const s = new Sess(db, (ok as { session: RadiusSession }).session);
    assert.deepEqual(s.s.started_at, t(NOW));
    const tick = applied(await recordAccountingTick(db, { acctUniqueId: s.s.acct_unique_id, kind: "interim", at: t(NOW + 300), inputOctets: 0, outputOctets: 0 }, { ...opts, now: () => t(NOW + 300) }));
    assert.equal(tick.accountSeconds, 300, "only the 300 s since the real Start");
    assert.deepEqual(tick.debits.map((d) => [d.grantId, d.seconds]), [[id, 300]]);
    assert.equal((await ent(db, id)).time_used_seconds, 300);
    assert.equal(tick.phase, "paid_active");
  });

  it("E-SWE6 a past-dated Acct-Start on a brand-new account starts no trial; the lag bound is inclusive and configurable", async () => {
    const a = await newAccount(db);
    const opts = { now: () => t(1000), maxStartLagSeconds: 300 };
    const start = (acctSessionId: string, at: number, o: Parameters<typeof startDeviceSession>[2] = opts) =>
      startDeviceSession(db, { customerId: a.customerId, deviceId: a.devices[0], acctSessionId, at: t(at) }, o);
    const before = await bal(db, a, 1000);
    const r = await start("PAST", 699);
    assert.equal(!r.ok && r.reason, "past_start_timestamp");
    assert.deepEqual(await bal(db, a, 1000), before, "no trial cycle started, nothing written");
    assert.equal((await cycles(db, a)).length, 0);
    assert.equal((await start("PAST", 699, { ...opts, maxStartLagSeconds: 301 })).ok, true, "configurable tolerance");
    assert.equal((await start("EDGE", 700)).ok, true, "exactly server now - maxStartLagSeconds is accepted");
    assert.equal(await count(db, "SELECT count(*) AS n FROM audit_logs WHERE action = 'accounting.past_start_timestamp_rejected' AND entity_id = $1", [a.devices[0]]), 1);
  });

  it("E-SWE6 maxStartLagSeconds defaults to maxClockSkewSeconds (300 s)", () => {
    const restore = configureEngine({ maxStartLagSeconds: undefined, maxClockSkewSeconds: undefined });
    try {
      assert.equal(resolveEngineOptions().maxStartLagSeconds, 300);
      assert.equal(resolveEngineOptions().maxStartLagSeconds, ENGINE_DEFAULTS.maxClockSkewSeconds);
      assert.equal(resolveEngineOptions({ maxClockSkewSeconds: 120 }).maxStartLagSeconds, 120);
      assert.equal(resolveEngineOptions({ maxClockSkewSeconds: 120, maxStartLagSeconds: 900 }).maxStartLagSeconds, 900);
      assert.throws(() => resolveEngineOptions({ maxStartLagSeconds: -1 }));
    } finally { restore(); }
  });
});
