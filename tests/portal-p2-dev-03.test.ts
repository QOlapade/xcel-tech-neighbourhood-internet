// P2-DEV-03: customer portal registration, dev-stub OTP and the two-device limit, tested at
// the HTTP contract level (the exact handlers the Next.js routes call) on a FRESH in-memory
// PostgreSQL per suite. No SMS provider, no network calls (fetch is trapped).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { Db } from "../src/db/client.ts";
import { registerDevice } from "../src/db/devices.ts";
import { createOtpProvider, OtpProviderNotConfigured } from "../src/otp/index.ts";
import { DevStubOtpProvider } from "../src/otp/dev-stub.ts";
import { DEFAULT_OTP_POLICY, hashOtp, requestOtp, verifyOtp } from "../src/otp/service.ts";
import { DEVICE_REPLACEMENT_POLICY, replaceDevice } from "../src/portal/device-replacement.ts";
import {
  handleRegister, handleRegisterDevice, handleStatus, handleVerifyOtp, type PortalContext,
} from "../src/portal/handlers.ts";
import { normalizeMac } from "../src/portal/mac.ts";
import { normalizePhone } from "../src/portal/phone.ts";
import { createSessionToken, readSessionToken } from "../src/portal/session.ts";
import { getCustomerTrialState } from "../src/portal/trial-eligibility.ts";
import { count, freshDb } from "./helpers.ts";

const SECRET = "test-only-session-secret";

function makeCtx(db: Db, policy = { ...DEFAULT_OTP_POLICY, resendCooldownSeconds: 0 }) {
  const stub = new DevStubOtpProvider({ exposeCode: true, log: () => {} });
  const ctx: PortalContext = { db, otpProvider: () => stub, sessionSecret: () => SECRET, secureCookies: false, otpPolicy: policy };
  return { ctx, stub };
}

