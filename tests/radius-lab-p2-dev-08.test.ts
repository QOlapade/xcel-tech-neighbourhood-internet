// P2-DEV-08: FreeRADIUS service and session worker (LAB, loopback only).
//
// Test names start with the row id used in docs/VERIFICATION-P2-DEV-08.md (R01..). Codec
// tests are pure; every lab test runs real RFC 2865 / 2866 / 5176 UDP on 127.0.0.1 ephemeral
// ports (lab RADIUS server + session worker + mock NAS CoA receiver) against a FRESH in-memory
// PGlite database. globalThis.fetch is trapped: no HTTP / internet call can happen. Secrets
// below are clearly named lab-only test values. Packages are FICTIONAL TEST DATA.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Db } from "../src/db/client.ts";
import { registerDevice, removeDevice } from "../src/db/devices.ts";
import { createPayment, ingestPaymentWebhook } from "../src/db/payments.ts";
import type { AuditLog, NetworkEvent, Package, RadiusSession, UsageRecord } from "../src/db/types.ts";
import { requestCustomerDisconnect, setCustomerSuspended } from "../src/admin/customers.ts";
import { StubDisconnectHook } from "../src/admin/disconnect-hook.ts";
import { LocalTestDoublePaymentProvider, NoopLoggedAccessHook, PaymentService } from "../src/payments/index.ts";
import {
  accessRequestAttrs, accountingAttrs, attr, createAccessHook, createDisconnectHook, decodePacket, decryptUserPassword,
  describeAttributes, encodeRequest, encodeResponse, getInt, getString, GIGAWORD, handleRadiusAccounting,
  handleRadiusAuthorize, isLoopback, joinOctets, LabAccessHook, LabDisconnectHook, loadRadiusConfig, RadiusCode,
  RadiusConfigError, splitOctets, startLabRig, verifyMessageAuthenticator, verifyRequestAuthenticator,
  verifyResponseAuthenticator, viewFromRestJson, DynAuthClient, MockNasCoaServer, LabNasClient, type LabRig, type RadiusPacket,
} from "../src/radius/index.ts";
import { count, createCustomer, createTestPackage, freshDb, nextMac, stubVerifier, success, webhook } from "./helpers.ts";

// Lab-only test secrets (never real credentials).
const SECRET = "lab-only-radius-secret-p2dev08";
const COA_SECRET = "lab-only-coa-secret-p2dev08";
const BRIDGE_TOKEN = "lab-only-bridge-token-p2dev08";
const LAB_ENV = { RADIUS_MODE: "lab_udp", RADIUS_SHARED_SECRET: SECRET, RADIUS_COA_SECRET: COA_SECRET, RADIUS_BRIDGE_TOKEN: BRIDGE_TOKEN };

let realFetch: typeof fetch;
before(() => {
  realFetch = globalThis.fetch;
  globalThis.fetch = (() => { throw new Error("HTTP NETWORK CALL attempted during P2-DEV-08 tests"); }) as typeof fetch;
});
after(() => { globalThis.fetch = realFetch; });

// ---- synthetic clock + rig --------------------------------------------------------------

const BASE = Math.floor(Date.now() / 1000);
let clock = BASE;
const engineOptions = { now: () => new Date(clock * 1000) };

interface Lab { db: Db; rig: LabRig }
async function lab(opts: { dynAuthTimeoutMs?: number } = {}): Promise<Lab> {
  const db = await freshDb();
  const rig = await startLabRig({ db, sharedSecret: SECRET, coaSecret: COA_SECRET, engineOptions, dynAuthTimeoutMs: opts.dynAuthTimeoutMs });
  return { db, rig };
}

async function account(db: Db, devices = 1) {
  const customer = await createCustomer(db);
  const macs: string[] = [];
  const ids: string[] = [];
  for (let i = 0; i < devices; i++) {
    const mac = nextMac();
    const r = await registerDevice(db, { customerId: customer.id, macAddress: mac });
    if (!r.ok) throw new Error(r.reason);
    macs.push(mac);
    ids.push(r.device.id);
  }
  return { customerId: customer.id, macs, deviceIds: ids };
}

let refSeq = 0;
async function pay(db: Db, customerId: string, pkg: Package) {
  const reference = `P208-${++refSeq}-${customerId.slice(0, 8)}`;
  await createPayment(db, { customerId, packageId: pkg.id, provider: "test_stub", mode: "test", reference });
  const out = await ingestPaymentWebhook(db, webhook(reference), stubVerifier({ [reference]: success(reference) }));
  assert.equal(out.result, "credited");
  return reference;
}

let sid = 0;
const nextSessionId = () => `LAB-${BASE}-${++sid}`;

async function authorize(rig: LabRig, mac: string, opts: { userName?: string } = {}): Promise<RadiusPacket> {
  const r = await rig.client.accessRequest(accessRequestAttrs(mac, opts));
  assert.ok(r, "lab server answered the Access-Request");
  return r;
}
/** Sends an Accounting-Request. The NAS reports events as they happen, so the server clock
 *  moves to the packet's Event-Timestamp first, unless `skewed` (a router clock ahead of the server). */
async function acct(rig: LabRig, mac: string, a: Parameters<typeof accountingAttrs>[1], opts: { skewed?: boolean } = {}) {
  if (!opts.skewed && a.at > clock) clock = a.at;
  const r = await rig.client.accountingRequest(accountingAttrs(mac, a));
  assert.ok(r, "Accounting-Response received");
  assert.equal(r.code, RadiusCode.AccountingResponse);
  return rig.server.events.at(-1)!.accounting!;
}
const audits = (db: Db, action: string) => db.query<AuditLog>("SELECT * FROM audit_logs WHERE action = $1 ORDER BY id", [action]);
const events = (db: Db, type: string) => db.query<NetworkEvent>("SELECT * FROM network_events WHERE event_type = $1 ORDER BY id", [type]);
const sessionsOf = (db: Db, customerId: string) =>
  db.query<RadiusSession>("SELECT * FROM radius_sessions WHERE customer_id = $1 ORDER BY started_at, id", [customerId]);

// ---- codec (pure) -----------------------------------------------------------------------

