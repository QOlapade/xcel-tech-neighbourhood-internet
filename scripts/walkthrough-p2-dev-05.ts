// Scripted end-to-end walkthrough for P2-DEV-05 (billing and trial entitlement engine).
//
//   npm run walkthrough:p2dev05
//
// Sections 1-8 cover the engine scope; section 9 covers the SWE review fixes.
//
// Runs against a FRESH in-memory PGlite database (all migrations + illustrative seed). The
// packages it buys are FICTIONAL TEST DATA inserted only into that throwaway database, and
// payments go through the local stub verifier: no payment provider, no keys, no SMS, no
// RADIUS/Omada, no network. Every number printed is computed by the engine's integer
// arithmetic and checked against the expected value. Exits 1 on the first failed check.
import { createPgliteDb, type Db } from "../src/db/client.ts";
import { registerDevice, removeDevice } from "../src/db/devices.ts";
import { migrate, seed } from "../src/db/migrate.ts";
import { createPayment, ingestPaymentWebhook, recordPaymentReversal } from "../src/db/payments.ts";
import type { Entitlement, Package, PackageType, RadiusSession } from "../src/db/types.ts";
import {
  configureEngine, evaluateExpiries, gb, getAccountBalance, mb, recordAccountingTick, recordSessionInterruption, recordWanInterruption,
  recordWanRestored, startDeviceSession, type TickResult,
} from "../src/engine/index.ts";

const BASE = Math.floor(Date.now() / 1000);
const t = (s: number) => new Date((BASE + s) * 1000);
const DAY = 86_400;
// The walkthrough runs on a synthetic timeline up to a few days ahead of BASE, so the engine's
// server clock is pinned 30 days ahead and the Acct-Start lag tolerance widened to 31 days so
// those synthetic Starts are accepted (real calls use the wall clock and 300 s tolerances; see
// src/engine/options.ts).
configureEngine({ now: () => t(30 * DAY), maxStartLagSeconds: 31 * DAY });
let checks = 0;

function check(label: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    console.error(`  FAIL  ${label}\n        expected ${e}\n        actual   ${a}`);
    process.exit(1);
  }
  checks += 1;
  console.log(`  PASS  ${label} = ${a}`);
}
const section = (s: string) => console.log(`\n== ${s}`);

let n = 0;
async function account(db: Db, devices: number) {
  n += 1;
  const [c] = await db.query<{ id: string }>(
    "INSERT INTO customers (phone_e164, phone_verified_at) VALUES ($1, now()) RETURNING id", [`+234000999${String(n).padStart(4, "0")}`]);
  const ids: string[] = [];
  for (let i = 0; i < devices; i++) {
    const r = await registerDevice(db, { customerId: c.id, macAddress: `02:bb:05:00:${String(n).padStart(2, "0")}:${String(i).padStart(2, "0")}` });
    if (!r.ok) throw new Error(r.reason);
    ids.push(r.device.id);
  }
  return { id: c.id, devices: ids };
}
type Acct = Awaited<ReturnType<typeof account>>;

let p = 0;
async function pkg(db: Db, type: PackageType, timeSeconds: number | null, dataBytes: number | null, validitySeconds = DAY): Promise<Package> {
  p += 1;
  const [row] = await db.query<Package>(
    `INSERT INTO packages (code, name, package_type, time_allowance_seconds, data_allowance_bytes, validity_seconds,
                           price_minor, approval_status, is_sellable, notes)
     VALUES ($1, $2, $3, $4, $5, $6, 100, 'fixture', false, 'FICTIONAL WALKTHROUGH DATA - not a tariff') RETURNING *`,
    [`WALK-05-${p}`, `Walkthrough package ${p}`, type, timeSeconds, dataBytes, validitySeconds]);
  return row;
}

