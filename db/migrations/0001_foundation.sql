-- 0001_foundation.sql
-- Xcel Tech Neighbourhood Internet, Version 1.1 data modules.
-- Target: PostgreSQL >= 13 (gen_random_uuid() is built in). Default host is a LOCAL
-- PostgreSQL (decision D3); tests and zero-setup development use PGlite.
--
-- Migration files contain no BEGIN/COMMIT: the runner (src/db/migrate.ts) applies each
-- file inside its own transaction and records it in schema_migrations. With psql, use
-- `psql -1 -v ON_ERROR_STOP=1 -f <file>` so each file is also atomic.
--
-- Shared helpers used by later migrations.

-- Keeps updated_at current on mutable tables.
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- Blocks UPDATE and DELETE on append-only tables (ledger, events, audit).
-- Corrections are written as new reversal / adjustment rows, never by editing history.
CREATE OR REPLACE FUNCTION forbid_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'table % is append-only: % is not allowed (write a reversal entry instead)',
    TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

