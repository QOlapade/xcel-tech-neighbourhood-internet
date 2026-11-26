// Database CLI: npm run db:migrate | db:seed | db:reset | db:status
// Target: DATABASE_URL (local PostgreSQL) if set, else PGlite at PGLITE_DATA_DIR
// (default .data/pglite, git-ignored). Never point this at a production or shared database.
import { openDatabase } from "../src/db/client.ts";
import { dropAll, migrate, seed, type AppliedFile } from "../src/db/migrate.ts";

const command = process.argv[2];

function describeTarget(): string {
  if (!process.env.DATABASE_URL) return `PGlite at ${process.env.PGLITE_DATA_DIR || ".data/pglite"}`;
  const url = new URL(process.env.DATABASE_URL);
  return `PostgreSQL ${url.hostname}:${url.port || 5432}${url.pathname}`;
}

/** reset only runs against PGlite or a PostgreSQL on this machine. */
function assertResettable(): void {
  if (!process.env.DATABASE_URL) return;
  const host = new URL(process.env.DATABASE_URL).hostname;
  if (!["localhost", "127.0.0.1", "::1", "[::1]", ""].includes(host)) {
    console.error(`refusing to reset non-local database host "${host}"`);
    process.exit(1);
  }
}

const print = (files: AppliedFile[]) => files.forEach((f) => console.log(`${f.status.padEnd(15)} ${f.name}`));

if (!["migrate", "seed", "reset", "status"].includes(command)) {
  console.error("usage: node scripts/db.ts migrate|seed|reset|status");
  process.exit(2);
}

console.log(`target: ${describeTarget()}`);
if (command === "reset") assertResettable();
const db = await openDatabase();
try {
  if (command === "reset") {
    await dropAll(db);
    console.log("dropped schema public");
  }
  if (command === "migrate" || command === "reset") print(await migrate(db));
  if (command === "seed" || command === "reset") print(await seed(db));
  if (command === "status") {
    const rows = await db.query<{ name: string; applied_at: Date }>(
      "SELECT name, applied_at FROM schema_migrations ORDER BY name").catch(() => []);
    rows.forEach((r) => console.log(`${r.applied_at.toISOString()}  ${r.name}`));
    if (!rows.length) console.log("no migrations applied");
  }
} finally {
  await db.close();
}
