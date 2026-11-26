// Scripted end-to-end walkthrough for P2-DEV-04:
//   package catalogue (auto-seeded illustrative fixtures, every tariff badged, checkout closed)
//   -> trial-exhausted fixture dashboard -> paid fixture dashboard -> a signed-in portal
//   customer's own dashboard -> brand kit unchanged.
//
//   npm run walkthrough:p2dev04                      in-process, FRESH in-memory database
//                                                    (migrations only: the catalogue seeds itself),
//                                                    same handlers the Next.js routes and pages use
//   npm run walkthrough:p2dev04 -- --url http://localhost:3000
//                                                    over real HTTP against a running server, plus
//                                                    rendered-HTML label checks (needs the fixture
//                                                    viewer + OTP stub: `npm run dev`, or
//                                                    DEV_FIXTURE_VIEWER=1 OTP_DEV_STUB_EXPOSE_CODE=1)
//
// Fixture accounts and the walkthrough number are fictional. No SMS, no payment, no network access.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createPgliteDb, type Db } from "../src/db/client.ts";
import { migrate } from "../src/db/migrate.ts";
import { DevStubOtpProvider } from "../src/otp/dev-stub.ts";
import { handleRegister, handleVerifyOtp } from "../src/portal/handlers.ts";
import { customerContext, handleCheckout, handleDashboard, handlePackages, type CustomerContext } from "../src/customer/handlers.ts";

const urlArg = process.argv.indexOf("--url");
const baseUrl = urlArg > -1 ? process.argv[urlArg + 1] : null;
const PHONE = `0800 ${String(Date.now()).slice(-3)} ${String(Date.now()).slice(-7, -3)}`;

let cookie = "";
let db: Db | null = null;
let ctx: CustomerContext | null = null;
type Res = { status: number; body: any };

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
    const route = new URL(req.url).pathname;
    const handlers: Record<string, (r: Request, c: CustomerContext) => Promise<Response> | Response> = {
      "/api/packages": handlePackages,
      "/api/packages/checkout": () => handleCheckout(),
      "/api/dashboard": handleDashboard,
      "/api/portal/register": handleRegister,
      "/api/portal/verify-otp": handleVerifyOtp,
    };
    if (!handlers[route]) throw new Error(`no handler for ${route}`);
    res = await handlers[route](req, ctx!);
  }
  const setCookie = res.headers.get("set-cookie");
  if (setCookie) cookie = setCookie.split(";")[0];
  return { status: res.status, body: await res.json() };
}

let failures = 0;
function check(label: string, ok: boolean, detail = "") {
  if (!ok) failures += 1;
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
}
const step = (n: number, title: string) => console.log(`\n[${n}] ${title}`);
async function paymentRows(): Promise<string> {
  if (!db) return "n/a";
  const rows = await db.query<{ t: string; n: number }>(
    `SELECT 'payment_transactions' AS t, count(*)::int AS n FROM payment_transactions UNION ALL
     SELECT 'payment_webhooks', count(*)::int FROM payment_webhooks UNION ALL
     SELECT 'entitlement_ledger', count(*)::int FROM entitlement_ledger ORDER BY 1`);
  return rows.map((r) => `${r.t}=${r.n}`).join(" ");
}

console.log("P2-DEV-04 walkthrough: Xcel Tech customer dashboard and package catalogue (local development)");
console.log(`started: ${new Date().toISOString()}`);
if (baseUrl) {
  console.log(`target : ${baseUrl} (real HTTP)`);
} else {
  db = await createPgliteDb("memory://");
  const applied = await migrate(db);
  const stub = new DevStubOtpProvider({ exposeCode: true, log: () => {} });
  ctx = customerContext({ db, otpProvider: () => stub, sessionSecret: () => "walkthrough-only-secret", secureCookies: false },
    { NODE_ENV: "development" });
  const [{ n }] = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM packages");
  console.log(`target : in-process handlers, FRESH in-memory PGlite (${applied.length} migrations, no seed; packages=${n})`);
}

step(1, "Package catalogue: GET /api/packages");
let r = await send("GET", "/api/packages");
const pkgs: any[] = r.body.packages ?? [];
check("HTTP 200", r.status === 200, `HTTP ${r.status}`);
check("illustrative fixtures seeded idempotently when empty (6 packages)", pkgs.length === 6, `count=${pkgs.length}`);
check("top notice says ILLUSTRATIVE FIXTURES, not live", /ILLUSTRATIVE FIXTURES/.test(r.body.notice ?? "") && /not live/.test(r.body.notice ?? ""));
check("every package is_sellable = false", pkgs.every((p) => p.isSellable === false));
check("every package priceSource = illustrative_fixture with badge 'ILLUSTRATIVE FIXTURE — NOT LIVE'",
  pkgs.every((p) => p.priceSource === "illustrative_fixture" && p.priceSourceLabel === "ILLUSTRATIVE FIXTURE — NOT LIVE"));