async function pay(db: Db, a: Acct, pk: Package, outcome: "success" | "failed" = "success") {
  const reference = `WALK05-${a.id.slice(0, 8)}-${p}-${Math.random().toString(36).slice(2, 8)}`;
  await createPayment(db, { customerId: a.id, packageId: pk.id, provider: "test_stub", mode: "test", reference });
  const verify = async () => ({ status: outcome, reference, amountMinor: 100, currency: "NGN" });
  const hook = { provider: "test_stub" as const, eventType: "charge.success", reference, idempotencyKey: `walk:${reference}`,
    signatureValid: true, payload: { reference } };
  return { first: await ingestPaymentWebhook(db, hook, verify), replay: await ingestPaymentWebhook(db, hook, verify) };
}

let s = 0;
async function session(db: Db, a: Acct, device: number, at: number) {
  const r = await startDeviceSession(db, { customerId: a.id, deviceId: a.devices[device], acctSessionId: `W${++s}`, at: t(at) });
  if (!r.ok) return { ok: false as const, reason: r.reason, phase: r.phase };
  let octets = 0;
  const sess: RadiusSession = r.session;
  const send = (kind: "interim" | "stop", at2: number, bytes: number): Promise<TickResult> => {
    octets += bytes;
    return recordAccountingTick(db, { acctUniqueId: sess.acct_unique_id, kind, at: t(at2), inputOctets: octets, outputOctets: 0 });
  };
  return { ok: true as const, phase: r.phase, startedTrialCycle: r.startedTrialCycle, sess,
    tick: (at2: number, bytes = 0) => send("interim", at2, bytes), stop: (at2: number, bytes = 0) => send("stop", at2, bytes) };
}
type Live = Extract<Awaited<ReturnType<typeof session>>, { ok: true }>;
const live = (x: Awaited<ReturnType<typeof session>>): Live => { if (!x.ok) throw new Error(`refused: ${x.reason}`); return x; };
const got = (r: TickResult) => { if (r.status !== "applied") throw new Error(`tick ${r.status}`); return r; };

