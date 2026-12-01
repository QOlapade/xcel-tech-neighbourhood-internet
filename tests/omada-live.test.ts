// Omada external portal + live RADIUS mode (0013): config guards, one-time portal logins,
// the /portal connect hand-off and the authorizer's token check. No network: fetch is trapped.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import type { Db } from "../src/db/client.ts";
import * as P from "../src/portal/handlers.ts";
import type { PortalContext } from "../src/portal/handlers.ts";
import { createSessionToken, SESSION_COOKIE } from "../src/portal/session.ts";
import { browserAuthFields, loadOmadaPortalConfig, parseOmadaContext } from "../src/portal/omada.ts";
import { loadRadiusConfig, RadiusConfigError } from "../src/radius/config.ts";
import { RadiusAuthorizer } from "../src/radius/authorizer.ts";
import { checkPortalLogin, mintPortalLogin } from "../src/radius/portal-token.ts";
import { viewFromRestJson } from "../src/radius/request-view.ts";
import { guardBridge } from "../src/radius/bridge.ts";
import { registerDevice } from "../src/db/devices.ts";
import { count, customerAfterTrial, freshDb, nextMac } from "./helpers.ts";

const SECRET = "test-only-customer-secret-omada-live-0123456789";
const AUTH_URL = "https://192.168.0.103:8843/portal/radius/browserauth";
const LIVE_ENV = {
  RADIUS_MODE: "omada_live", RADIUS_SHARED_SECRET: "a".repeat(32), RADIUS_BRIDGE_TOKEN: "b".repeat(32),
  RADIUS_COA_HOST: "192.168.0.103",
};

const realFetch = globalThis.fetch;
before(() => { globalThis.fetch = (async () => { throw new Error("network call attempted in a test"); }) as typeof fetch; });
after(() => { globalThis.fetch = realFetch; });

const omadaQuery = (mac: string) => ({
  target: "evil.example.com", targetPort: "443", scheme: "https", // must be IGNORED: the URL comes from the server
  clientMac: mac.toUpperCase().replace(/:/g, "-"), clientIp: "192.168.30.101", apMac: "E4-FA-C4-F3-94-43",
  gatewayMac: "98-25-4A-8E-76-6E", ssidName: "Xcel Tech Wi-Fi", radioId: "1", vid: "30", originUrl: "http://example.com/",
});

