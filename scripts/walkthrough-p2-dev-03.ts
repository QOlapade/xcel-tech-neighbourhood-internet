// Scripted end-to-end walkthrough for P2-DEV-03:
//   register phone -> verify OTP (dev stub) -> add device 1 -> add device 2
//   -> device 3 rejected (HTTP 409 + device_events log) -> trial eligibility shown.
//
//   npm run walkthrough:p2dev03                       in-process, FRESH in-memory database,
//                                                     same handlers the Next.js routes use
//   npm run walkthrough:p2dev03 -- --url http://localhost:3000
//                                                     over real HTTP against a running server
//                                                     (needs the dev stub to expose codes:
//                                                     `npm run dev`, or OTP_DEV_STUB_EXPOSE_CODE=1)
//
// Uses a fictional test number. No SMS is sent; no network access is authorised.
import { createPgliteDb, type Db } from "../src/db/client.ts";
import { migrate, seed } from "../src/db/migrate.ts";
import { DevStubOtpProvider } from "../src/otp/dev-stub.ts";
import {
  handleRegister, handleRegisterDevice, handleStatus, handleVerifyOtp, type PortalContext,
} from "../src/portal/handlers.ts";

const urlArg = process.argv.indexOf("--url");
const baseUrl = urlArg > -1 ? process.argv[urlArg + 1] : null;
const phoneArg = process.argv.indexOf("--phone");
// Fictional test input (0800 range, never messaged: the dev stub sends nothing).
const PHONE = phoneArg > -1 ? process.argv[phoneArg + 1] : `0800 ${String(Date.now()).slice(-3)} ${String(Date.now()).slice(-7, -3)}`;

type Res = { status: number; body: any; setCookie: string | null };
let cookie = "";
let db: Db | null = null;
let ctx: PortalContext | null = null;

async function send(method: string, path: string, body?: unknown): Promise<Res> {
  const init: RequestInit = {
    method,
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };
  let res: Response;
  if (baseUrl) {
    res = await fetch(new URL(path, baseUrl), init);
  } else {
    const req = new Request(new URL(path, "http://walkthrough.local"), init);
    const handler = {
      "/api/portal/register": handleRegister,
      "/api/portal/verify-otp": handleVerifyOtp,
      "/api/portal/status": handleStatus,
      "/api/portal/devices": handleRegisterDevice,
    }[path];
    if (!handler) throw new Error(`no handler for ${path}`);
    res = await handler(req, ctx!);
  }
  const setCookie = res.headers.get("set-cookie");
  if (setCookie) cookie = setCookie.split(";")[0];
  return { status: res.status, body: await res.json(), setCookie };
}

let failures = 0;
function check(label: string, ok: boolean, detail = "") {
  if (!ok) failures += 1;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
}
const step = (n: number, title: string) => console.log(`\n[${n}] ${title}`);

console.log("P2-DEV-03 walkthrough: Xcel Tech customer portal (local development)");
console.log(`started: ${new Date().toISOString()}`);
if (baseUrl) {
  console.log(`target : ${baseUrl} (real HTTP)`);
} else {
  db = await createPgliteDb("memory://");
  const applied = [...(await migrate(db)), ...(await seed(db))];
  const sent: string[] = [];
  ctx = {
    db,
    otpProvider: () => new DevStubOtpProvider({ exposeCode: true, log: (l) => sent.push(l) }),
    sessionSecret: () => "walkthrough-only-not-a-secret",
    secureCookies: false,
  };
  console.log(`target : in-process handlers, fresh in-memory PGlite (${applied.length} migration/seed files applied)`);
}
console.log(`phone  : ${PHONE} (fictional test input)`);

step(1, "Signed-out status");
let r = await send("GET", "/api/portal/status");
check("GET /api/portal/status -> authenticated:false", r.status === 200 && r.body.authenticated === false, `HTTP ${r.status}`);

step(2, "Register phone number -> dev-stub OTP");
r = await send("POST", "/api/portal/register", { phone: PHONE });
check("POST /api/portal/register -> 200", r.status === 200, `HTTP ${r.status} ${r.body.message ?? ""}`);
check("number normalised to E.164 +234…", /^\+234[789]\d{9}$/.test(r.body.phoneE164 ?? ""), r.body.phoneE164);
check("provider is dev_stub (no SMS sent)", r.body.otpProvider === "dev_stub" && r.body.isDevStub === true);
check("dev stub code returned for local testing", /^\d{6}$/.test(r.body.devStubCode ?? ""), r.body.devStubCode ? "devStubCode present" : "missing");
const code: string = r.body.devStubCode;
const e164: string = r.body.phoneE164;

