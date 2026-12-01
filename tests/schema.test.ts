import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Db } from "../src/db/client.ts";
import { migrate, seed } from "../src/db/migrate.ts";
import { TABLE_NAMES, type Package } from "../src/db/types.ts";
import { freshDb } from "./helpers.ts";

describe("migrations and seed", () => {
  let db: Db;
  before(async () => { db = await freshDb(); });
  after(() => db.close());

  it("creates exactly the 23 tables (Version 1.1 + bank transfers + device ownership + portal logins) on a fresh database", async () => {
    const rows = await db.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name <> 'schema_migrations' ORDER BY 1`);
    assert.deepEqual(rows.map((r) => r.table_name), [...TABLE_NAMES].sort());
  });

  it("records every file and is a no-op when re-run", async () => {
    const applied = await db.query<{ name: string }>("SELECT name FROM schema_migrations ORDER BY name");
    assert.equal(applied.length, 14); // 13 migrations + 1 seed
    const again = [...(await migrate(db)), ...(await seed(db))];
    assert.ok(again.every((f) => f.status === "already_applied"));
  });

  it("seeds only fixture packages that are labelled illustrative, unpriced and not sellable", async () => {
    const pkgs = await db.query<Package>("SELECT * FROM packages ORDER BY code");
    assert.equal(pkgs.length, 6);
    for (const p of pkgs) {
      assert.equal(p.approval_status, "fixture", p.code);
      assert.equal(p.is_sellable, false, p.code);
      assert.equal(p.price_minor, null, `${p.code} must not carry a price`);
      assert.match(p.code, /^FIXTURE-/);
      assert.match(p.name, /illustrative fixture/i);
      assert.match(p.notes ?? "", /^ILLUSTRATIVE FIXTURE/);
    }
  });

  it("refuses to make a fixture package sellable", async () => {
    await assert.rejects(db.query("UPDATE packages SET is_sellable = true, price_minor = 100 WHERE code = 'FIXTURE-STARTER'"),
      /packages_only_approved_priced_sellable/);
  });
});