async function main() {
  const db = await createPgliteDb("memory://");
  await migrate(db);
  await seed(db);
  console.log("P2-DEV-05 entitlement engine walkthrough: fresh in-memory database, fictional test packages, stub payments only.");

  section("1. First trial: registration + device authentication, disconnects, no daily reset");
  const a = await account(db, 2);
  check("phase before first connection", (await getAccountBalance(db, a.id)).phase, "new_customer");
  const s1 = live(await session(db, a, 0, 0));
  check("first connection starts trial cycle", s1.startedTrialCycle, 1);
  check("trial seconds at start", (await getAccountBalance(db, a.id)).trialSecondsRemaining, 3600);
  await s1.tick(600);
  await s1.stop(1200);
  check("after disconnecting at 20 min, trial seconds left", (await getAccountBalance(db, a.id)).trialSecondsRemaining, 2400);
  const s2 = live(await session(db, a, 0, DAY + 60));
  check("reconnect next day: still trial cycle 1, not a fresh hour", [s2.startedTrialCycle, (await getAccountBalance(db, a.id)).trialSecondsRemaining], [null, 2400]);
  const ex = got(await s2.stop(DAY + 60 + 2500));
  check("trial exhausted: charged / unbilled seconds, phase, disconnect", [ex.debits[0].seconds, ex.unbilledSeconds, ex.phase, ex.disconnectRequired], [2400, 100, "trial_exhausted", true]);
  const blocked = await session(db, a, 1, 2 * DAY);
  check("unpaid, the day after: second device also blocked", blocked.ok ? "allowed" : blocked.reason, "payment_required");
  const third = await registerDevice(db, { customerId: a.id, macAddress: "02:bb:05:ff:ff:01" });
  check("third device registration", third.ok ? "accepted" : third.reason, "device_limit_reached");
  await removeDevice(db, { deviceId: a.devices[1], reason: "walkthrough: MAC changed" });
  const swapped = await registerDevice(db, { customerId: a.id, macAddress: "02:bb:05:ff:ff:02" });
  if (!swapped.ok) throw new Error("swap failed");
  a.devices[1] = swapped.device.id;
  const afterSwap = await session(db, a, 1, 2 * DAY + 60);
  check("changed MAC cannot reset the trial", afterSwap.ok ? "allowed" : afterSwap.reason, "payment_required");

  section("2. Payments: failure grants nothing, success activates only the package, duplicates never double-credit");
  const failed = await pay(db, a, await pkg(db, "time", 3600, null), "failed");
  check("failed payment result", failed.first.result, "rejected_verification");
  check("phase after failed payment", (await getAccountBalance(db, a.id)).phase, "trial_exhausted");
  const combined = await pkg(db, "combined", 6 * 3600, gb(2), 7 * DAY);
  const ok = await pay(db, a, combined);
  check("verified payment, then the same webhook replayed", [ok.first.result, ok.replay.result], ["credited", "duplicate_ignored"]);
  const paid = await getAccountBalance(db, a.id);
  check("paid balance (6 h + 2 GB decimal) and phase", [paid.paidSecondsRemaining, paid.paidBytesRemaining, paid.phase], [21_600, 2_000_000_000, "paid_active"]);
  check("trial cycles after payment (a payment never issues a trial)", (await db.query<{ n: number }>("SELECT count(*) AS n FROM trial_cycles WHERE customer_id = $1", [a.id]))[0].n, 1);

  section("3. Two devices at once: time counted once per account, data summed (1 GB = 1,000,000,000 bytes)");
  const d1 = live(await session(db, a, 0, 3 * DAY));
  const d2 = live(await session(db, a, 1, 3 * DAY + 300));
  const r1 = got(await d1.tick(3 * DAY + 600, mb(400)));
  const r2 = got(await d2.tick(3 * DAY + 900, mb(600)));
  check("device 1 [0,600) charged / device 2 [300,900) charged", [r1.accountSeconds, r2.accountSeconds], [600, 300]);
  const r3 = got(await d1.stop(3 * DAY + 900));
  check("device 1 [600,900) already covered by device 2", r3.accountSeconds, 0);
  const both = await getAccountBalance(db, a.id);
  check("account used 900 s (not 1,500) and exactly 1 GB", [21_600 - both.paidSecondsRemaining, 2_000_000_000 - both.paidBytesRemaining], [900, 1_000_000_000]);
  const dup = await recordAccountingTick(db, { acctUniqueId: d2.sess.acct_unique_id, kind: "interim", at: t(3 * DAY + 900), inputOctets: mb(600), outputOctets: 0 });
  check("replayed accounting packet", dup.status, "duplicate");

  section("4. WAN outage and abrupt interruption: downtime never charged, balances preserved");
  await recordWanInterruption(db, { interruptionId: "walk-airtel-1", wanLabel: "airtel", startedAt: t(3 * DAY + 1000), serviceInterrupted: true });
  await recordWanRestored(db, { interruptionId: "walk-airtel-1", wanLabel: "airtel", restoredAt: t(3 * DAY + 1300) });
  const w = got(await d2.tick(3 * DAY + 1500));
  check("device 2 interval 600 s, 300 s inside the outage", [w.deviceSeconds, w.accountSeconds], [600, 300]);
  const kept = (await getAccountBalance(db, a.id)).paidSecondsRemaining;
  await recordSessionInterruption(db, { acctUniqueId: d2.sess.acct_unique_id, reason: "wan_outage" });
  const late = await d2.tick(3 * DAY + 5000, mb(5));
  check("late packet after the interruption", late.status, "session_closed");
  check("balance unchanged by the interruption", (await getAccountBalance(db, a.id)).paidSecondsRemaining, kept);

  section("5. Combined package ends on whichever limit hits first; last paid exhausted earns the next trial");
  const d3 = live(await session(db, a, 0, 3 * DAY + 6000));
  const dataEnd = got(await d3.tick(3 * DAY + 6600, gb(1)));
  check("data limit hit first (time left) -> grant ended", [dataEnd.debits[0].exhaustedBy, dataEnd.laterTrialIssued, dataEnd.phase], ["data", true, "post_paid_trial_eligible"]);
  const t2 = live(await session(db, a, 0, 4 * DAY));
  check("next connection starts later trial", [t2.startedTrialCycle, t2.phase], [2, "post_paid_trial_active"]);
  const t2end = got(await t2.stop(4 * DAY + 3600));
  check("later trial exhausted -> payment required again", [t2end.phase, t2end.trialStatus], ["post_paid_trial_exhausted", "payment_required"]);

  section("6. Stacking (D4): earliest-expiring first, spill across the boundary, trial only after the LAST");
  const b = await account(db, 1);
  await live(await session(db, b, 0, 0)).stop(3600);
  const week = (await pay(db, b, await pkg(db, "time", 1200, null, 7 * DAY))).first.entitlementId!;
  const day1 = (await pay(db, b, await pkg(db, "time", 600, null, DAY))).first.entitlementId!;
  const bs = live(await session(db, b, 0, 4000));
  const spill = got(await bs.tick(4900));
  check("900 s spill: 1-day grant first, rest to 7-day grant", spill.debits.map((d) => [d.grantId === day1 ? "1-day" : d.grantId === week ? "7-day" : "?", d.seconds]), [["1-day", 600], ["7-day", 300]]);
  check("no trial while another paid grant remains", [spill.laterTrialIssued, spill.phase], [false, "paid_active"]);
  const lastPaid = got(await bs.stop(5900));
  check("last paid grant exhausted -> trial earned", [lastPaid.laterTrialIssued, lastPaid.phase], [true, "post_paid_trial_eligible"]);

  section("7. Paying while trial-eligible keeps the trial without duplicating it (D6)");
  await pay(db, b, await pkg(db, "time", 300, null));
  const kept6 = await getAccountBalance(db, b.id);
  check("phase, kept trial", [kept6.phase, kept6.openTrial], ["paid_active", { cycleNumber: 2, status: "eligible", remainingSeconds: 3600 }]);
  const bs2 = live(await session(db, b, 0, 7000));
  const end6 = got(await bs2.stop(7300));
  check("package used up: kept trial, no new cycle", [end6.laterTrialIssued, end6.phase], [false, "post_paid_trial_eligible"]);

  section("8. Validity expiry and refund never earn a trial (D7)");
  const c = await account(db, 1);
  await live(await session(db, c, 0, 0)).stop(3600);
  const shortPkg = (await pay(db, c, await pkg(db, "time", 6 * 3600, null, DAY))).first.entitlementId!;
  const [e] = await db.query<Entitlement>("SELECT * FROM entitlements WHERE id = $1", [shortPkg]);
  const sweep = await evaluateExpiries(db, new Date(e.valid_until!.getTime() + 1000), { customerId: c.id });
  check("validity sweep: phase before -> after", [sweep[0].phaseBefore, sweep[0].phaseAfter], ["paid_active", "trial_exhausted"]);
  const refundable = (await pay(db, c, await pkg(db, "data", null, mb(500), 7 * DAY))).first;
  await recordPaymentReversal(db, { chargeId: refundable.paymentId!, reference: `WALK05-REFUND-${c.id.slice(0, 8)}`, reason: "walkthrough refund" });
  const cb = await getAccountBalance(db, c.id);
  check("after refund: phase, trial cycles", [cb.phase, (await db.query<{ n: number }>("SELECT count(*) AS n FROM trial_cycles WHERE customer_id = $1", [c.id]))[0].n], ["trial_exhausted", 1]);

  section("9. SWE review fixes: tick-size independence (D6), router clock guard, stale Stop, validity split, past-dated Start");
  const runD6 = async (split: boolean) => {
    const x = await account(db, 1);
    const xs = live(await session(db, x, 0, 0));
    await xs.tick(3000);
    await pay(db, x, await pkg(db, "time", 600, null, 7 * DAY));
    if (split) { await xs.tick(3600); await xs.tick(4300); } else { await xs.tick(4300); }
    const xb = await getAccountBalance(db, x.id);
    const xc = (await db.query<{ n: number }>("SELECT count(*) AS n FROM trial_cycles WHERE customer_id = $1", [x.id]))[0].n;
    return [xb.phase, xc];
  };
  check("pay 600 s with 600 s trial left, use 1,300 s in one tick", await runD6(false), ["trial_exhausted", 1]);
  check("same usage in two ticks (600 s + 700 s)", await runD6(true), ["trial_exhausted", 1]);
  const g = await account(db, 1);
  const gs = live(await session(db, g, 0, 0));
  const clock = { now: () => t(100) };
  const fut = await recordAccountingTick(db, { acctUniqueId: gs.sess.acct_unique_id, kind: "interim", at: t(DAY), inputOctets: 0, outputOctets: 0 }, clock);
  check("router clock 1 day ahead: interim", fut.status, "rejected_future_timestamp");
  const realTick = await recordAccountingTick(db, { acctUniqueId: gs.sess.acct_unique_id, kind: "interim", at: t(300), inputOctets: 0, outputOctets: 0 }, clock);
  check("next correctly timed interim still accounts (status, seconds)", [realTick.status, realTick.status === "applied" ? realTick.accountSeconds : null], ["applied", 300]);
  const staleStop = await recordAccountingTick(db, { acctUniqueId: gs.sess.acct_unique_id, kind: "stop", at: t(290), inputOctets: 0, outputOctets: 0 }, clock);
  check("Stop older than the last interim closes at the watermark", staleStop.status, "stale_stop_closed");
  check("trial left after the stale Stop (no extra time)", (await getAccountBalance(db, g.id)).trialSecondsRemaining, 3300);
  const v = await account(db, 1);
  await live(await session(db, v, 0, 0)).stop(3600);
  const vid = (await pay(db, v, await pkg(db, "time", 600, null, DAY))).first.entitlementId!;
  const [ve] = await db.query<Entitlement>("SELECT * FROM entitlements WHERE id = $1", [vid]);
  const vu = Math.ceil(ve.valid_until!.getTime() / 1000) - BASE;
  const vs = live(await session(db, v, 0, vu - 300));
  const split = got(await vs.tick(vu + 300));
  check("tick spans valid_until: charged to the grant / unbilled after expiry", [split.debits.map((d) => d.seconds), split.unbilledSeconds], [[300], 300]);
  check("grant ended by validity, no trial earned (D7)", [split.expiredGrantIds.length, split.laterTrialIssued, split.phase], [1, false, "trial_exhausted"]);
  // Router RTC reset: an Acct-Start dated 30 days before server now (production 300 s lag tolerance).
  const r4 = await account(db, 1);
  const rtc = { now: () => t(DAY), maxStartLagSeconds: 300 };
  const past = await startDeviceSession(db, { customerId: r4.id, deviceId: r4.devices[0], acctSessionId: "RTC", at: t(DAY - 30 * DAY) }, rtc);
  const r4Sessions = (await db.query<{ n: number }>("SELECT count(*) AS n FROM radius_sessions WHERE customer_id = $1", [r4.id]))[0].n;
  check("Acct-Start 30 days in the past: refused, no session created", [past.ok, past.ok ? null : past.reason, r4Sessions], [false, "past_start_timestamp", 0]);
  const fresh = await startDeviceSession(db, { customerId: r4.id, deviceId: r4.devices[0], acctSessionId: "RTC", at: t(DAY) }, rtc);
  if (!fresh.ok) throw new Error(fresh.reason);
  const freshTick = await recordAccountingTick(db, { acctUniqueId: fresh.session.acct_unique_id, kind: "interim", at: t(DAY + 300), inputOctets: 0, outputOctets: 0 }, { ...rtc, now: () => t(DAY + 300) });
  check("next normal Acct-Start + interim charges only real time (status, seconds, trial left)",
    [freshTick.status, freshTick.status === "applied" ? freshTick.accountSeconds : null, (await getAccountBalance(db, r4.id, t(DAY + 300))).trialSecondsRemaining], ["applied", 300, 3300]);

  await db.close();
  console.log(`\nALL CHECKS PASSED (${checks} checks)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