/** Minimal cookie-carrying client over the handlers. */
function client(ctx: PortalContext) {
  let cookie = "";
  const req = (path: string, method: string, body?: unknown) => new Request(`http://portal.test${path}`, {
    method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const run = async (fn: (r: Request, c: PortalContext) => Promise<Response>, r: Request) => {
    const res = await fn(r, ctx);
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    return { status: res.status, body: await res.json() as any, setCookie: set };
  };
  return {
    register: (phone: unknown) => run(handleRegister, req("/api/portal/register", "POST", { phone })),
    verify: (phone: string, code: string) => run(handleVerifyOtp, req("/api/portal/verify-otp", "POST", { phone, code })),
    status: () => run(handleStatus, req("/api/portal/status", "GET")),
    addDevice: (macAddress: string, label?: string) =>
      run(handleRegisterDevice, req("/api/portal/devices", "POST", { macAddress, label })),
    signOut: () => { cookie = ""; },
  };
}

let realFetch: typeof fetch;
before(() => {
  realFetch = globalThis.fetch;
  globalThis.fetch = (() => { throw new Error("network call attempted during portal tests"); }) as typeof fetch;
});
after(() => { globalThis.fetch = realFetch; });

describe("phone and MAC normalisation", () => {
  it("normalises Nigerian formats to one E.164 value", () => {
    for (const raw of ["0803 123 4567", "08031234567", "+234 803 123 4567", "2348031234567", "00234-803-123-4567", "+234 0803 123 4567"]) {
      assert.deepEqual(normalizePhone(raw), { ok: true, e164: "+2348031234567" }, raw);
    }
    assert.deepEqual(normalizePhone("+44 20 7946 0000"), { ok: true, e164: "+442079460000" });
  });

  it("rejects malformed numbers", () => {
    for (const raw of ["", "12345", "0803123456", "08031234567890", "0603 123 4567", "abc", "+0123456789", 42, null]) {
      assert.equal(normalizePhone(raw).ok, false, String(raw));
    }
  });

  it("normalises MACs and rejects broadcast / multicast / malformed", () => {
    assert.deepEqual(normalizeMac("02-AB-CD-12-34-56"), { ok: true, mac: "02:ab:cd:12:34:56" });
    assert.deepEqual(normalizeMac("02ab.cd12.3456"), { ok: true, mac: "02:ab:cd:12:34:56" });
    for (const raw of ["ff:ff:ff:ff:ff:ff", "00:00:00:00:00:00", "01:00:5e:00:00:01", "02:ab:cd", "zz:ab:cd:12:34:56"]) {
      assert.equal(normalizeMac(raw).ok, false, raw);
    }
  });
});

describe("OTP provider interface and dev stub", () => {
  it("selects the dev stub by default and refuses anything else (no provider approved)", () => {
    assert.equal(createOtpProvider({}).name, "dev_stub");
    assert.equal(createOtpProvider({ OTP_PROVIDER: "dev_stub", NODE_ENV: "development" }).isDevStub, true);
    assert.throws(() => createOtpProvider({ OTP_PROVIDER: "termii" }), OtpProviderNotConfigured);
    assert.throws(() => createOtpProvider({ NODE_ENV: "production" }), OtpProviderNotConfigured);
    assert.equal(createOtpProvider({ NODE_ENV: "production", OTP_DEV_STUB_EXPOSE_CODE: "1" }).name, "dev_stub");
  });

  it("the stub only exposes its code when allowed", async () => {
    const msg = { phoneE164: "+2348000000001", code: "123456", expiresAt: new Date(), verificationId: "v1" };
    assert.equal((await new DevStubOtpProvider({ exposeCode: false, log: () => {} }).sendOtp(msg)).devStubCode, undefined);
    assert.equal((await new DevStubOtpProvider({ exposeCode: true, log: () => {} }).sendOtp(msg)).devStubCode, "123456");
  });
});

describe("OTP issue / verify against phone_verifications", () => {
  let db: Db;
  before(async () => { db = await freshDb(); });
  after(() => db.close());

  it("stores only a salted hash of the code, never the code", async () => {
    const stub = new DevStubOtpProvider({ exposeCode: true, log: () => {} });
    const r = await requestOtp(db, stub, "+2348000000101", DEFAULT_OTP_POLICY, () => "424242");
    assert.ok(r.ok);
    const [row] = await db.query<{ code_hash: string; provider: string; status: string }>(
      "SELECT code_hash, provider, status FROM phone_verifications WHERE id = $1", [r.verificationId]);
    assert.equal(row.code_hash, hashOtp(r.verificationId, "424242"));
    assert.notEqual(row.code_hash, createHash("sha256").update("424242").digest("hex"));
    assert.ok(!row.code_hash.includes("424242"));
    assert.deepEqual([row.provider, row.status], ["dev_stub", "pending"]);
  });

  it("enforces the resend cooldown", async () => {
    const stub = new DevStubOtpProvider({ exposeCode: true, log: () => {} });
    assert.ok((await requestOtp(db, stub, "+2348000000102")).ok);
    const again = await requestOtp(db, stub, "+2348000000102");
    assert.equal(again.ok, false);
    assert.ok(!again.ok && again.reason === "resend_cooldown" && again.retryAfterSeconds > 0);
  });

  it("a new code expires the previous one", async () => {
    const stub = new DevStubOtpProvider({ exposeCode: true, log: () => {} });
    const policy = { ...DEFAULT_OTP_POLICY, resendCooldownSeconds: 0 };
    await requestOtp(db, stub, "+2348000000103", policy, () => "111111");
    await requestOtp(db, stub, "+2348000000103", policy, () => "222222");
    assert.deepEqual(await verifyOtp(db, "+2348000000103", "111111"), { ok: false, reason: "invalid_code", attemptsRemaining: 4 });
    assert.equal((await verifyOtp(db, "+2348000000103", "222222")).ok, true);
  });

  it("locks the code after the maximum wrong attempts", async () => {
    const stub = new DevStubOtpProvider({ exposeCode: true, log: () => {} });
    await requestOtp(db, stub, "+2348000000104", DEFAULT_OTP_POLICY, () => "333333");
    for (let i = 0; i < DEFAULT_OTP_POLICY.maxAttempts - 1; i += 1) {
      assert.equal((await verifyOtp(db, "+2348000000104", "999999")).ok, false);
    }
    assert.deepEqual(await verifyOtp(db, "+2348000000104", "999999"), { ok: false, reason: "too_many_attempts" });
    // Even the right code no longer works.
    assert.deepEqual(await verifyOtp(db, "+2348000000104", "333333"), { ok: false, reason: "no_pending_code" });
  });

  it("refuses an expired code", async () => {
    const stub = new DevStubOtpProvider({ exposeCode: true, log: () => {} });
    const r = await requestOtp(db, stub, "+2348000000105", DEFAULT_OTP_POLICY, () => "444444");
    assert.ok(r.ok);
    await db.query("UPDATE phone_verifications SET expires_at = now() - interval '1 second' WHERE id = $1", [r.verificationId]);
    assert.deepEqual(await verifyOtp(db, "+2348000000105", "444444"), { ok: false, reason: "code_expired" });
    assert.equal(await count(db, "SELECT count(*) AS n FROM customers WHERE phone_e164 = '+2348000000105'"), 0);
  });

  it("refuses sign-in to a suspended account", async () => {
    const stub = new DevStubOtpProvider({ exposeCode: true, log: () => {} });
    await db.query("INSERT INTO customers (phone_e164, phone_verified_at, account_status) VALUES ('+2348000000106', now(), 'suspended')");
    await requestOtp(db, stub, "+2348000000106", DEFAULT_OTP_POLICY, () => "555555");
    assert.deepEqual(await verifyOtp(db, "+2348000000106", "555555"), { ok: false, reason: "account_unavailable" });
  });
});

describe("portal walkthrough: register -> verify -> device 1 -> device 2 -> reject device 3", () => {
  let db: Db;
  let c: ReturnType<typeof client>;
  let stub: DevStubOtpProvider;
  let customerId = "";
  const PHONE = "0800 000 0201";
  const E164 = "+2348000000201";

  before(async () => {
    db = await freshDb();
    const made = makeCtx(db);
    stub = made.stub;
    c = client(made.ctx);
  });
  after(() => db.close());

  it("rejects device registration before sign-in", async () => {
    assert.equal((await c.status()).body.authenticated, false);
    assert.equal((await c.addDevice("02:00:00:00:02:01")).status, 401);
  });

  it("rejects an invalid phone number with 400", async () => {
    const r = await c.register("12345");
    assert.equal(r.status, 400);
    assert.equal(r.body.error, "invalid_phone");
  });

  it("registers the phone and issues a dev-stub OTP without sending an SMS", async () => {
    const r = await c.register(PHONE);
    assert.equal(r.status, 200);
    assert.equal(r.body.phoneE164, E164);
    assert.equal(r.body.otpProvider, "dev_stub");
    assert.match(r.body.devStubCode, /^\d{6}$/);
    assert.equal(stub.sent.at(-1)?.phoneE164, E164);
    assert.equal(await count(db, "SELECT count(*) AS n FROM customers WHERE phone_e164 = $1", [E164]), 0,
      "no account exists until the number is verified");
  });

  it("a wrong code is refused; the right code creates the account and a session", async () => {
    const wrong = await c.verify(PHONE, "000000" === stub.sent.at(-1)!.code ? "111111" : "000000");
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.error, "invalid_code");

    const ok = await c.verify(PHONE, stub.sent.at(-1)!.code);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.newAccount, true);
    assert.match(ok.setCookie ?? "", /^xt_portal_session=.+HttpOnly; SameSite=Lax/);
    assert.equal(ok.body.customer.phoneE164, E164);
    customerId = ok.body.customer.id;
    const [v] = await db.query<{ status: string; customer_id: string }>(
      "SELECT status, customer_id FROM phone_verifications WHERE phone_e164 = $1 ORDER BY created_at DESC LIMIT 1", [E164]);
    assert.deepEqual(v, { status: "verified", customer_id: customerId });
  });

  it("one verified mobile number per account: the same number always maps to the same account", async () => {
    c.signOut();
    await c.register("+234 800 000 0201");
    const again = await c.verify(E164, stub.sent.at(-1)!.code);
    assert.equal(again.status, 200);
    assert.equal(again.body.newAccount, false);
    assert.equal(again.body.customer.id, customerId);
    assert.equal(await count(db, "SELECT count(*) AS n FROM customers WHERE phone_e164 = $1", [E164]), 1);
    await assert.rejects(db.query("INSERT INTO customers (phone_e164) VALUES ($1)", [E164]), /duplicate key|unique/i);
  });

  it("shows first-trial eligibility after verification (no trial started, no live access)", async () => {
    const s = (await c.status()).body;
    assert.equal(s.authenticated, true);
    assert.equal(s.trial.status, "new_customer");
    assert.equal(s.trial.eligible, true);
    assert.equal(s.trial.trialMinutesRemaining, 60);
    assert.equal(s.trial.liveAccessEnabled, false);
    assert.equal(s.liveAccessEnabled, false);
  });

  it("adds device 1 and device 2 (2 / 2)", async () => {
    const d1 = await c.addDevice("02:00:00:00:02:01", "My phone");
    assert.equal(d1.status, 201);
    assert.equal(d1.body.device.slot, 1);
    const d2 = await c.addDevice("02-00-00-00-02-02", "Laptop");
    assert.equal(d2.status, 201);
    assert.equal(d2.body.device.slot, 2);
    assert.equal(d2.body.state.devicesRegistered, 2);
    assert.equal(d2.body.state.maxDevices, 2);
  });

  it("rejects device 3 with HTTP 409 and logs it in device_events", async () => {
    const d3 = await c.addDevice("02:00:00:00:02:03", "Tablet");
    assert.equal(d3.status, 409);
    assert.equal(d3.body.error, "device_limit_reached");
    assert.match(d3.body.message, /^Maximum 2 devices reached/);
    assert.equal(d3.body.state.devicesRegistered, 2);
    assert.equal(await count(db,
      "SELECT count(*) AS n FROM registered_devices WHERE customer_id = $1 AND status = 'active'", [customerId]), 2);
    const [ev] = await db.query<{ event_type: string; observed_mac: string; details: { active_device_ids: string[] } }>(
      "SELECT event_type, observed_mac, details FROM device_events WHERE customer_id = $1 AND event_type = 'third_device_rejected'",
      [customerId]);
    assert.equal(ev.observed_mac, "02:00:00:00:02:03");
    assert.equal(ev.details.active_device_ids.length, 2);
    assert.equal(d3.body.state.recentDeviceEvents[0].eventType, "third_device_rejected");
  });

  it("rejects an invalid MAC with 400 before touching the device table", async () => {
    const r = await c.addDevice("ff:ff:ff:ff:ff:ff");
    assert.equal(r.status, 400);
    assert.equal(r.body.error, "invalid_mac");
  });

  it("trial eligibility is unchanged by registering devices (registration never issues a trial)", async () => {
    const s = (await c.status()).body;
    assert.equal(s.trial.status, "new_customer");
    assert.equal(await count(db, "SELECT count(*) AS n FROM trial_cycles WHERE customer_id = $1", [customerId]), 0);
    assert.equal(await count(db, "SELECT count(*) AS n FROM entitlements WHERE customer_id = $1", [customerId]), 0);
    assert.deepEqual(await getCustomerTrialState(db, customerId).then((t) => t.status), "new_customer");
  });

  it("writes customer audit entries for account creation and sign-in", async () => {
    const rows = await db.query<{ action: string }>(
      "SELECT action FROM audit_logs WHERE entity_type = 'customer' AND entity_id = $1 ORDER BY occurred_at, id", [customerId]);
    assert.deepEqual(rows.map((r) => r.action), ["portal.account_created", "portal.signed_in"]);
  });
});