step(3, "Verify OTP");
const wrong = code === "000000" ? "111111" : "000000";
r = await send("POST", "/api/portal/verify-otp", { phone: PHONE, code: wrong });
check("wrong code -> 400 invalid_code", r.status === 400 && r.body.error === "invalid_code", `attemptsRemaining=${r.body.attemptsRemaining}`);
r = await send("POST", "/api/portal/verify-otp", { phone: PHONE, code });
check("correct code -> 200 + session cookie", r.status === 200 && Boolean(r.setCookie), `HTTP ${r.status}`);
check("new account created for this number", r.body.newAccount === true);
check("account phone matches the verified number", r.body.customer?.phoneE164 === e164, r.body.customer?.phoneDisplay);
const customerId: string = r.body.customer?.id;
r = await send("POST", "/api/portal/verify-otp", { phone: PHONE, code });
check("re-using the same code -> refused (no pending code)", r.status === 404, `HTTP ${r.status} ${r.body.error}`);

step(4, "Trial eligibility after verification");
r = await send("GET", "/api/portal/status");
check("status: new_customer, eligible for first 60-minute trial",
  r.body.trial?.status === "new_customer" && r.body.trial?.eligible === true && r.body.trial?.trialMinutesRemaining === 60,
  r.body.trial?.headline);
check("no live internet authorisation", r.body.liveAccessEnabled === false && r.body.trial?.liveAccessEnabled === false);

step(5, "Add device 1");
r = await send("POST", "/api/portal/devices", { macAddress: "02:58:54:00:00:01", label: "My phone" });
check("POST /api/portal/devices -> 201 slot 1", r.status === 201 && r.body.device?.slot === 1, `HTTP ${r.status}`);
check("1 / 2 devices registered", r.body.state?.devicesRegistered === 1);

step(6, "Add device 2");
r = await send("POST", "/api/portal/devices", { macAddress: "02-58-54-00-00-02", label: "Laptop" });
check("POST /api/portal/devices -> 201 slot 2", r.status === 201 && r.body.device?.slot === 2, `HTTP ${r.status}`);
check("2 / 2 devices registered", r.body.state?.devicesRegistered === 2 && r.body.state?.maxDevices === 2);

step(7, "Attempt device 3 (must be rejected and logged)");
r = await send("POST", "/api/portal/devices", { macAddress: "02:58:54:00:00:03", label: "Tablet" });
check("POST /api/portal/devices -> 409 device_limit_reached", r.status === 409 && r.body.error === "device_limit_reached", `HTTP ${r.status}`);
console.log(`        message: "${r.body.message}"`);
check("still exactly 2 active devices", r.body.state?.devicesRegistered === 2);
const rejected = (r.body.state?.recentDeviceEvents ?? []).find((e: any) => e.eventType === "third_device_rejected");
check("device_events has third_device_rejected for 02:58:54:00:00:03", rejected?.observedMac === "02:58:54:00:00:03",
  rejected ? `event #${rejected.id}` : "missing");
if (db) {
  const [row] = await db.query<{ n: number }>(
    "SELECT count(*) AS n FROM device_events WHERE customer_id = $1 AND event_type = 'third_device_rejected'", [customerId]);
  check("DB: exactly one third_device_rejected row", row.n === 1, `count=${row.n}`);
}

step(8, "Trial eligibility display after devices");
r = await send("GET", "/api/portal/status");
check("trial unchanged by device registration (no trial started, none issued)",
  r.body.trial?.status === "new_customer" && r.body.trial?.trialMinutesRemaining === 60, r.body.trial?.headline);
console.log(`        devices: ${(r.body.devices ?? []).map((d: any) => `${d.slot}:${d.label}@${d.macAddress}`).join(", ")}`);
console.log(`        recent device events: ${(r.body.recentDeviceEvents ?? []).map((e: any) => e.eventType).join(", ")}`);

step(9, "One verified number per account");
cookie = "";
r = await send("POST", "/api/portal/register", { phone: e164 });
const code2: string = r.body.devStubCode;
r = await send("POST", "/api/portal/verify-otp", { phone: e164, code: code2 });
check("same number in +234 form signs in to the SAME account", r.status === 200 && r.body.newAccount === false && r.body.customer?.id === customerId);
if (db) {
  const [row] = await db.query<{ n: number }>("SELECT count(*) AS n FROM customers WHERE phone_e164 = $1", [e164]);
  check("DB: one customers row for the number", row.n === 1, `count=${row.n}`);
}

if (db) await db.close();
console.log(`\nresult: ${failures === 0 ? "ALL CHECKS PASSED" : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