describe("P2-DEV-08 RADIUS packet codec (RFC 2865 / 2866 / 5176 / 3579)", () => {
  it("R01 RFC 2865 section 7.1 test vector: User-Password hiding and Access-Accept Response Authenticator", () => {
    const reqAuth = Buffer.from("0f403f9473978057bd83d5cb98f4227a", "hex");
    const req = Buffer.from("01000038" + "0f403f9473978057bd83d5cb98f4227a" + "01066e656d6f"
      + "02120dbe708d93d413ce3196e43f782a0aee" + "0406c0a80110" + "050600000003", "hex");
    const p = decodePacket(req);
    assert.equal(getString(p, "User-Name"), "nemo");
    assert.equal(getString(p, "NAS-IP-Address"), "192.168.1.16");
    assert.equal(getInt(p, "NAS-Port"), 3);
    const hidden = p.attributes.find((a) => a.type === 2)!.value;
    assert.equal(decryptUserPassword(hidden, "xyzzy5461", reqAuth), "arctangent");
    const accept = encodeResponse(RadiusCode.AccessAccept, p,
      [attr("Service-Type", 1), { type: 15, value: Buffer.from("00000000", "hex") }, { type: 14, value: Buffer.from("c0a80103", "hex") }], "xyzzy5461");
    assert.equal(accept.toString("hex"), "02000026" + "86fe220e7624ba2a1005f6bf9b55e0b2" + "0606000000010f06000000000e06c0a80103");
    assert.ok(verifyResponseAuthenticator(accept, reqAuth, "xyzzy5461"));
  });

  it("R02 Access-Request round trip: random authenticator, hidden password, valid Message-Authenticator; tampering detected", () => {
    const buf = encodeRequest(RadiusCode.AccessRequest, 7, [attr("User-Name", "02-AA-00-00-00-01"), attr("User-Password", "02-AA-00-00-00-01")], SECRET);
    const p = decodePacket(buf);
    assert.equal(p.code, 1);
    assert.equal(decryptUserPassword(p.attributes.find((a) => a.type === 2)!.value, SECRET, p.authenticator), "02-AA-00-00-00-01");
    assert.equal(verifyMessageAuthenticator(buf, SECRET), "valid");
    assert.equal(verifyMessageAuthenticator(buf, "wrong-secret-wrong-secret"), "invalid");
    const tampered = Buffer.from(buf); tampered[25] ^= 1;
    assert.equal(verifyMessageAuthenticator(tampered, SECRET), "invalid");
    const reply = encodeResponse(RadiusCode.AccessAccept, p, [attr("Session-Timeout", 3600)], SECRET, { messageAuthenticator: true });
    assert.ok(verifyResponseAuthenticator(reply, p.authenticator, SECRET));
    assert.equal(verifyMessageAuthenticator(reply, SECRET, p.authenticator), "valid");
  });

  it("R03 Accounting / Disconnect / CoA Request Authenticators (MD5 over packet + secret) verify only with the right secret", () => {
    for (const code of [RadiusCode.AccountingRequest, RadiusCode.DisconnectRequest, RadiusCode.CoARequest]) {
      const buf = encodeRequest(code, 9, [attr("Acct-Session-Id", "S1"), attr("Acct-Status-Type", 3)], COA_SECRET);
      assert.ok(verifyRequestAuthenticator(buf, COA_SECRET), `code ${code}`);
      assert.ok(!verifyRequestAuthenticator(buf, "another-secret-entirely"));
      const t = Buffer.from(buf); t[t.length - 1] ^= 1;
      assert.ok(!verifyRequestAuthenticator(t, COA_SECRET));
    }
  });

  it("R04 decimal D8 octet limits split into 32-bit octets + gigawords VSAs and back (1 GB = 1,000,000,000 bytes)", () => {
    assert.deepEqual(splitOctets(1_000_000_000), { octets: 1_000_000_000, gigawords: 0 });
    assert.deepEqual(splitOctets(5_000_000_000), { octets: 5_000_000_000 - GIGAWORD, gigawords: 1 });
    assert.deepEqual(splitOctets(20_000_000_000), { octets: 20_000_000_000 - 4 * GIGAWORD, gigawords: 4 });
    assert.equal(joinOctets(705_032_704, 1), 5_000_000_000);
    const buf = encodeRequest(RadiusCode.CoARequest, 1,
      [attr("ChilliSpot-Max-Total-Octets", 705_032_704), attr("ChilliSpot-Max-Total-Gigawords", 1), attr("WISPr-Bandwidth-Max-Down", 5_000_000)], COA_SECRET);
    const p = decodePacket(buf);
    assert.deepEqual(p.attributes.map((a) => [a.vendor, a.type]), [[14559, 3], [14559, 23], [14122, 8]]);
    assert.equal(joinOctets(getInt(p, "ChilliSpot-Max-Total-Octets")!, getInt(p, "ChilliSpot-Max-Total-Gigawords")!), 5_000_000_000);
    assert.deepEqual(describeAttributes(p), { "ChilliSpot-Max-Total-Octets": 705_032_704, "ChilliSpot-Max-Total-Gigawords": 1, "WISPr-Bandwidth-Max-Down": 5_000_000 });
    assert.throws(() => decodePacket(Buffer.from("0401000a", "hex")));
  });

  it("R05 config: disabled_stub by default, lab_udp needs secrets, non-loopback targets and unknown modes fail closed", () => {
    assert.equal(loadRadiusConfig({}).mode, "disabled_stub");
    const lab = loadRadiusConfig(LAB_ENV);
    assert.deepEqual([lab.mode, lab.coaHost, lab.coaPort, lab.authPort, lab.acctPort, lab.interimIntervalSeconds], ["lab_udp", "127.0.0.1", 3799, 18120, 18130, 60]);
    const code = (env: Record<string, string>) => { try { loadRadiusConfig(env); return "ok"; } catch (e) { return (e as RadiusConfigError).code; } };
    assert.equal(code({ RADIUS_MODE: "lab_udp" }), "radius_secret_missing");
    assert.equal(code({ ...LAB_ENV, RADIUS_COA_HOST: "192.168.0.10" }), "radius_non_loopback_refused");
    assert.equal(code({ ...LAB_ENV, RADIUS_BIND_HOST: "0.0.0.0" }), "radius_non_loopback_refused");
    assert.equal(code({ ...LAB_ENV, RADIUS_COA_HOST: "localhost" }), "radius_non_loopback_refused", "names are not resolved");
    assert.equal(code({ RADIUS_MODE: "live" }), "radius_mode_not_supported");
    assert.equal(code({ ...LAB_ENV, RADIUS_ACCT_INTERIM_INTERVAL_SECONDS: "5" }), "radius_invalid_value");
    assert.ok(isLoopback("127.0.0.1") && isLoopback("::1") && isLoopback("127.10.0.1") && !isLoopback("10.0.0.1"));
    assert.throws(() => new DynAuthClient({ target: { host: "192.168.0.2", port: 3799, secret: COA_SECRET } }));
    assert.throws(() => new MockNasCoaServer({ secret: COA_SECRET, host: "0.0.0.0" }));
    assert.throws(() => new LabNasClient({ host: "10.0.0.1", secret: SECRET, authPort: 1, acctPort: 2 }));
  });

  it("R27 rlm_rest JSON view: names / numbers, gigawords joined, MAC normalised, only zone-explicit Event-Timestamp trusted", () => {
    const v = viewFromRestJson({
      "Acct-Status-Type": { type: "integer", value: ["Interim-Update"] }, "Calling-Station-Id": { type: "string", value: ["02-AA-00-00-00-09"] },
      "Acct-Input-Octets": { value: [705_032_704] }, "Acct-Input-Gigawords": { value: [1] }, "Acct-Output-Octets": 10,
      "Acct-Terminate-Cause": { value: ["Admin-Reset"] }, "Event-Timestamp": { type: "date", value: ["Nov 27 2026 01:28:32 UTC"] },
    });
    assert.deepEqual([v.acctStatus, v.callingStationMac, v.inputBytes, v.outputBytes, v.terminateCause, v.eventTimestamp],
      ["interim", "02:aa:00:00:00:09", 5_000_000_000, 10, "Admin-Reset", Date.UTC(2026, 10, 27, 1, 28, 32) / 1000]);
    assert.equal(viewFromRestJson({ "Event-Timestamp": { value: ["Nov 27 2026 02:28:32 WAT"] } }).eventTimestamp, null, "ambiguous zone -> server time");
    assert.equal(viewFromRestJson({ "Event-Timestamp": 1795742912 }).eventTimestamp, 1795742912);
    assert.equal(viewFromRestJson({ "Acct-Status-Type": 2 }).acctStatus, "stop");
    assert.equal(viewFromRestJson({ "Calling-Station-Id": "not-a-mac" }).callingStationMac, null);
  });

  it("R06 default hooks stay zero-network stubs; RADIUS_MODE=lab_udp selects the lab hooks", async () => {
    const db = await freshDb();
    assert.ok(createDisconnectHook(db, {}) instanceof StubDisconnectHook);
    assert.ok(createAccessHook(db, {}) instanceof NoopLoggedAccessHook);
    assert.ok(createDisconnectHook(db, { RADIUS_MODE: "bogus" }) instanceof StubDisconnectHook, "invalid config falls back to the stub");
    assert.ok(createDisconnectHook(db, LAB_ENV) instanceof LabDisconnectHook);
    assert.ok(createAccessHook(db, LAB_ENV) instanceof LabAccessHook);
    await db.close();
  });
});

