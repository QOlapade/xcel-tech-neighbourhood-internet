// Exercises the node-postgres (DATABASE_URL) code path over the real PostgreSQL wire
// protocol. No PostgreSQL server is installed on this box, so PGlite is served on a random
// local port with @electric-sql/pglite-socket and node-postgres connects to it.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { openDatabase, type Db } from "../src/db/client.ts";
import { ContractError } from "../src/db/common.ts";
import { migrate, seed } from "../src/db/migrate.ts";
import { createPayment } from "../src/db/payments.ts";
import { registerDevice } from "../src/db/devices.ts";

describe("standard PostgreSQL driver (DATABASE_URL)", () => {
  let lite: PGlite;
  let server: PGLiteSocketServer;
  let db: Db;
  before(async () => {
    lite = await PGlite.create();
    server = new PGLiteSocketServer({ db: lite, port: 0, host: "127.0.0.1" });
    await server.start();
    db = await openDatabase({ DATABASE_URL: `postgres://postgres@${server.getServerConn()}/postgres` });
  });
  after(async () => {
    await db.close();
    await server.stop();
    await lite.close();
  });

  it("applies migrations + seed and enforces the same rules through node-postgres", async () => {
    assert.equal(db.driver, "postgres");
    const applied = [...(await migrate(db)), ...(await seed(db))];
    assert.equal(applied.length, 14);
    const [{ n }] = await db.query<{ n: number }>(
      "SELECT count(*) AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name <> 'schema_migrations'");
    assert.equal(n, 23, "int8 is parsed as a number");

    const [c] = await db.query<{ id: string }>(
      "INSERT INTO customers (phone_e164, phone_verified_at) VALUES ('+2340009999999', now()) RETURNING id");
    for (const mac of ["02:bb:00:00:00:01", "02:bb:00:00:00:02"]) {
      assert.ok((await registerDevice(db, { customerId: c.id, macAddress: mac })).ok);
    }
    assert.deepEqual(await registerDevice(db, { customerId: c.id, macAddress: "02:bb:00:00:00:03" }),
      { ok: false, reason: "device_limit_reached" });

    const [pkg] = await db.query<{ id: string }>(
      `INSERT INTO packages (code, name, package_type, time_allowance_seconds, validity_seconds, price_minor, approval_status, notes)
       VALUES ('TEST-FICTIONAL-PG', 'Fictional test package', 'time', 3600, 86400, 12345, 'fixture', 'FICTIONAL TEST DATA') RETURNING id`);
    const input = { customerId: c.id, packageId: pkg.id, provider: "test_stub" as const, mode: "test" as const, reference: "PG-REF-1" };
    await createPayment(db, input);
    await assert.rejects(createPayment(db, input), (e) => e instanceof ContractError && e.code === "duplicate_payment_reference");
  });
});