describe("MAC already registered to another account", () => {
  it("is refused cleanly", async () => {
    const db = await freshDb();
    const { ctx, stub } = makeCtx(db);
    const a = client(ctx);
    await a.register("0800 000 0301");
    await a.verify("0800 000 0301", stub.sent.at(-1)!.code);
    assert.equal((await a.addDevice("02:00:00:00:03:01")).status, 201);
    const b = client(ctx);
    await b.register("0800 000 0302");
    await b.verify("0800 000 0302", stub.sent.at(-1)!.code);
    const r = await b.addDevice("02:00:00:00:03:01");
    assert.equal(r.status, 409);
    assert.equal(r.body.error, "mac_bound_to_other_account"); // 0012: a MAC belongs to its first account
    await db.close();
  });
});

describe("session cookie", () => {
  it("accepts a valid token and rejects tampered, foreign-secret and expired tokens", () => {
    const id = "6f1c1d0e-2b8e-4a53-9f3b-0d2a0c9b1e11";
    const t = createSessionToken(id, SECRET);
    assert.equal(readSessionToken(t, SECRET), id);
    assert.equal(readSessionToken(t, "other-secret"), null);
    assert.equal(readSessionToken(t.replace(id, "6f1c1d0e-2b8e-4a53-9f3b-0d2a0c9b1e12"), SECRET), null);
    assert.equal(readSessionToken(createSessionToken(id, SECRET, Date.now() - 2 * 86400_000), SECRET), null);
    assert.equal(readSessionToken("garbage", SECRET), null);
  });
});