// ---- authorise --------------------------------------------------------------------------

describe("P2-DEV-08 lab Access-Request over loopback UDP", () => {
  let L: Lab;
  before(async () => { L = await lab(); });
  after(async () => { await L.rig.stop(); await L.db.close(); });

  it("R07 new customer (trial on first connection): Access-Accept, Session-Timeout 3600, Acct-Interim-Interval 60, no octet cap", async () => {
    const a = await account(L.db);
    const r = await authorize(L.rig, a.macs[0]);
    assert.equal(r.code, RadiusCode.AccessAccept);
    assert.equal(getInt(r, "Session-Timeout"), 3600);
    assert.equal(getInt(r, "Acct-Interim-Interval"), 60);
    assert.equal(getInt(r, "ChilliSpot-Max-Total-Octets"), undefined, "a trial has no data cap");
    const [audit] = (await audits(L.db, "radius.access_accept")).filter((x) => (x.after_state as any).customer_id === a.customerId);
    assert.equal((audit.after_state as any).limits.basis, "trial_starts_on_connect");
    assert.equal(await count(L.db, "SELECT count(*)::int AS n FROM trial_cycles WHERE customer_id = $1", [a.customerId]), 0,
      "authorisation alone starts nothing (the trial starts on Acct-Start)");
  });

  it("R08 active trial after 20 min: Session-Timeout is the remaining 2400 s from the DB", async () => {
    const a = await account(L.db);
    const s = nextSessionId();
    await acct(L.rig, a.macs[0], { status: "start", sessionId: s, at: clock });
    clock += 1200;
    await acct(L.rig, a.macs[0], { status: "stop", sessionId: s, at: clock, inBytes: 1000, sessionTime: 1200, terminateCause: 1 });
    const r = await authorize(L.rig, a.macs[0]);
    assert.equal(r.code, RadiusCode.AccessAccept);
    assert.equal(getInt(r, "Session-Timeout"), 2400);
  });

  it("R09 active paid combined package: Session-Timeout, interim and decimal D8 octet cap with gigawords + package bandwidth", async () => {
    const a = await account(L.db);
    await acct(L.rig, a.macs[0], { status: "start", sessionId: nextSessionId(), at: clock }); // starts the first trial
    const pkg = await createTestPackage(L.db, { type: "combined", timeSeconds: 7200, dataBytes: 5_000_000_000 });
    await L.db.query(`INSERT INTO package_rules (package_id, rule_key, rule_value) VALUES ($1, 'bandwidth_down_kbps', '{"value": 5000}'), ($1, 'bandwidth_up_kbps', '{"value": 2000}')`, [pkg.id]);
    await pay(L.db, a.customerId, pkg);
    await L.db.query("UPDATE radius_sessions SET status = 'stopped', stopped_at = started_at WHERE customer_id = $1", [a.customerId]);
    // the kept first trial (D6) is consumed after the paid grant: 7200 paid + 3600 trial
    const r = await authorize(L.rig, a.macs[0]);
    assert.equal(r.code, RadiusCode.AccessAccept);
    assert.equal(getInt(r, "Session-Timeout"), 7200 + 3600);
    assert.equal(getInt(r, "Acct-Interim-Interval"), 60);
    // the trial grant has no data limit, so the account has no hard octet cap while it lasts:
    assert.equal(getInt(r, "ChilliSpot-Max-Total-Octets"), undefined);
    assert.equal(getInt(r, "WISPr-Bandwidth-Max-Down"), 5_000_000);
    assert.equal(getInt(r, "ChilliSpot-Bandwidth-Max-Up"), 2000);
  });

  it("R10 paid data package with no open trial: exact octet cap 5,000,000,000 bytes = 705,032,704 octets + 1 gigaword", async () => {
    const a = await account(L.db);
    const s = nextSessionId();
    await acct(L.rig, a.macs[0], { status: "start", sessionId: s, at: clock });
    clock += 3600;
    await acct(L.rig, a.macs[0], { status: "stop", sessionId: s, at: clock, sessionTime: 3600, terminateCause: 5 }); // trial exhausted
    const pkg = await createTestPackage(L.db, { type: "data", dataBytes: 5_000_000_000, validitySeconds: 7 * 86400 });
    await pay(L.db, a.customerId, pkg);
    const r = await authorize(L.rig, a.macs[0]);
    assert.equal(r.code, RadiusCode.AccessAccept);
    assert.equal(getInt(r, "ChilliSpot-Max-Total-Octets"), 705_032_704);
    assert.equal(getInt(r, "ChilliSpot-Max-Total-Gigawords"), 1);
    const timeout = getInt(r, "Session-Timeout")!;
    assert.ok(timeout > 6 * 86400 && timeout <= 7 * 86400, `data-only grant: Session-Timeout bounded by validity (${timeout})`);
  });

  it("R11 refuses trial_exhausted with Access-Reject + Reply-Message + audit row", async () => {
    const a = await account(L.db);
    const s = nextSessionId();
    await acct(L.rig, a.macs[0], { status: "start", sessionId: s, at: clock });
    clock += 3700;
    await acct(L.rig, a.macs[0], { status: "stop", sessionId: s, at: clock, sessionTime: 3700, terminateCause: 5 });
    const r = await authorize(L.rig, a.macs[0]);
    assert.equal(r.code, RadiusCode.AccessReject);
    assert.match(getString(r, "Reply-Message")!, /free trial has ended/);
    const rej = (await audits(L.db, "radius.access_reject")).filter((x) => (x.after_state as any).customer_id === a.customerId);
    assert.equal((rej.at(-1)!.after_state as any).reason, "trial_exhausted");
  });

  it("R12 refuses payment_required after the post-paid trial is used up (paid -> trial 2 -> exhausted)", async () => {
    const a = await account(L.db);
    let s = nextSessionId();
    await acct(L.rig, a.macs[0], { status: "start", sessionId: s, at: clock });
    clock += 3600;
    await acct(L.rig, a.macs[0], { status: "stop", sessionId: s, at: clock, sessionTime: 3600 });
    await pay(L.db, a.customerId, await createTestPackage(L.db, { type: "time", timeSeconds: 600 }));
    s = nextSessionId();
    await acct(L.rig, a.macs[0], { status: "start", sessionId: s, at: clock });
    clock += 600;
    await acct(L.rig, a.macs[0], { status: "stop", sessionId: s, at: clock, sessionTime: 600 }); // paid exhausted -> trial 2 eligible
    assert.equal((await authorize(L.rig, a.macs[0])).code, RadiusCode.AccessAccept, "earned post-paid trial authorises");
    s = nextSessionId();
    await acct(L.rig, a.macs[0], { status: "start", sessionId: s, at: clock });
    clock += 3600;
    await acct(L.rig, a.macs[0], { status: "stop", sessionId: s, at: clock, sessionTime: 3600 });
    const r = await authorize(L.rig, a.macs[0]);
    assert.equal(r.code, RadiusCode.AccessReject);
    const rej = (await audits(L.db, "radius.access_reject")).filter((x) => (x.after_state as any).customer_id === a.customerId);
    assert.equal((rej.at(-1)!.after_state as any).reason, "payment_required");
  });

  it("R13 refuses suspended customer, unknown device, removed device and a mismatched User-Name", async () => {
    const a = await account(L.db, 2);
    await L.db.query("UPDATE customers SET account_status = 'suspended' WHERE id = $1", [a.customerId]);
    const sus = await authorize(L.rig, a.macs[0]);
    assert.equal(sus.code, RadiusCode.AccessReject);
    assert.match(getString(sus, "Reply-Message")!, /suspended/);
    await L.db.query("UPDATE customers SET account_status = 'active' WHERE id = $1", [a.customerId]);

    const unknown = await authorize(L.rig, nextMac());
    assert.equal(unknown.code, RadiusCode.AccessReject);
    await removeDevice(L.db, { deviceId: a.deviceIds[1], reason: "test" });
    const removed = await authorize(L.rig, a.macs[1]);
    assert.equal(removed.code, RadiusCode.AccessReject);
    assert.match(getString(removed, "Reply-Message")!, /removed/);

    // a provisioned radius_users name of ANOTHER device cannot be used with this MAC
    const b = await account(L.db);
    await acct(L.rig, b.macs[0], { status: "start", sessionId: nextSessionId(), at: clock });
    const [{ username }] = await L.db.query<{ username: string }>("SELECT username FROM radius_users WHERE device_id = $1", [b.deviceIds[0]]);
    assert.equal((await authorize(L.rig, a.macs[0], { userName: username })).code, RadiusCode.AccessReject);

    const reasons = (await audits(L.db, "radius.access_reject")).map((x) => (x.after_state as any).reason);
    for (const r of ["account_suspended", "unknown_device", "device_removed", "username_mismatch"]) assert.ok(reasons.includes(r), r);
  });

  it("R14 hardening: Access-Request without / with a bad Message-Authenticator and Accounting with a bad authenticator get no reply", async () => {
    const sock = (await import("node:dgram")).default.createSocket("udp4");
    const send = (buf: Buffer, port: number) => new Promise<Buffer | null>((resolve) => {
      const t = setTimeout(() => resolve(null), 300);
      sock.once("message", (m) => { clearTimeout(t); resolve(m); });
      sock.send(buf, port, "127.0.0.1");
    });
    const a = await account(L.db);
    const noMa = encodeRequest(RadiusCode.AccessRequest, 1, accessRequestAttrs(a.macs[0]), SECRET, { messageAuthenticator: false });
    assert.equal(await send(noMa, L.rig.server.authPort), null);
    const badMa = encodeRequest(RadiusCode.AccessRequest, 2, accessRequestAttrs(a.macs[0]), "not-the-lab-secret-xx");
    assert.equal(await send(badMa, L.rig.server.authPort), null);
    const badAcct = encodeRequest(RadiusCode.AccountingRequest, 3, accountingAttrs(a.macs[0], { status: "start", sessionId: "X", at: clock }), "not-the-lab-secret-xx");
    assert.equal(await send(badAcct, L.rig.server.acctPort), null);
    sock.close();
    const dropped = L.rig.server.events.filter((e) => e.dropped).map((e) => e.dropped);
    assert.ok(dropped.includes("missing Message-Authenticator") && dropped.includes("invalid Message-Authenticator") && dropped.includes("bad Request Authenticator"));
    assert.equal(await count(L.db, "SELECT count(*)::int AS n FROM radius_sessions WHERE acct_session_id = 'X'"), 0);
  });
});

