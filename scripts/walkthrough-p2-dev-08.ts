// Recorded walkthrough for P2-DEV-08 (FreeRADIUS service and session worker — LAB, loopback only).
//
//   npm run walkthrough:p2dev08
//
// Spins up, on 127.0.0.1 ephemeral UDP ports only: the lab RADIUS server (RFC 2865 auth + RFC 2866
// acct) with the session worker, an RFC 5176 Dynamic Authorization client and a loopback MOCK NAS
// CoA/Disconnect receiver, against a FRESH in-memory PGlite database (migrations + illustrative seed).
// A lab NAS client plays the Omada RADIUS client. globalThis.fetch is trapped (no HTTP / internet).
// Lab-only secrets exist only in this process. Packages are FICTIONAL TEST DATA (non-sellable).
//
// Steps: 1 authorise trial client -> 2 accounting Start / Interim / Stop -> 3 trial exhausted ->
// automatic Disconnect-Request (ACKed) -> 4 Access-Reject (trial_exhausted) -> 5 payment credit ->
// authoriseAccess lab hook -> Access-Accept with paid limits -> CoA on a running session -> admin
// disconnectCustomer -> Disconnect-Request -> 6 +/-300 s clock-skew rejection -> 7 clean shutdown.
import { createPgliteDb, type Db } from "../src/db/client.ts";
import { registerDevice } from "../src/db/devices.ts";
import { migrate, seed } from "../src/db/migrate.ts";
import { createPayment, ingestPaymentWebhook } from "../src/db/payments.ts";
import type { Package } from "../src/db/types.ts";
import { requestCustomerDisconnect } from "../src/admin/customers.ts";
import {
  accessRequestAttrs, accountingAttrs, codeName, describeAttributes, getInt, getString, RadiusCode, startLabRig, type LabRig,
} from "../src/radius/index.ts";

globalThis.fetch = (() => { throw new Error("NETWORK CALL attempted during the P2-DEV-08 walkthrough"); }) as typeof fetch;

const SECRET = "walkthrough-only-radius-secret";
const COA_SECRET = "walkthrough-only-coa-secret-x";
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
const n = async (db: Db, sql: string, params: unknown[] = []) => (await db.query<{ n: number }>(sql, params))[0].n;
const show = (label: string, p: { code: number; attributes: never[] } | any) =>
  console.log(`  <-  ${label}: ${codeName(p.code)} ${JSON.stringify(describeAttributes(p))}`);

let clock = Math.floor(Date.now() / 1000);
const engineOptions = { now: () => new Date(clock * 1000) };

