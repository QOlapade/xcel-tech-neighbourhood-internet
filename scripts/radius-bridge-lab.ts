// Loopback HTTP bridge + session worker + mock NAS for the REAL FreeRADIUS lab proof
// (scripts/freeradius-lab-p2-dev-08.sh). Not used by the app or tests.
//
// Starts a FRESH in-memory PGlite database seeded through the real contracts with three
// fictional lab accounts, serves /api/internal/radius/{authorize,accounting} on 127.0.0.1
// (ephemeral port) via the same handlers the Next.js routes use, and a loopback mock NAS CoA
// receiver. Prints one READY line (JSON) to stdout; on SIGTERM / SIGINT prints a JSON summary
// of radius_sessions / usage_records / network_events / audit_logs and closes everything.
// Lab-only secrets come from the environment set by the shell script (never committed).
import http from "node:http";
import { createPgliteDb } from "../src/db/client.ts";
import { registerDevice } from "../src/db/devices.ts";
import { connectDevice, recordUsage } from "../src/db/entitlements.ts";
import { migrate, seed } from "../src/db/migrate.ts";
import { createPayment, ingestPaymentWebhook } from "../src/db/payments.ts";
import type { Package } from "../src/db/types.ts";
import { AccountingWorker, DynAuthClient, handleRadiusAccounting, handleRadiusAuthorize, MockNasCoaServer, RadiusAuthorizer, loadRadiusConfig } from "../src/radius/index.ts";

globalThis.fetch = (() => { throw new Error("NETWORK CALL attempted by the RADIUS bridge lab"); }) as typeof fetch;

const cfg = loadRadiusConfig(process.env);
if (cfg.mode !== "lab_udp") throw new Error("RADIUS_MODE=lab_udp required");
const db = await createPgliteDb("memory://");
await migrate(db);
await seed(db);

async function customer(phone: string, mac: string) {
  const [c] = await db.query<{ id: string }>("INSERT INTO customers (phone_e164, phone_verified_at) VALUES ($1, now()) RETURNING id", [phone]);
  const r = await registerDevice(db, { customerId: c.id, macAddress: mac });
  if (!r.ok) throw new Error(r.reason);
  return { customerId: c.id, deviceId: r.device.id, mac };
}
const trial = await customer("+2340008000001", "02:aa:08:00:00:01");
const exhausted = await customer("+2340008000002", "02:aa:08:00:00:02");
await connectDevice(db, exhausted);
await recordUsage(db, { customerId: exhausted.customerId, idempotencyKey: "lab-trial-used", connectedSeconds: 3600, dataBytes: 0 });
const dataCap = await customer("+2340008000003", "02:aa:08:00:00:03");
await connectDevice(db, dataCap);
await recordUsage(db, { customerId: dataCap.customerId, idempotencyKey: "lab-trial-used-3", connectedSeconds: 3600, dataBytes: 0 });
const [pkg] = await db.query<Package>(
  `INSERT INTO packages (code, name, package_type, data_allowance_bytes, validity_seconds, price_minor, approval_status, is_sellable, notes)
   VALUES ('LAB-FICTIONAL-1MB', 'Fictional 1 MB lab package', 'data', 1000000, 86400, 12345, 'fixture', false, 'FICTIONAL LAB DATA - not a tariff') RETURNING *`);
await createPayment(db, { customerId: dataCap.customerId, packageId: pkg.id, provider: "test_stub", mode: "test", reference: "LAB-P2DEV08-1" });
await ingestPaymentWebhook(db, { provider: "test_stub", eventType: "charge.success", reference: "LAB-P2DEV08-1", idempotencyKey: "lab:1",
  signatureValid: true, payload: { lab: true } }, async (_p, reference) => ({ status: "success", reference, amountMinor: 12345, currency: "NGN" }));

const nas = new MockNasCoaServer({ secret: cfg.coaSecret! });
const coaPort = await nas.start(0);
const dynAuth = new DynAuthClient({ target: { host: "127.0.0.1", port: coaPort, secret: cfg.coaSecret! }, timeoutMs: 500, retries: 1 });
const ctx = {
  authorizer: new RadiusAuthorizer({ db, interimIntervalSeconds: cfg.interimIntervalSeconds }),
  worker: new AccountingWorker({ db, dynAuth }),
};

const server = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = Buffer.concat(chunks).toString("utf8");
  const request = new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers: req.headers as Record<string, string>, body: req.method === "POST" ? body : undefined });
  const handler = req.url === "/api/internal/radius/authorize" ? handleRadiusAuthorize : req.url === "/api/internal/radius/accounting" ? handleRadiusAccounting : null;
  const response = handler ? await handler(request, async () => ctx) : new Response("not found", { status: 404 });
  const text = await response.text();
  const logged = Object.fromEntries(Object.entries(JSON.parse(body || "{}") as Record<string, { value?: unknown[] }>)
    .filter(([k]) => k !== "User-Password" && k !== "Message-Authenticator") // never log credentials / MACs of the packet
    .map(([k, v]) => [k, v?.value?.[0] ?? v]));
  console.log(JSON.stringify({ bridge: req.url, status: response.status, request: logged, response: text ? JSON.parse(text) : null }));
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(text);
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const port = (server.address() as { port: number }).port;
console.log(`READY ${JSON.stringify({ bridgeUrl: `http://127.0.0.1:${port}`, coaPort, trialMac: trial.mac, exhaustedMac: exhausted.mac, dataCapMac: dataCap.mac })}`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const summary = {
    radius_sessions: await db.query("SELECT acct_session_id, status, session_time_seconds, input_octets, output_octets, terminate_cause, disconnect_result, calling_station_id FROM radius_sessions ORDER BY started_at"),
    usage_records: await db.query("SELECT source, account_connected_seconds, input_octets, output_octets FROM usage_records ORDER BY id"),
    network_events: await db.query("SELECT event_type, details->>'trigger' AS trigger, details->>'acct_session_id' AS acct_session_id FROM network_events ORDER BY id"),
    audit_actions: await db.query("SELECT action, count(*)::int AS n FROM audit_logs WHERE actor_type = 'radius' GROUP BY action ORDER BY action"),
    mock_nas_received: nas.received,
  };
  console.log(`SUMMARY ${JSON.stringify(summary, null, 2)}`);
  await new Promise<void>((r) => server.close(() => r()));
  await nas.stop();
  await db.close();
  console.log("BRIDGE_STOPPED");
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