check("no package is presented as an official offer", pkgs.every((p) => p.isOfficialOffer === false));
check("no naira price is shown (prices not approved, D9)", pkgs.every((p) => p.priceMinor === null && !p.priceLabel.includes("₦")));
check("checkout disabled on every package", pkgs.every((p) => p.checkout.enabled === false), pkgs[0]?.checkout.buttonLabel);
for (const p of pkgs) {
  console.log(`        ${p.code.padEnd(21)} ${p.durationLabel.padEnd(17)} ${p.dataAllowanceLabel.padEnd(17)} ${p.validityLabel.padEnd(24)} [${p.priceSourceLabel}] ${p.priceLabel}`);
}

step(2, "Checkout is closed: POST /api/packages/checkout");
const beforeRows = await paymentRows();
r = await send("POST", "/api/packages/checkout", { packageCode: "FIXTURE-DAILY" });
check("HTTP 403 live_payments_closed", r.status === 403 && r.body.error === "live_payments_closed", r.body.message);
if (db) check("DB: no payment / webhook / ledger rows written", (await paymentRows()) === beforeRows, beforeRows);

function printDashboard(b: any) {
  console.log(`        [${b.fixture?.label ?? b.source}] ${b.status?.headline}: ${b.remainingMinutesLabel} / ${b.remainingDataLabel}; ${b.packageExpiryLabel}`);
  console.log(`        devices ${b.devices?.counterLabel}: ${(b.devices?.list ?? []).map((d: any) => `${d.slot}:${d.label}@${d.macAddress}`).join(", ")}`);
  for (const t of b.transactions ?? []) {
    console.log(`        - ${t.occurredAtLabel}  ${t.title.padEnd(20)} ${(t.change || "").padEnd(18)} ${t.fixtureLabel ?? ""} ${t.amountLabel ? `· ${t.amountLabel}` : ""}`);
  }
}

step(3, "Trial-exhausted fixture account: GET /api/dashboard?fixture=trial-exhausted");
r = await send("GET", "/api/dashboard?fixture=trial-exhausted");
let b = r.body;
check("HTTP 200, labelled ILLUSTRATIVE FIXTURE DATA", r.status === 200 && b.fixture?.label === "ILLUSTRATIVE FIXTURE DATA");
check("status Trial exhausted (trial_status payment_required)", b.status?.code === "trial_exhausted" && b.account?.trialStatus === "payment_required");
check("remainingMinutes === 0 and remainingDataMb === 0", b.remainingMinutes === 0 && b.remainingDataMb === 0, `${b.remainingMinutesLabel} / ${b.remainingDataLabel}`);
check("No active package", b.activePackage === null && b.packageExpiryLabel === "No active package");
check("2 registered devices (<= 2), counter '2 / 2'", b.devices?.registered === 2 && b.devices?.counterLabel === "2 / 2");
check("history: trial credit + 2 time debits, all ILLUSTRATIVE FIXTURE",
  (b.transactions ?? []).length === 3 && b.transactions.every((t: any) => t.fixtureLabel === "ILLUSTRATIVE FIXTURE"));
check("DRAFT PLACEHOLDER COPY: network status, support contact, terms",
  (b.placeholders ?? []).map((p: any) => `${p.key}:${p.copyStatus}`).join(",") ===
  "network_status:DRAFT PLACEHOLDER COPY,support_contact:DRAFT PLACEHOLDER COPY,terms:DRAFT PLACEHOLDER COPY");
printDashboard(b);

step(4, "Paid fixture account: GET /api/dashboard?fixture=paid-active");
r = await send("GET", "/api/dashboard?fixture=paid-active");
b = r.body;
check("HTTP 200, labelled ILLUSTRATIVE FIXTURE DATA", r.status === 200 && b.fixture?.label === "ILLUSTRATIVE FIXTURE DATA");
check("status Active fixture package (trial_status paid_access)", b.status?.code === "paid_active" && b.account?.trialStatus === "paid_access");
check("positive remaining minutes and data (225 min, 1250 MB)", b.remainingMinutes === 225 && b.remainingDataMb === 1250,
  `${b.remainingMinutesLabel} / ${b.remainingDataLabel}`);
const exp = b.activePackage ? new Date(b.activePackage.expiresAt).getTime() : 0;
check("expiry in the future, within 7 days, shown in WAT", exp > Date.now() && exp <= Date.now() + 7 * 86400_000 + 60_000
  && / WAT$/.test(b.activePackage?.expiresAtLabel ?? ""), b.activePackage?.expiresAtLabel);