// ---- accounting + enforcement ----------------------------------------------------------

describe("P2-DEV-08 lab accounting and RFC 5176 enforcement over loopback UDP", () => {
  let L: Lab;
  before(async () => { L = await lab(); });
  after(async () => { await L.rig.stop(); await L.db.close(); });

  it("R15 Start -> Interim-Update -> Stop recorded in radius_sessions + usage_records via the P2-DEV-05 engine (gigawords, decimal bytes)", async () => {
    const a = await account(L.db);
    const s = nextSessionId();
    const t0 = clock;
    const start = await acct(L.rig, a.macs[0], { status: "start", sessionId: s, at: t0 });
    assert.equal(start.status, "session_started");
    assert.ok(start.status === "session_started" && start.startedTrialCycle === 1, "first trial starts on the first Acct-Start");
    const interim = await acct(L.rig, a.macs[0], { status: "interim", sessionId: s, at: t0 + 60, inBytes: 1_500_000_000, outBytes: 3_000_000_000, sessionTime: 60 });
    assert.ok(interim.status === "tick" && interim.tick.status === "applied");
    assert.equal(interim.tick.status === "applied" && interim.tick.dataBytes, 4_500_000_000, "Octets + 2^32 x Gigawords, D8 decimal bytes");
    const stop = await acct(L.rig, a.macs[0], { status: "stop", sessionId: s, at: t0 + 300, inBytes: 1_600_000_000, outBytes: 3_100_000_000, sessionTime: 300, terminateCause: 1 });
    assert.ok(stop.status === "tick" && stop.tick.status === "applied" && stop.tick.accountSeconds === 240);
    const [row] = await sessionsOf(L.db, a.customerId);
    assert.deepEqual([row.status, row.session_time_seconds, row.input_octets, row.output_octets, row.terminate_cause, row.calling_station_id, row.nas_identifier, row.nas_ip_address],
      ["stopped", 300, 1_600_000_000, 3_100_000_000, "User-Request", a.macs[0].toUpperCase().replace(/:/g, "-"), "lab-nas-1", "127.0.0.1"]);
    const usage = await L.db.query<UsageRecord>("SELECT * FROM usage_records WHERE radius_session_id = $1 ORDER BY period_start", [row.id]);
    assert.deepEqual(usage.map((u) => [u.source, u.account_connected_seconds, u.input_octets + u.output_octets]),
      [["radius_interim", 60, 4_500_000_000], ["radius_stop", 240, 200_000_000]]);
    // duplicate Stop (NAS retransmission with a new identifier) charges nothing
    const dup = await acct(L.rig, a.macs[0], { status: "stop", sessionId: s, at: t0 + 300, inBytes: 1_600_000_000, outBytes: 3_100_000_000, sessionTime: 300 });
    assert.ok(dup.status === "tick" && dup.tick.status === "session_closed");
    clock = t0 + 300;
  });

  it("R16 two simultaneous devices: overlapping time is charged once per account, data is summed", async () => {
    const a = await account(L.db, 2);
    const [s1, s2] = [nextSessionId(), nextSessionId()];
    const t0 = clock;
    await acct(L.rig, a.macs[0], { status: "start", sessionId: s1, at: t0 });
    await acct(L.rig, a.macs[1], { status: "start", sessionId: s2, at: t0 });
    const i1 = await acct(L.rig, a.macs[0], { status: "interim", sessionId: s1, at: t0 + 600, inBytes: 100_000_000 });
    const i2 = await acct(L.rig, a.macs[1], { status: "interim", sessionId: s2, at: t0 + 600, inBytes: 50_000_000 });
    assert.ok(i1.status === "tick" && i1.tick.status === "applied" && i1.tick.accountSeconds === 600);
    assert.ok(i2.status === "tick" && i2.tick.status === "applied" && i2.tick.accountSeconds === 0, "second device's overlapping 600 s not charged again");
    const [{ used }] = await L.db.query<{ used: number }>("SELECT used_seconds AS used FROM trial_cycles WHERE customer_id = $1", [a.customerId]);
    assert.equal(used, 600);
    const [{ bytes }] = await L.db.query<{ bytes: number }>("SELECT sum(input_octets + output_octets)::bigint AS bytes FROM usage_records WHERE customer_id = $1", [a.customerId]);
    assert.equal(bytes, 150_000_000);
    await acct(L.rig, a.macs[0], { status: "stop", sessionId: s1, at: t0 + 600, inBytes: 100_000_000 });
    await acct(L.rig, a.macs[1], { status: "stop", sessionId: s2, at: t0 + 600, inBytes: 50_000_000 });
    clock = t0 + 600;
  });

  it("R17 trial exhausted mid-session: worker sends RFC 5176 Disconnect-Request for BOTH devices, mock NAS ACKs, recorded", async () => {
    const a = await account(L.db, 2);
    const [s1, s2] = [nextSessionId(), nextSessionId()];
    const t0 = clock;
    await acct(L.rig, a.macs[0], { status: "start", sessionId: s1, at: t0 });
    await acct(L.rig, a.macs[1], { status: "start", sessionId: s2, at: t0 + 10 });
    const before = L.rig.nas.received.length;
    const tick = await acct(L.rig, a.macs[0], { status: "interim", sessionId: s1, at: t0 + 3600, inBytes: 10_000 });
    assert.ok(tick.status === "tick" && tick.tick.status === "applied" && tick.tick.disconnectRequired, "disconnectRequired: true");
    assert.ok(tick.status === "tick" && tick.disconnect && tick.disconnect.ack === 2 && tick.disconnect.trigger === "entitlement_exhausted");
    const got = L.rig.nas.received.slice(before);
    assert.deepEqual(got.map((g) => [g.kind, g.attributes["Acct-Session-Id"], g.answer]), [["disconnect", s1, "ack"], ["disconnect", s2, "ack"]]);
    assert.equal(got[0].attributes["Calling-Station-Id"], a.macs[0].toUpperCase().replace(/:/g, "-"));
    const sessions = await sessionsOf(L.db, a.customerId);
    assert.deepEqual(sessions.map((s) => [s.status, s.disconnect_result]), [["disconnect_requested", "ack"], ["disconnect_requested", "ack"]]);
    const ids = sessions.map((s) => s.id);
    const sent = (await events(L.db, "disconnect_request_sent")).filter((e) => ids.includes(e.radius_session_id!));
    const acks = (await events(L.db, "dynauth_ack")).filter((e) => ids.includes(e.radius_session_id!));
    assert.equal(sent.length, 2);
    assert.equal(acks.length, 2);
    const [audit] = (await audits(L.db, "radius.disconnect_request")).filter((x) => x.entity_id === a.customerId);
    assert.deepEqual([(audit.after_state as any).trigger, (audit.after_state as any).ack], ["entitlement_exhausted", 2]);
    // the NAS then reports Stop (Admin-Reset): sessions close; nothing more is charged
    await acct(L.rig, a.macs[0], { status: "stop", sessionId: s1, at: t0 + 3601, inBytes: 10_000, terminateCause: 6 });
    await acct(L.rig, a.macs[1], { status: "stop", sessionId: s2, at: t0 + 3601, terminateCause: 6 });
    assert.deepEqual((await sessionsOf(L.db, a.customerId)).map((s) => s.status), ["stopped", "stopped"]);
    assert.equal((await authorize(L.rig, a.macs[0])).code, RadiusCode.AccessReject, "refused once the trial is exhausted");
    clock = t0 + 3601;
  });

  it("R18 data cap reached mid-session (1 GB data package): Disconnect-Request sent and ACKed", async () => {
    const a = await account(L.db);
    let s = nextSessionId();
    await acct(L.rig, a.macs[0], { status: "start", sessionId: s, at: clock });
    clock += 3600;
    await acct(L.rig, a.macs[0], { status: "stop", sessionId: s, at: clock, sessionTime: 3600 });
    await pay(L.db, a.customerId, await createTestPackage(L.db, { type: "data", dataBytes: 1_000_000_000 }));
    const ok = await authorize(L.rig, a.macs[0]);
    assert.equal(getInt(ok, "ChilliSpot-Max-Total-Octets"), 1_000_000_000);
    assert.equal(getInt(ok, "ChilliSpot-Max-Total-Gigawords"), undefined, "gigawords omitted when 0");
    s = nextSessionId();
    await acct(L.rig, a.macs[0], { status: "start", sessionId: s, at: clock });
    const half = await acct(L.rig, a.macs[0], { status: "interim", sessionId: s, at: clock + 60, inBytes: 400_000_000, outBytes: 100_000_000 });
    assert.ok(half.status === "tick" && half.tick.status === "applied" && !half.tick.disconnectRequired);
    const full = await acct(L.rig, a.macs[0], { status: "interim", sessionId: s, at: clock + 120, inBytes: 800_000_000, outBytes: 200_000_000 });
    assert.ok(full.status === "tick" && full.tick.status === "applied" && full.tick.disconnectRequired);
    assert.ok(full.status === "tick" && full.disconnect?.ack === 1);
    clock += 120;
  });

  it("R19 validity expiry sweep: expired paid grant -> Disconnect-Request (D7: no trial earned)", async () => {
    const a = await account(L.db);
    let s = nextSessionId();
    await acct(L.rig, a.macs[0], { status: "start", sessionId: s, at: clock });
    clock += 3600;
    await acct(L.rig, a.macs[0], { status: "stop", sessionId: s, at: clock, sessionTime: 3600 });
    await pay(L.db, a.customerId, await createTestPackage(L.db, { type: "time", timeSeconds: 86_400,
      // valid_until is set from the DB clock (real time); the synthetic clock may be ahead of it
      validitySeconds: Math.max(0, clock - Math.floor(Date.now() / 1000)) + 900 }));
    s = nextSessionId();
    await acct(L.rig, a.macs[0], { status: "start", sessionId: s, at: clock });
    const [{ until }] = await L.db.query<{ until: Date }>("SELECT valid_until AS until FROM entitlements WHERE customer_id = $1 AND source_type = 'paid'", [a.customerId]);
    clock = Math.ceil(until.getTime() / 1000) + 5;
    const sweep = await L.rig.worker.runExpirySweep();
    assert.ok(sweep.expiredCustomers.includes(a.customerId));
    const d = sweep.disconnects.find((x) => x.outcomes.some((o) => o.acctSessionId === s));
    assert.ok(d && d.trigger === "validity_expired" && d.ack === 1);
    const [{ status }] = await L.db.query<{ status: string }>("SELECT trial_status AS status FROM customers WHERE id = $1", [a.customerId]);
    assert.equal(status, "payment_required", "validity expiry earns no trial (D7)");
  });

  it("R20 Accounting-On (NAS reboot) closes that NAS's open sessions at their last accounted point", async () => {
    const a = await account(L.db);
    const s = nextSessionId();
    const t0 = clock;
    await acct(L.rig, a.macs[0], { status: "start", sessionId: s, at: t0 });
    await acct(L.rig, a.macs[0], { status: "interim", sessionId: s, at: t0 + 60, inBytes: 1000 });
    const on = await L.rig.client.accountingRequest([
      attr("Acct-Status-Type", 7), attr("NAS-IP-Address", "127.0.0.1"), attr("NAS-Identifier", "lab-nas-1"), attr("Acct-Session-Id", "nas-boot"),
    ]);
    assert.equal(on?.code, RadiusCode.AccountingResponse);
    const [row] = await sessionsOf(L.db, a.customerId);
    assert.deepEqual([row.status, row.terminate_cause, row.stopped_at?.getTime()], ["stopped", "session_interrupted", (t0 + 60) * 1000]);
  });
});

