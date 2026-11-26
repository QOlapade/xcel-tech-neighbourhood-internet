// Minimal SQL executor used by the migration runner and the contract functions.
//
//  * Default (no DATABASE_URL): PGlite, PostgreSQL compiled to WASM. Zero setup.
//    Persisted under PGLITE_DATA_DIR (default .data/pglite, git-ignored); tests use
//    "memory://" so every run starts from an empty database.
//  * DATABASE_URL=postgres://user@localhost:5432/xcel_dev -> a standard local PostgreSQL
//    (>= 13) through node-postgres. Hosted databases are behind Quadri's spend gate (D3).
//
// Both drivers return int8 as a JS number (see types.ts).
import { mkdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";

export interface Queryable {
  /** Parameterised query ($1, $2, …). Returns the rows. */
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Runs a multi-statement script without parameters (migrations, seeds). */
  exec(sql: string): Promise<void>;
}

export interface Db extends Queryable {
  /** Runs fn in one transaction: COMMIT on success, ROLLBACK if fn throws. */
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  readonly driver: "pglite" | "postgres";
}

const INT8_OID = 20;

export async function createPgliteDb(dataDir = "memory://"): Promise<Db> {
  if (!dataDir.includes("://")) mkdirSync(dataDir, { recursive: true });
  const lite = await PGlite.create({ dataDir, parsers: { [INT8_OID]: (v: string) => Number(v) } });
  return {
    driver: "pglite",
    async query<T>(sql: string, params: unknown[] = []) {
      return (await lite.query<T>(sql, params)).rows;
    },
    async exec(sql: string) {
      await lite.exec(sql);
    },
    transaction<T>(fn: (tx: Queryable) => Promise<T>) {
      return lite.transaction((tx) =>
        fn({
          async query<R>(sql: string, params: unknown[] = []) {
            return (await tx.query<R>(sql, params)).rows;
          },
          async exec(sql: string) {
            await tx.exec(sql);
          },
        }),
      );
    },
    close: () => lite.close(),
  };
}

pg.types.setTypeParser(INT8_OID, (v: string) => Number(v));

function wrapPgClient(client: pg.Pool | pg.PoolClient): Queryable {
  return {
    async query<T>(sql: string, params: unknown[] = []) {
      return (await client.query(sql, params)).rows as T[];
    },
    async exec(sql: string) {
      await client.query(sql);
    },
  };
}

export function createPostgresDb(connectionString: string): Db {
  const pool = new pg.Pool({ connectionString, max: 5 });
  return {
    driver: "postgres",
    ...wrapPgClient(pool),
    async transaction<T>(fn: (tx: Queryable) => Promise<T>) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn(wrapPgClient(client));
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

/** DATABASE_URL -> local PostgreSQL; otherwise PGlite at PGLITE_DATA_DIR (default .data/pglite). */
export function openDatabase(
  env: Record<string, string | undefined> = process.env,
): Promise<Db> {
  if (env.DATABASE_URL) return Promise.resolve(createPostgresDb(env.DATABASE_URL));
  return createPgliteDb(env.PGLITE_DATA_DIR || ".data/pglite");
}

/** SQLSTATE and constraint name of a PostgreSQL error from either driver. */
export function pgError(err: unknown): { code?: string; constraint?: string; message: string } {
  const e = err as { code?: string; constraint?: string; message?: string };
  return { code: e?.code, constraint: e?.constraint, message: e?.message ?? String(err) };
}