check("active package badged ILLUSTRATIVE FIXTURE", b.activePackage?.priceSource === "illustrative_fixture", b.activePackage?.name);
check("2 registered devices sharing the balance", b.devices?.registered === 2);
const pay = (b.transactions ?? []).filter((t: any) => t.kind === "payment");
check("history has 1 test-stub payment, amount NOT shown as a price", pay.length === 1 && pay[0].amountLabel === "No money collected (test stub, not a price)");
check("every history row ILLUSTRATIVE FIXTURE", (b.transactions ?? []).every((t: any) => t.fixtureLabel === "ILLUSTRATIVE FIXTURE"));
printDashboard(b);

step(5, "Re-viewing fixtures is idempotent");
const rowsBefore = await paymentRows();
await send("GET", "/api/dashboard?fixture=paid-active");
await send("GET", "/api/dashboard?fixture=trial-exhausted");
if (db) check("DB: no new payment / webhook / ledger rows", (await paymentRows()) === rowsBefore, rowsBefore);
else check("second view returns the same balance", (await send("GET", "/api/dashboard?fixture=paid-active")).body.remainingMinutes === 225);

step(6, "Signed-in portal customer: register -> verify OTP (dev stub) -> GET /api/dashboard");
cookie = "";
r = await send("GET", "/api/dashboard");
check("signed out: HTTP 200 authenticated:false", r.status === 200 && r.body.authenticated === false);
r = await send("POST", "/api/portal/register", { phone: PHONE });
check("OTP issued by dev stub (no SMS)", r.status === 200 && r.body.isDevStub === true && /^\d{6}$/.test(r.body.devStubCode ?? ""));
r = await send("POST", "/api/portal/verify-otp", { phone: PHONE, code: r.body.devStubCode });
check("verified, session cookie set", r.status === 200 && cookie.length > 0, r.body.customer?.phoneDisplay);
r = await send("GET", "/api/dashboard");
b = r.body;
check("own account (source customer, not fixture)", b.source === "customer" && b.fixture === null && b.authenticated === true);
check("status: Eligible for first 60-minute free trial", b.status?.headline === "Eligible for first 60-minute free trial");
check("0 / 2 devices, no active package", b.devices?.counterLabel === "0 / 2" && b.packageExpiryLabel === "No active package");

if (baseUrl) {
  step(7, "Rendered HTML labels (server-rendered pages)");
  const html = async (path: string) => (await fetch(new URL(path, baseUrl))).text();
  const pk = await html("/packages");
  const cards = (pk.match(/data-testid="package-card"/g) ?? []).length;
  const badges = (pk.match(/ILLUSTRATIVE FIXTURE — NOT LIVE/g) ?? []).length;
  check("/packages: 6 cards, each with the badge (>= 2 per card)", cards === 6 && badges >= 12, `cards=${cards} badges=${badges}`);
  check("/packages: 'Checkout closed (development build)' and 'Live payments are closed'",
    (pk.match(/Checkout closed \(development build\)/g) ?? []).length >= 6 && pk.includes("Live payments are closed"));
  check("/packages: no naira symbol rendered", !pk.includes("₦"));
  const te = await html("/dashboard?fixture=trial-exhausted");
  check("/dashboard?fixture=trial-exhausted: ILLUSTRATIVE FIXTURE DATA + Trial exhausted + DRAFT PLACEHOLDER COPY",
    te.includes("ILLUSTRATIVE FIXTURE DATA") && te.includes("Trial exhausted") && te.includes("DRAFT PLACEHOLDER COPY")
    && te.includes("LOCAL DEVELOPMENT FIXTURE VIEWER"));
  const pa = await html("/dashboard?fixture=paid-active");
  check("/dashboard?fixture=paid-active: Active fixture package + badge + WAT expiry",
    pa.includes("Active fixture package") && pa.includes("ILLUSTRATIVE FIXTURE — NOT LIVE") && / WAT</.test(pa));
}

step(baseUrl ? 8 : 7, "Brand kit unchanged (public/brand/xceltech/SHA256SUMS)");
const pub = join(import.meta.dirname, "..", "public", "brand", "xceltech");
const sums = readFileSync(join(pub, "SHA256SUMS"), "utf8").trim().split("\n");
const bad = sums.filter((l) => { const [h, rel] = l.split(/\s+/); return createHash("sha256").update(readFileSync(join(pub, rel))).digest("hex") !== h; });
check(`${sums.length} files match byte-for-byte`, bad.length === 0, bad.join(", "));

if (db) await db.close();
console.log(`\nresult: ${failures === 0 ? "ALL CHECKS PASSED" : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
