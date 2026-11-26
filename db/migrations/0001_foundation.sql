-- 0001_foundation.sql
-- Xcel Tech Neighbourhood Internet, Version 1.1 data modules. DRAFT (P2-DEV-01).
-- Target: local PostgreSQL (>= 13; gen_random_uuid() is built in). Not applied to any
-- production or shared database. Final review and tests belong to P2-DEV-02.
--
-- Shared helpers used by later migrations.

BEGIN;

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

COMMIT;