describe("D5 device replacement hook (not activated)", () => {
  it("has no approved policy and refuses without changing anything", async () => {
    assert.equal(DEVICE_REPLACEMENT_POLICY, null);
    const db = await freshDb();
    const [c] = await db.query<{ id: string }>(
      "INSERT INTO customers (phone_e164, phone_verified_at) VALUES ('+2348000000401', now()) RETURNING id");
    const reg = await registerDevice(db, { customerId: c.id, macAddress: "02:00:00:00:04:01" });
    assert.ok(reg.ok);
    const r = await replaceDevice(db, { customerId: c.id, oldDeviceId: reg.device.id, newMacAddress: "02:00:00:00:04:02", requestedBy: "customer" });
    assert.deepEqual(r, { ok: false, reason: "replacement_policy_not_approved", decision: "D5" });
    assert.equal(await count(db, "SELECT count(*) AS n FROM registered_devices WHERE customer_id = $1 AND status = 'active'", [c.id]), 1);
    await db.close();
  });
});

describe("brand kit assets", () => {
  it("public/brand/xceltech files are byte-identical to Tola's kit (when the kit is on this machine)", (t) => {
    const kit = "/workspace/brand/xceltech";
    const pub = join(import.meta.dirname, "..", "public", "brand", "xceltech");
    const sums = readFileSync(join(pub, "SHA256SUMS"), "utf8").trim().split("\n");
    assert.ok(sums.length >= 10);
    for (const line of sums) {
      const [hash, rel] = line.split(/\s+/);
      const copied = createHash("sha256").update(readFileSync(join(pub, rel))).digest("hex");
      assert.equal(copied, hash, `public copy of ${rel} changed`);
      if (existsSync(kit)) {
        assert.equal(createHash("sha256").update(readFileSync(join(kit, rel))).digest("hex"), hash, `${rel} differs from the kit`);
      }
    }
    if (!existsSync(kit)) t.diagnostic("brand kit folder not present; checked against SHA256SUMS only");
  });
});
