// Applies db/migrations/*.sql then (optionally) db/seeds/*.sql in filename order.
// Each file runs in its own transaction and is recorded in schema_migrations with a
// SHA-256 checksum, so re-running is a no-op and an edited, already-applied file is
// refused instead of silently drifting.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "./client.ts";

// Repo root: next to this file under Node (scripts, tests); the working directory inside a
// Next.js server bundle, where import.meta.dirname does not point at the source tree.
function repoRoot(): string {
  const here = import.meta.dirname;
  if (here) {
    const candidate = join(here, "..", "..");
    if (existsSync(join(candidate, "db", "migrations"))) return candidate;
  }
  return process.cwd();
}
const ROOT = repoRoot();
export const MIGRATIONS_DIR = join(ROOT, "db", "migrations");
export const SEEDS_DIR = join(ROOT, "db", "seeds");

export interface AppliedFile {
  name: string;
  status: "applied" | "already_applied";
}

async function applyDir(db: Db, dir: string, prefix: string): Promise<AppliedFile[]> {
  await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name        text PRIMARY KEY,
    checksum    text NOT NULL,
    applied_at  timestamptz NOT NULL DEFAULT now()
  )`);
  const results: AppliedFile[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    const name = `${prefix}/${file}`;
    const sql = readFileSync(join(dir, file), "utf8");
    const checksum = createHash("sha256").update(sql).digest("hex");
    const [existing] = await db.query<{ checksum: string }>(
      "SELECT checksum FROM schema_migrations WHERE name = $1", [name]);
    if (existing) {
      if (existing.checksum !== checksum) {
        throw new Error(`${name} was edited after it was applied; write a new migration instead`);
      }
      results.push({ name, status: "already_applied" });
      continue;
    }
    await db.transaction(async (tx) => {
      await tx.exec(sql);
      await tx.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [name, checksum]);
    });
    results.push({ name, status: "applied" });
  }
  return results;
}

export const migrate = (db: Db) => applyDir(db, MIGRATIONS_DIR, "migrations");
export const seed = (db: Db) => applyDir(db, SEEDS_DIR, "seeds");

/** Drops every object in the public schema. Development databases only. */
export async function dropAll(db: Db): Promise<void> {
  await db.exec("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
}