// ---- hooks, clock skew, bridge ---------------------------------------------------------

describe("P2-DEV-08 lab hooks (P2-DEV-07 disconnectCustomer, P2-DEV-06 authoriseAccess), clock skew and bridge", () => {
  let L: Lab;
  let adminId: string;
  before(async () => {
    L = await lab({ dynAuthTimeoutMs: 150 });
    [{ id: adminId }] = await L.db.query<{ id: string }>(
      `INSERT INTO admin_users (email, display_name, role, password_hash) VALUES ('lab-admin@xceltech.test', 'Lab admin', 'owner', 'test-only-not-a-hash') RETURNING id`);
  });
  after(async () => { await L.rig.stop(); await L.db.close(); });

  it("R21 admin disconnectCustomer (lab hook) sends a real RFC 5176 Disconnect-Request; network_events + audit_logs recorded", async () => {
    const a = await account(L.db);
    const s = nextSessionId();
    await acct(L.rig, a.macs[0], { status: "start", sessionId: s, at: clock });
    const before = L.rig.nas.received.length;
    const res = await requestCustomerDisconnect(L.db, L.rig.disconnectHook, { customerId: a.customerId, adminUserId: adminId, reason: "lab test" });
    assert.equal(res.mode, "radius_dynauth");
    assert.ok("sent" in res && res.sent === true && res.sessionsTargeted === 1);
    assert.deepEqual(L.rig.nas.received.slice(before).map((r) => [r.kind, r.attributes["Acct-Session-Id"]]), [["disconnect", s]]);
    const [row] = await sessionsOf(L.db, a.customerId);
    assert.deepEqual([row.status, row.disconnect_result], ["disconnect_requested", "ack"]);
    assert.equal((await events(L.db, "disconnect_request_sent")).filter((e) => e.radius_session_id === row.id).length, 1);
    assert.equal((await events(L.db, "dynauth_ack")).filter((e) => e.radius_session_id === row.id).length, 1);
    const [adminRow] = (await audits(L.db, "admin.customer_disconnect_requested")).filter((x) => x.entity_id === a.customerId);
    assert.equal((adminRow.after_state as any).mode, "radius_dynauth");
    const [radiusRow] = (await audits(L.db, "radius.disconnect_request")).filter((x) => x.entity_id === a.customerId);
    assert.deepEqual([(radiusRow.after_state as any).trigger, (radiusRow.after_state as any).admin_user_id], ["admin_disconnect", adminId]);
    // suspending through the same hook also disconnects, and the next Access-Request is refused
    await acct(L.rig, a.macs[0], { status: "stop", sessionId: s, at: clock + 5, terminateCause: 6 });
    const s2 = nextSessionId();
    await acct(L.rig, a.macs[0], { status: "start", sessionId: s2, at: clock + 10 });
    const sus = await setCustomerSuspended(L.db, L.rig.disconnectHook, { customerId: a.customerId, adminUserId: adminId, suspend: true, reason: "lab" });
    assert.equal((sus.disconnect as any).mode, "radius_dynauth");
    assert.equal(L.rig.nas.received.at(-1)!.attributes["Acct-Session-Id"], s2);
    assert.equal((await authorize(L.rig, a.macs[0])).code, RadiusCode.AccessReject);
    clock += 10;
  });

  it("R22 NAK (Error-Cause 503) and timeout (with retransmission) are recorded, never assumed to succeed", async () => {
    const a = await account(L.db);
    const s = nextSessionId();
    await acct(L.rig, a.macs[0], { status: "start", sessionId: s, at: clock });
    L.rig.nas.policy = () => "nak";
    const nak = await requestCustomerDisconnect(L.db, L.rig.disconnectHook, { customerId: a.customerId, adminUserId: adminId, reason: "nak test" });
    assert.ok("note" in nak); assert.match(nak.note, /nak 1/);
    let [row] = await sessionsOf(L.db, a.customerId);
    assert.equal(row.disconnect_result, "nak");
    const [ev] = (await events(L.db, "dynauth_nak")).filter((e) => e.radius_session_id === row.id);
    assert.equal((ev.details as any).error_cause, 503);
    L.rig.nas.policy = () => "drop";
    const before = L.rig.nas.received.length;
    const to = await requestCustomerDisconnect(L.db, L.rig.disconnectHook, { customerId: a.customerId, adminUserId: adminId, reason: "timeout test" });
    assert.ok("note" in to); assert.match(to.note, /timeout 1/);
    assert.equal(L.rig.nas.received.length - before, 2, "one retransmission of the same request");
    [row] = await sessionsOf(L.db, a.customerId);
    assert.equal(row.disconnect_result, "timeout");
    const [tev] = (await events(L.db, "dynauth_timeout")).filter((e) => e.radius_session_id === row.id);
    assert.equal((tev.details as any).attempts, 2);
    L.rig.nas.policy = () => "ack";
  });

  it("R23 payment authoriseAccess (lab hook) via PaymentService: CoA-Request with new Session-Timeout for an active session; recorded", async () => {
    const a = await account(L.db);
    const s = nextSessionId();
    await acct(L.rig, a.macs[0], { status: "start", sessionId: s, at: clock }); // trial active, 3600 s
    const [pkg] = await L.db.query<Package>(
      `INSERT INTO packages (code, name, package_type, time_allowance_seconds, validity_seconds, price_minor, currency, approval_status, is_sellable, notes)
       VALUES ('TEST-ONLY-P2DEV08-1', 'Test-only package', 'time', 7200, 86400, 12345, 'NGN', 'approved', true, 'TEST-ONLY FIXTURE (P2-DEV-08 tests) - not a tariff') RETURNING *`);
    const provider = new LocalTestDoublePaymentProvider({ signingSecret: "local_test_double_whsec_UNIT_TESTS_ONLY" });
    const service = new PaymentService({ db: L.db, provider, accessHook: L.rig.accessHook });
    const init = await service.initializePayment({ customerId: a.customerId, packageId: pkg.id });
    provider.simulate(init.reference, "success");
    const before = L.rig.nas.received.length;
    const { rawBody, signature } = provider.buildWebhook(init.reference);
    const res = await service.handleWebhook({ rawBody, signatureHeader: signature });
    assert.ok(res.ok && res.status === "credited" && res.trialsIssuedByPayment === 0);
    assert.deepEqual(res.ok && res.access, { authorised: true, mode: "radius", reason: "coa_ack" });
    const [coa] = L.rig.nas.received.slice(before);
    assert.equal(coa.kind, "coa");
    assert.equal(coa.attributes["Acct-Session-Id"], s);
    assert.equal(coa.attributes["Session-Timeout"], 7200 + 3600, "paid 7200 s + the kept trial (D6), from the DB");
    const [row] = await sessionsOf(L.db, a.customerId);
    assert.equal((await events(L.db, "coa_request_sent")).filter((e) => e.radius_session_id === row.id).length, 1);
    assert.equal((await events(L.db, "dynauth_ack")).filter((e) => e.radius_session_id === row.id).length, 1);
    assert.equal((await audits(L.db, "access.authorise_lab_coa")).filter((x) => x.entity_id === a.customerId).length, 1);
    assert.equal(row.status, "active", "a CoA never ends the session");
    // the duplicate webhook credits nothing and sends no second CoA
    await service.handleWebhook({ rawBody, signatureHeader: signature });
    assert.equal(L.rig.nas.received.length - before, 1);
  });

  it("R24 payment authoriseAccess with no open session records ready-for-auth; the next Access-Request gets the paid limits", async () => {
    const a = await account(L.db);
    const s = nextSessionId();
    await acct(L.rig, a.macs[0], { status: "start", sessionId: s, at: clock });
    clock += 3600;
    await acct(L.rig, a.macs[0], { status: "stop", sessionId: s, at: clock, sessionTime: 3600 });
    assert.equal((await authorize(L.rig, a.macs[0])).code, RadiusCode.AccessReject);
    const pkg = await createTestPackage(L.db, { type: "time", timeSeconds: 1800 });
    const reference = await pay(L.db, a.customerId, pkg);
    const [payment] = await L.db.query<{ id: string }>("SELECT id FROM payment_transactions WHERE provider_reference = $1", [reference]);
    const [ent] = await L.db.query<{ id: string }>("SELECT id FROM entitlements WHERE payment_transaction_id = $1", [payment.id]);
    const r = await L.rig.accessHook.authoriseAccess({ customerId: a.customerId, paymentId: payment.id, entitlementId: ent.id, reference, packageId: pkg.id, reason: "payment_verified_and_credited" });
    assert.deepEqual(r, { authorised: true, mode: "radius", reason: "ready_for_next_access_request" });
    assert.equal((await audits(L.db, "access.authorise_lab_ready_for_auth")).filter((x) => x.entity_id === a.customerId).length, 1);
    const acc = await authorize(L.rig, a.macs[0]);
    assert.equal(acc.code, RadiusCode.AccessAccept);
    assert.equal(getInt(acc, "Session-Timeout"), 1800);
  });

  it("R25 +/-300 s clock skew: future and past-dated Acct-Start and a future Interim are refused, alerted, disconnected, not charged", async () => {
    const a = await account(L.db);
    const future = await acct(L.rig, a.macs[0], { status: "start", sessionId: nextSessionId(), at: clock + 600 }, { skewed: true });
    assert.ok(future.status === "start_refused" && future.reason === "future_timestamp" && future.disconnect?.ack === 1);
    const past = await acct(L.rig, a.macs[0], { status: "start", sessionId: nextSessionId(), at: clock - 30 * 86400 });
    assert.ok(past.status === "start_refused" && past.reason === "past_start_timestamp" && past.disconnect?.ack === 1);
    assert.equal(await count(L.db, "SELECT count(*)::int AS n FROM radius_sessions WHERE customer_id = $1", [a.customerId]), 0);
    assert.equal(await count(L.db, "SELECT count(*)::int AS n FROM trial_cycles WHERE customer_id = $1", [a.customerId]), 0, "no trial started");
    const s = nextSessionId();
    await acct(L.rig, a.macs[0], { status: "start", sessionId: s, at: clock });
    const fi = await acct(L.rig, a.macs[0], { status: "interim", sessionId: s, at: clock + 86_400, inBytes: 1 }, { skewed: true });
    assert.ok(fi.status === "tick" && fi.tick.status === "rejected_future_timestamp" && fi.disconnect?.ack === 1);
    assert.equal(await count(L.db, "SELECT count(*)::int AS n FROM usage_records WHERE customer_id = $1", [a.customerId]), 0, "nothing charged");

    const engineFuture = (await audits(L.db, "accounting.future_timestamp_rejected")).filter((x) => (x.after_state as any).customer_id === a.customerId || x.entity_type === "radius_sessions");
    assert.ok(engineFuture.length >= 2);
    assert.ok((await audits(L.db, "accounting.past_start_timestamp_rejected")).some((x) => (x.after_state as any).customer_id === a.customerId));
    const alerts = await audits(L.db, "radius.clock_skew_alert");
    const kinds = alerts.map((x) => (x.after_state as any).alert);
    assert.ok(kinds.includes("accounting.future_timestamp_rejected") && kinds.includes("accounting.past_start_timestamp_rejected"));
    assert.match((alerts[0].after_state as any).guidance, /NTP/);
    assert.equal((alerts.find((x) => (x.after_state as any).alert === "accounting.past_start_timestamp_rejected")!.after_state as any).skew_seconds, -30 * 86400);
    const refusedSends = (await events(L.db, "disconnect_request_sent")).filter((e) => (e.details as any).trigger === "accounting_refused");
    assert.ok(refusedSends.some((e) => e.radius_session_id === null), "refused Start: Disconnect for a NAS session that was never recorded");
  });

  it("R26 internal /api/internal/radius/* bridge: 503 unconfigured, 401 bad/missing token, rlm_rest JSON accepted with the token", async () => {
    const ctx = async () => ({ authorizer: L.rig.authorizer, worker: L.rig.worker });
    const req = (token: string | null, body: unknown) => new Request("http://127.0.0.1/api/internal/radius/authorize", {
      method: "POST", headers: { "content-type": "application/json", ...(token ? { "x-radius-bridge-token": token } : {}) }, body: JSON.stringify(body),
    });
    assert.equal((await handleRadiusAuthorize(req(BRIDGE_TOKEN, {}), ctx, {})).status, 503, "RADIUS_MODE unset");
    assert.equal((await handleRadiusAuthorize(req(BRIDGE_TOKEN, {}), ctx, { ...LAB_ENV, RADIUS_BRIDGE_TOKEN: "" })).status, 503, "token unset");
    assert.equal((await handleRadiusAccounting(req(BRIDGE_TOKEN, {}), ctx, { RADIUS_MODE: "weird" })).status, 503);
    assert.equal((await handleRadiusAuthorize(req(null, {}), ctx, LAB_ENV)).status, 401);
    assert.equal((await handleRadiusAuthorize(req("wrong-token", {}), ctx, LAB_ENV)).status, 401);
    assert.equal((await handleRadiusAccounting(req("wrong-token", {}), ctx, LAB_ENV)).status, 401);

    const a = await account(L.db);
    const omadaMac = a.macs[0].toUpperCase().replace(/:/g, "-");
    const rest = (o: Record<string, string | number>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { type: typeof v === "number" ? "integer" : "string", value: [v] }]));
    const ok = await handleRadiusAuthorize(req(BRIDGE_TOKEN, rest({ "User-Name": omadaMac, "Calling-Station-Id": omadaMac, "NAS-IP-Address": "127.0.0.1" })), ctx, LAB_ENV);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { "reply:Session-Timeout": 3600, "reply:Acct-Interim-Interval": 60 });
    const s = nextSessionId();
    const start = await handleRadiusAccounting(req(BRIDGE_TOKEN, rest({ "Acct-Status-Type": "Start", "Acct-Session-Id": s, "Calling-Station-Id": omadaMac, "NAS-IP-Address": "127.0.0.1", "Event-Timestamp": clock })), ctx, LAB_ENV);
    assert.equal(start.status, 204);
    assert.equal((await sessionsOf(L.db, a.customerId)).length, 1);
    const unknown = await handleRadiusAuthorize(req(BRIDGE_TOKEN, rest({ "Calling-Station-Id": "02-FF-FF-FF-FF-01" })), ctx, LAB_ENV);
    assert.equal(unknown.status, 401);
    assert.match((await unknown.json())["reply:Reply-Message"], /not registered/);
  });
});