async function main() {
  const db = await createPgliteDb("memory://");
  await migrate(db);
  await seed(db);
  const rig: LabRig = await startLabRig({ db, sharedSecret: SECRET, coaSecret: COA_SECRET, engineOptions, log: (l) => console.log(`  ..  ${l}`) });
  console.log(`  ..  mock NAS (RFC 5176 receiver) on 127.0.0.1:${rig.nas.port}/udp`);

  const [{ id: customerId }] = await db.query<{ id: string }>(
    "INSERT INTO customers (phone_e164, phone_verified_at) VALUES ('+2340008080001', now()) RETURNING id");
  const mac = "02:aa:08:08:00:01";
  const omada = mac.toUpperCase().replace(/:/g, "-");
  const reg = await registerDevice(db, { customerId, macAddress: mac });
  if (!reg.ok) throw new Error(reg.reason);
  const [{ id: adminId }] = await db.query<{ id: string }>(
    "INSERT INTO admin_users (email, display_name, role, password_hash) VALUES ('walkthrough-admin@xceltech.local', 'Walkthrough admin', 'owner', 'walkthrough-not-a-hash') RETURNING id");

  const acct = async (a: Parameters<typeof accountingAttrs>[1], skewed = false) => {
    if (!skewed && a.at > clock) clock = a.at;
    const r = await rig.client.accountingRequest(accountingAttrs(mac, a));
    if (!r) throw new Error("no Accounting-Response");
    return rig.server.events.at(-1)!.accounting!;
  };

  section("1. Authorise: new customer (trial on first connection) -> Access-Accept");
  const a1 = (await rig.client.accessRequest(accessRequestAttrs(mac)))!;
  show(`Access-Request Calling-Station-Id=${omada}`, a1);
  check("reply code", codeName(a1.code), "Access-Accept");
  check("Session-Timeout (s, from DB: 60-min trial)", getInt(a1, "Session-Timeout"), 3600);
  check("Acct-Interim-Interval (s)", getInt(a1, "Acct-Interim-Interval"), 60);
  check("no octet cap on a trial", getInt(a1, "ChilliSpot-Max-Total-Octets") ?? null, null);

  section("2. Accounting Start -> Interim-Update -> Stop (radius_sessions + usage_records via the P2-DEV-05 engine)");
  const t0 = clock;
  const st = await acct({ status: "start", sessionId: "WT-1", at: t0 });
  check("Start", [st.status, st.status === "session_started" && st.startedTrialCycle], ["session_started", 1]);
  const it1 = await acct({ status: "interim", sessionId: "WT-1", at: t0 + 600, inBytes: 1_500_000_000, outBytes: 5_000_000_000, sessionTime: 600 });
  check("Interim: account seconds, decimal bytes (octets + 2^32 x gigawords)",
    it1.status === "tick" && it1.tick.status === "applied" ? [it1.tick.accountSeconds, it1.tick.dataBytes] : it1, [600, 6_500_000_000]);
  const sp = await acct({ status: "stop", sessionId: "WT-1", at: t0 + 1200, inBytes: 1_600_000_000, outBytes: 5_000_000_000, sessionTime: 1200, terminateCause: 1 });
  check("Stop: account seconds", sp.status === "tick" && sp.tick.status === "applied" ? sp.tick.accountSeconds : sp, 600);
  const [s1] = await db.query<any>("SELECT status, session_time_seconds, input_octets, output_octets, terminate_cause, calling_station_id FROM radius_sessions WHERE acct_session_id = 'WT-1'");
  check("radius_sessions row", s1, { status: "stopped", session_time_seconds: 1200, input_octets: 1_600_000_000, output_octets: 5_000_000_000, terminate_cause: "User-Request", calling_station_id: omada });
  check("usage_records (source, seconds, bytes)", await db.query("SELECT source, account_connected_seconds AS s, input_octets + output_octets AS bytes FROM usage_records WHERE customer_id = $1 ORDER BY id", [customerId]),
    [{ source: "radius_interim", s: 600, bytes: 6_500_000_000 }, { source: "radius_stop", s: 600, bytes: 100_000_000 }]);
  const a2 = (await rig.client.accessRequest(accessRequestAttrs(mac)))!;
  check("reconnect: remaining trial (spec: disconnect after 20 min -> 40 min remain)", getInt(a2, "Session-Timeout"), 2400);

  section("3. Trial exhausted mid-session -> automatic RFC 5176 Disconnect-Request (mock NAS ACKs)");
  const t1 = clock;
  await acct({ status: "start", sessionId: "WT-2", at: t1 });
  const ex = await acct({ status: "interim", sessionId: "WT-2", at: t1 + 2400, inBytes: 10_000_000 });
  check("tick.disconnectRequired", ex.status === "tick" && ex.tick.status === "applied" && ex.tick.disconnectRequired, true);
  check("Disconnect-Request outcome", ex.status === "tick" ? { trigger: ex.disconnect?.trigger, sent: ex.disconnect?.sent, ack: ex.disconnect?.ack } : ex,
    { trigger: "entitlement_exhausted", sent: 1, ack: 1 });
  const got = rig.nas.received.at(-1)!;
  console.log(`  ->  mock NAS received ${got.kind}: ${JSON.stringify(got.attributes)} -> ${got.answer.toUpperCase()}`);
  check("mock NAS saw Acct-Session-Id", got.attributes["Acct-Session-Id"], "WT-2");
  check("radius_sessions after ACK", await db.query("SELECT status, disconnect_result FROM radius_sessions WHERE acct_session_id = 'WT-2'"), [{ status: "disconnect_requested", disconnect_result: "ack" }]);
  check("network_events", (await db.query<{ event_type: string }>("SELECT event_type FROM network_events ORDER BY id")).map((e) => e.event_type), ["disconnect_request_sent", "dynauth_ack"]);
  await acct({ status: "stop", sessionId: "WT-2", at: t1 + 2401, inBytes: 10_000_000, terminateCause: 6 });
  check("NAS Stop (Admin-Reset) closes the session", (await db.query<{ status: string }>("SELECT status FROM radius_sessions WHERE acct_session_id = 'WT-2'"))[0].status, "stopped");

  section("4. Refusal when entitlement is zero (trial_exhausted) -> Access-Reject");
  const rj = (await rig.client.accessRequest(accessRequestAttrs(mac)))!;
  show("Access-Request", rj);
  check("reply code", codeName(rj.code), "Access-Reject");
  check("Reply-Message (DRAFT copy)", getString(rj, "Reply-Message"), "Your free trial has ended. Please buy a package on the Xcel Tech portal.");
  check("audit reason", (await db.query<any>("SELECT after_state->>'reason' AS r FROM audit_logs WHERE action = 'radius.access_reject' ORDER BY id DESC LIMIT 1"))[0].r, "trial_exhausted");

  section("5. Payment credit -> authoriseAccess lab hook -> Access-Accept (paid limits) -> CoA -> admin disconnectCustomer");
  const [pkg] = await db.query<Package>(
    `INSERT INTO packages (code, name, package_type, time_allowance_seconds, data_allowance_bytes, validity_seconds, price_minor, approval_status, is_sellable, notes)
     VALUES ('WT-FICTIONAL-P2DEV08', 'Fictional walkthrough package', 'combined', 7200, 5000000000, 86400, 12345, 'fixture', false, 'FICTIONAL TEST DATA - not a tariff') RETURNING *`);
  const pay = async (reference: string) => {
    await createPayment(db, { customerId, packageId: pkg.id, provider: "test_stub", mode: "test", reference });
    const out = await ingestPaymentWebhook(db, { provider: "test_stub", eventType: "charge.success", reference, idempotencyKey: `wt:${reference}`, signatureValid: true, payload: {} },
      async (_p, ref) => ({ status: "success", reference: ref, amountMinor: 12345, currency: "NGN" }));
    const [ent] = await db.query<{ id: string; payment_transaction_id: string }>(
      "SELECT e.id, e.payment_transaction_id FROM entitlements e JOIN payment_transactions p ON p.id = e.payment_transaction_id WHERE p.provider_reference = $1", [reference]);
    return { out, ent };
  };
  const p1 = await pay("WT-P2DEV08-1");
  check("test-double payment credited (no trial issued)", p1.out.result, "credited");
  const h1 = await rig.accessHook.authoriseAccess({ customerId, paymentId: p1.ent.payment_transaction_id, entitlementId: p1.ent.id, reference: "WT-P2DEV08-1", packageId: pkg.id, reason: "payment_verified_and_credited" });
  check("authoriseAccess (no open session)", h1, { authorised: true, mode: "radius", reason: "ready_for_next_access_request" });
  const ap = (await rig.client.accessRequest(accessRequestAttrs(mac)))!;
  show("Access-Request", ap);
  check("paid Access-Accept: Session-Timeout / octets / gigawords", [codeName(ap.code), getInt(ap, "Session-Timeout"), getInt(ap, "ChilliSpot-Max-Total-Octets"), getInt(ap, "ChilliSpot-Max-Total-Gigawords")],
    ["Access-Accept", 7200, 705_032_704, 1]);
  const t2 = clock;
  await acct({ status: "start", sessionId: "WT-3", at: t2 });
  await acct({ status: "interim", sessionId: "WT-3", at: t2 + 60, inBytes: 1_000_000 });
  const p2 = await pay("WT-P2DEV08-2"); // a second (stacked, D4) package while connected
  const h2 = await rig.accessHook.authoriseAccess({ customerId, paymentId: p2.ent.payment_transaction_id, entitlementId: p2.ent.id, reference: "WT-P2DEV08-2", packageId: pkg.id, reason: "payment_verified_and_credited" });
  check("authoriseAccess with an open session -> CoA-Request", h2, { authorised: true, mode: "radius", reason: "coa_ack" });
  const coa = rig.nas.received.at(-1)!;
  console.log(`  ->  mock NAS received ${coa.kind}: ${JSON.stringify(coa.attributes)} -> ${coa.answer.toUpperCase()}`);
  check("CoA Session-Timeout = 7140 + 7200 s; octets = 2 x 5 GB - 1 MB", [coa.attributes["Session-Timeout"], coa.attributes["ChilliSpot-Max-Total-Octets"] as number + 2 ** 32 * (coa.attributes["ChilliSpot-Max-Total-Gigawords"] as number)],
    [7140 + 7200, 10_000_000_000 - 1_000_000]);
  const dc = await requestCustomerDisconnect(db, rig.disconnectHook, { customerId, adminUserId: adminId, reason: "walkthrough admin disconnect" });
  check("admin disconnectCustomer (lab hook)", { mode: dc.mode, sessions: dc.activeSessionIds.length, sent: "sent" in dc && dc.sent }, { mode: "radius_dynauth", sessions: 1, sent: true });
  const dreq = rig.nas.received.at(-1)!;
  console.log(`  ->  mock NAS received ${dreq.kind}: ${JSON.stringify(dreq.attributes)} -> ${dreq.answer.toUpperCase()}`);
  check("audit: admin.customer_disconnect_requested + radius.disconnect_request(admin_disconnect)", [
    await n(db, "SELECT count(*)::int AS n FROM audit_logs WHERE action = 'admin.customer_disconnect_requested' AND after_state->>'mode' = 'radius_dynauth'"),
    await n(db, "SELECT count(*)::int AS n FROM audit_logs WHERE action = 'radius.disconnect_request' AND after_state->>'trigger' = 'admin_disconnect'"),
  ], [1, 1]);
  await acct({ status: "stop", sessionId: "WT-3", at: t2 + 61, inBytes: 1_000_000, terminateCause: 6 });

  section("6. Router clock skew (+/-300 s guard): rejected, audited, alerted with NTP guidance, disconnected");
  const fut = await acct({ status: "start", sessionId: "WT-4", at: clock + 900 }, true);
  check("future-dated Start (+900 s)", fut.status === "start_refused" ? [fut.reason, fut.disconnect?.ack] : fut, ["future_timestamp", 1]);
  const past = await acct({ status: "start", sessionId: "WT-5", at: clock - 30 * 86400 });
  check("past-dated Start (-30 days, router clock reset)", past.status === "start_refused" ? [past.reason, past.disconnect?.ack] : past, ["past_start_timestamp", 1]);
  check("audit_logs: engine rejections", [
    await n(db, "SELECT count(*)::int AS n FROM audit_logs WHERE action = 'accounting.future_timestamp_rejected'"),
    await n(db, "SELECT count(*)::int AS n FROM audit_logs WHERE action = 'accounting.past_start_timestamp_rejected'"),
  ], [1, 1]);
  check("audit_logs: radius.clock_skew_alert rows", await n(db, "SELECT count(*)::int AS n FROM audit_logs WHERE action = 'radius.clock_skew_alert' AND after_state->>'guidance' LIKE '%NTP%'"), 2);
  check("network_events: refused-session Disconnect-Requests (accounting_refused)", await n(db, "SELECT count(*)::int AS n FROM network_events WHERE event_type = 'disconnect_request_sent' AND details->>'trigger' = 'accounting_refused'"), 2);
  check("no session row for refused Starts", await n(db, "SELECT count(*)::int AS n FROM radius_sessions WHERE acct_session_id IN ('WT-4', 'WT-5')"), 0);

  section("7. Clean shutdown");
  console.log("  ..  recorded network_events:");
  for (const e of await db.query<any>("SELECT event_type, details->>'trigger' AS trigger, details->>'acct_session_id' AS sid FROM network_events ORDER BY id")) {
    console.log(`        ${e.event_type.padEnd(24)} trigger=${String(e.trigger).padEnd(22)} acct_session_id=${e.sid}`);
  }
  console.log("  ..  radius audit actions:", JSON.stringify(await db.query("SELECT action, count(*)::int AS n FROM audit_logs WHERE actor_type = 'radius' GROUP BY action ORDER BY action")));
  await rig.stop();
  await db.close();
  check("lab sockets closed + in-memory DB closed", true, true);
  console.log(`\nALL CHECKS PASSED (${checks} checks; loopback UDP only, zero HTTP calls, zero live charges, no live NAS / Omada)`);
}

main().catch((err) => { console.error(err); process.exit(1); });