function req(path: string, method = "GET", body?: unknown, cookie?: string) {
  return new Request(`http://portal.test${path}`, {
    method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function run(p: Promise<Response> | Response) {
  const res = await p;
  return { status: res.status, body: (await res.json()) as any, cookie: res.headers.get("set-cookie")?.split(";")[0] ?? "" };
}

describe("RADIUS_MODE=omada_live configuration", () => {
  it("needs secrets, a bridge token and a PRIVATE LAN NAS address", () => {
    assert.equal(loadRadiusConfig(LIVE_ENV).mode, "omada_live");
    assert.equal(loadRadiusConfig(LIVE_ENV).coaHost, "192.168.0.103");
    const bad = (env: Record<string, string>, code: string) => assert.throws(() => loadRadiusConfig(env),
      (e: unknown) => e instanceof RadiusConfigError && e.code === code);
    bad({ ...LIVE_ENV, RADIUS_BRIDGE_TOKEN: "" }, "radius_secret_missing");
    bad({ ...LIVE_ENV, RADIUS_SHARED_SECRET: "short" }, "radius_secret_missing");
    bad({ ...LIVE_ENV, RADIUS_COA_HOST: "" }, "radius_invalid_value");
    bad({ ...LIVE_ENV, RADIUS_COA_HOST: "8.8.8.8" }, "radius_non_private_refused");
    bad({ ...LIVE_ENV, RADIUS_COA_HOST: "omada.example.com" }, "radius_non_private_refused");
    for (const ok of ["10.0.0.5", "172.16.1.1", "172.31.255.1", "192.168.30.1"]) {
      assert.equal(loadRadiusConfig({ ...LIVE_ENV, RADIUS_COA_HOST: ok }).coaHost, ok);
    }
    bad({ ...LIVE_ENV, RADIUS_COA_HOST: "172.32.0.1" }, "radius_non_private_refused");
  });

  it("the Disconnect / CoA client may target the private-LAN controller only in live mode", async () => {
    const { DynAuthClient } = await import("../src/radius/coa.ts");
    const { dynAuthClientFor } = await import("../src/radius/hooks.ts");
    assert.ok(dynAuthClientFor(loadRadiusConfig(LIVE_ENV)));
    assert.throws(() => new DynAuthClient({ target: { host: "192.168.0.103", port: 3799, secret: "x".repeat(32) } }));
    assert.throws(() => new DynAuthClient({ target: { host: "8.8.8.8", port: 3799, secret: "x".repeat(32) }, allowPrivateLan: true }));
  });

  it("opens the internal bridge only with the right token", () => {
    const r = (token?: string) => new Request("http://127.0.0.1:3000/api/internal/radius/authorize", {
      method: "POST", headers: token ? { "x-radius-bridge-token": token } : {} });
    assert.ok(!(guardBridge(r("b".repeat(32)), LIVE_ENV) instanceof Response));
    assert.equal((guardBridge(r("wrong"), LIVE_ENV) as Response).status, 401);
    assert.equal((guardBridge(r(), {}) as Response).status, 503);
  });

  it("the Omada auth URL must be a /portal/radius/browserauth URL", () => {
    assert.deepEqual(loadOmadaPortalConfig({}), { enabled: false, authUrl: null, authType: "2" });
    assert.equal(loadOmadaPortalConfig({ OMADA_PORTAL_AUTH_URL: AUTH_URL, OMADA_PORTAL_AUTH_TYPE: "8" }).authType, "8");
    assert.equal(loadOmadaPortalConfig({ OMADA_PORTAL_AUTH_URL: AUTH_URL }).authUrl, AUTH_URL);
    assert.equal(loadOmadaPortalConfig({ OMADA_PORTAL_AUTH_URL: "https://192.168.0.103:8843/somewhere" }).enabled, false);
    assert.equal(loadOmadaPortalConfig({ OMADA_PORTAL_AUTH_URL: "javascript:alert(1)" }).enabled, false);
  });

  it("parses Omada's redirect values and keeps them as sent", () => {
    const p = parseOmadaContext(omadaQuery("02:aa:bb:cc:dd:01"));
    assert.ok(p.ok);
    if (!p.ok) return;
    assert.equal(p.context.clientMac, "02-AA-BB-CC-DD-01");
    assert.equal(p.context.mac, "02:aa:bb:cc:dd:01");
    const f = browserAuthFields(p.context, { username: "xt-0123456789abcdef", password: "pw" });
    assert.deepEqual(Object.keys(f).sort(),
      ["apMac", "authType", "clientIp", "clientMac", "gatewayMac", "originUrl", "password", "radioId", "ssidName", "username", "vid"]);
    assert.equal(f.authType, "2", "External RADIUS");
    assert.ok(!("target" in f) && !("scheme" in f));
    assert.equal(parseOmadaContext({}).ok, false);
    assert.equal(parseOmadaContext({ clientMac: "not-a-mac" }).ok, false);
    const js = parseOmadaContext({ ...omadaQuery("02:aa:bb:cc:dd:01"), originUrl: "javascript:alert(1)" });
    assert.ok(js.ok && js.context.originUrl === null);
  });
});

describe("one-time portal logins and the live authorizer", () => {
  let db: Db;
  beforeEach(async () => { db = await freshDb(); });

  async function customerWithDevice() {
    const [c] = await db.query<{ id: string }>(
      "INSERT INTO customers (email, password_hash, password_set_at) VALUES ($1, 'scrypt$x', now()) RETURNING id",
      [`c${Math.random().toString(36).slice(2)}@example.com`]);
    const mac = nextMac();
    const d = await registerDevice(db, { customerId: c.id, macAddress: mac });
    assert.ok(d.ok);
    return { customerId: c.id, deviceId: d.ok ? d.device.id : "", mac };
  }
  const view = (u: string | null, p: string | null, mac: string) =>
    viewFromRestJson({ "User-Name": u, "User-Password": p, "Calling-Station-Id": mac.toUpperCase().replace(/:/g, "-"),
      "NAS-IP-Address": "192.168.0.103" });

  it("accepts only a valid, unexpired token for the SAME device MAC", async () => {
    const a = await customerWithDevice();
    const b = await customerWithDevice();
    const login = await mintPortalLogin(db, { customerId: a.customerId, deviceId: a.deviceId });
    assert.match(login.username, /^xt-[0-9a-f]{16}$/);
    const [row] = await db.query<{ password_hash: string }>("SELECT password_hash FROM portal_login_tokens WHERE username = $1", [login.username]);
    assert.notEqual(row.password_hash, login.password, "only a hash is stored");

    const live = new RadiusAuthorizer({ db, interimIntervalSeconds: 60, requirePortalToken: true });
    const ok = await live.authorize(view(login.username, login.password, a.mac), "rest_bridge");
    assert.equal(ok.decision, "accept", JSON.stringify(ok));

    const checks: [string | null, string | null, string, string][] = [
      [login.username, "wrong-password", a.mac, "wrong_password"],
      [login.username, login.password, b.mac, "mac_mismatch"],   // someone else's phone / spoofed MAC
      ["xt-ffffffffffffffff", login.password, a.mac, "unknown_token"],
      [null, null, a.mac, "missing_credentials"],                // MAC alone is not enough
    ];
    for (const [u, p, mac, why] of checks) {
      const d = await live.authorize(view(u, p, mac), "rest_bridge");
      assert.equal(d.decision, "reject", why);
      assert.equal(d.decision === "reject" && d.reason, "invalid_portal_login", why);
      const t = await checkPortalLogin(db, { username: u, password: p, callingStationMac: mac });
      assert.equal(!t.ok && t.reason, why);
    }
    assert.ok(await count(db, "SELECT count(*)::int AS n FROM audit_logs WHERE action = 'radius.portal_login_refused'") >= 4);

    const later = new Date(Date.now() + 11 * 60_000);
    const expired = await checkPortalLogin(db, { username: login.username, password: login.password, callingStationMac: a.mac, now: later });
    assert.equal(!expired.ok && expired.reason, "token_expired");

    // Lab mode keeps its old MAC-based behaviour (P2-DEV-08 tests).
    const lab = new RadiusAuthorizer({ db, interimIntervalSeconds: 60 });
    assert.equal((await lab.authorize(view(null, null, a.mac), "rest_bridge")).decision, "accept");
  });
});

describe("/portal connect hand-off", () => {
  let db: Db;
  let ctx: PortalContext;
  beforeEach(async () => {
    db = await freshDb();
    ctx = { db, otpProvider: () => { throw new Error("no OTP"); }, sessionSecret: () => SECRET, secureCookies: false,
      omada: () => loadOmadaPortalConfig({ OMADA_PORTAL_AUTH_URL: AUTH_URL }) };
  });
  const signup = async (email = "ada@example.com") =>
    (await run(P.handleSignup(req("/x", "POST", { email, password: "s3cret-pass" }), ctx))).cookie;
  const connect = (cookie: string, mac: string, c = ctx) =>
    run(P.handleConnect(req("/api/portal/connect", "POST", { omada: omadaQuery(mac) }, cookie), c));

  it("registers this phone, mints a one-time login and points ONLY at the configured controller", async () => {
    const cookie = await signup();
    const mac = nextMac();
    const r = await connect(cookie, mac);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.authUrl, AUTH_URL, "never the target/scheme from the query string");
    assert.equal(r.body.newlyRegistered, true);
    assert.equal(r.body.basis, "trial_starts_on_connect");
    assert.equal(r.body.fields.clientMac, mac.toUpperCase().replace(/:/g, "-"));
    assert.match(r.body.fields.username, /^xt-/);
    assert.equal(r.body.fields.authType, "2", "controller needs authType (else -41500 Invalid authentication type)");
    assert.ok(r.body.fields.password.length >= 20);
    const again = await connect(cookie, mac);
    assert.equal(again.body.newlyRegistered, false, "the same phone is not registered twice");
    const t = await checkPortalLogin(db, { username: again.body.fields.username, password: again.body.fields.password, callingStationMac: mac });
    assert.ok(t.ok);
  });

  it("refuses: signed out, not configured, not from the Wi-Fi, a third device, a device of another account, nothing to spend", async () => {
    const cookie = await signup();
    assert.equal((await connect("", nextMac())).status, 401);
    assert.equal((await connect(cookie, nextMac(), { ...ctx, omada: () => loadOmadaPortalConfig({}) })).body.error, "omada_not_configured");
    assert.equal((await run(P.handleConnect(req("/x", "POST", { omada: {} }, cookie), ctx))).body.error, "not_on_wifi");

    await connect(cookie, nextMac()); await connect(cookie, nextMac());
    const third = await connect(cookie, nextMac());
    assert.deepEqual([third.status, third.body.error], [409, "device_limit_reached"]);
    assert.equal(third.body.state.devices.length, 2, "the device list comes back so one can be removed");

    // remove one of OUR devices, then the third phone fits
    const id = third.body.state.devices[0].id;
    const other = await signup("eve@example.com");
    assert.equal((await run(P.handleRemoveOwnDevice(req("/x", "DELETE", undefined, other), ctx, id))).status, 404, "not yours");
    const removed = await run(P.handleRemoveOwnDevice(req("/x", "DELETE", undefined, cookie), ctx, id));
    assert.equal(removed.status, 200);
    assert.equal(removed.body.devices.length, 1);
    const mine = third.body.state.devices[0].macAddress;
    assert.equal((await connect(other, mine)).body.error, "mac_bound_to_other_account", "a removed device still belongs to its account");

    const { customer } = await customerAfterTrial(db);
    const spent = `${SESSION_COOKIE}=${encodeURIComponent(createSessionToken(customer.id, SECRET))}`;
    const [d] = await db.query<{ mac_address: string }>("SELECT mac_address::text FROM registered_devices WHERE customer_id = $1 AND status = 'active' LIMIT 1", [customer.id]);
    const none = await connect(spent, d.mac_address);
    assert.deepEqual([none.status, none.body.error], [402, "no_allowance"]);
  });
});
