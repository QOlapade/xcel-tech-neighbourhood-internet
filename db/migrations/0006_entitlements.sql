-- 0006_entitlements.sql — Billing module: entitlements, entitlement_ledger.


-- An entitlement is one usable allowance on an account: either a PAID package or a
-- TRIAL cycle, never both. Both registered devices draw on the same entitlement.
--   * source 'paid'  -> must reference exactly one successful payment_transaction
--                       (UNIQUE: one payment can create at most one entitlement).
--   * source 'trial' -> must reference exactly one trial_cycle and NO payment.
-- This is how "a successful payment never itself issues a trial" is enforced: a trial
-- entitlement cannot be linked to a payment, and trial cycles are only created by the
-- rules in 0007_trials.sql.
-- NULL allowance means that dimension is not limited (time-only or data-only package).
CREATE TABLE entitlements (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id             uuid NOT NULL REFERENCES customers (id) ON DELETE RESTRICT,
  source_type             text NOT NULL CHECK (source_type IN ('paid', 'trial')),
  payment_transaction_id  uuid UNIQUE REFERENCES payment_transactions (id) ON DELETE RESTRICT,
  trial_cycle_id          uuid UNIQUE,   -- FK added in 0007 (circular reference)
  package_id              uuid REFERENCES packages (id) ON DELETE RESTRICT,
  time_allowance_seconds  bigint CHECK (time_allowance_seconds > 0),
  data_allowance_bytes    bigint CHECK (data_allowance_bytes > 0),
  time_used_seconds       bigint NOT NULL DEFAULT 0 CHECK (time_used_seconds >= 0),
  data_used_bytes         bigint NOT NULL DEFAULT 0 CHECK (data_used_bytes >= 0),
  status                  text NOT NULL DEFAULT 'active'
                          CHECK (status IN ('active', 'exhausted', 'expired', 'revoked')),
  activated_at            timestamptz NOT NULL DEFAULT now(),
  valid_until             timestamptz,            -- validity window; NULL for trials (no daily reset, no calendar expiry)
  ended_at                timestamptz,
  ended_reason            text CHECK (ended_reason IN ('time_exhausted', 'data_exhausted', 'validity_expired', 'reversed', 'admin_revoked')),
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CHECK (time_allowance_seconds IS NOT NULL OR data_allowance_bytes IS NOT NULL),
  -- Usage can never exceed the allowance (both devices share one balance).
  CONSTRAINT entitlements_time_within_allowance CHECK (time_allowance_seconds IS NULL OR time_used_seconds <= time_allowance_seconds),
  CONSTRAINT entitlements_data_within_allowance CHECK (data_allowance_bytes  IS NULL OR data_used_bytes  <= data_allowance_bytes),
  CONSTRAINT entitlements_paid_xor_trial CHECK (
    (source_type = 'paid'  AND payment_transaction_id IS NOT NULL AND trial_cycle_id IS NULL
                           AND package_id IS NOT NULL AND valid_until IS NOT NULL) OR
    (source_type = 'trial' AND trial_cycle_id IS NOT NULL AND payment_transaction_id IS NULL
                           AND data_allowance_bytes IS NULL AND valid_until IS NULL)
  ),
  CHECK ((status = 'active') = (ended_at IS NULL)),
  CHECK ((status = 'active') = (ended_reason IS NULL))
);
CREATE INDEX entitlements_customer_active_idx ON entitlements (customer_id) WHERE status = 'active';
CREATE TRIGGER entitlements_updated_at BEFORE UPDATE ON entitlements
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- A paid entitlement may only be created from a payment that is verified 'success',
-- a 'charge', and belongs to the same customer.
CREATE OR REPLACE FUNCTION entitlements_paid_requires_verified_payment() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE p payment_transactions%ROWTYPE;
BEGIN
  IF NEW.source_type = 'paid' THEN
    SELECT * INTO p FROM payment_transactions WHERE id = NEW.payment_transaction_id;
    IF p.status <> 'success' OR p.kind <> 'charge' OR p.customer_id <> NEW.customer_id
       OR p.package_id <> NEW.package_id THEN
      RAISE EXCEPTION 'paid entitlement requires a verified successful charge for the same customer and package'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER entitlements_paid_requires_verified_payment BEFORE INSERT ON entitlements
  FOR EACH ROW EXECUTE FUNCTION entitlements_paid_requires_verified_payment();

-- Append-only ledger of every credit and debit. Every row carries an idempotency_key
-- so retried accounting packets / webhooks cannot double-debit or double-credit.
-- At most one 'credit' row per payment. Corrections are 'reversal' rows.
-- Connected time is debited ONCE per account while >= 1 device is connected
-- (the usage worker de-duplicates overlapping device sessions before writing here);
-- data is the sum across both devices.
CREATE TABLE entitlement_ledger (
  id                      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entitlement_id          uuid NOT NULL REFERENCES entitlements (id) ON DELETE RESTRICT,
  customer_id             uuid NOT NULL REFERENCES customers (id) ON DELETE RESTRICT,
  entry_type              text NOT NULL CHECK (entry_type IN (
                            'credit', 'debit_time', 'debit_data', 'expiry', 'reversal', 'adjustment')),
  time_seconds_delta      bigint NOT NULL DEFAULT 0,
  data_bytes_delta        bigint NOT NULL DEFAULT 0,
  payment_transaction_id  uuid REFERENCES payment_transactions (id) ON DELETE RESTRICT,
  usage_record_id         bigint,       -- FK added in 0009
  reverses_entry_id       bigint REFERENCES entitlement_ledger (id) ON DELETE RESTRICT,
  idempotency_key         text NOT NULL UNIQUE,
  created_by_admin_id     uuid,         -- FK added in 0010
  note                    text,
  created_at              timestamptz NOT NULL DEFAULT now(),
  CHECK (entry_type <> 'debit_time' OR (time_seconds_delta < 0 AND data_bytes_delta = 0)),
  CHECK (entry_type <> 'debit_data' OR (data_bytes_delta < 0 AND time_seconds_delta = 0)),
  CHECK ((entry_type = 'reversal') = (reverses_entry_id IS NOT NULL)),
  CHECK (entry_type <> 'adjustment' OR created_by_admin_id IS NOT NULL)
);
CREATE UNIQUE INDEX entitlement_ledger_single_credit_per_payment
  ON entitlement_ledger (payment_transaction_id) WHERE entry_type = 'credit';
CREATE INDEX entitlement_ledger_entitlement_idx ON entitlement_ledger (entitlement_id, created_at);
CREATE TRIGGER entitlement_ledger_append_only BEFORE UPDATE OR DELETE ON entitlement_ledger
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Ledger rows must belong to the entitlement's customer. A 'credit' must carry exactly
-- the entitlement's payment (paid) or no payment at all (trial), so an unverified or
-- foreign payment can never be credited through the ledger.
CREATE OR REPLACE FUNCTION entitlement_ledger_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE e entitlements%ROWTYPE;
BEGIN
  SELECT * INTO e FROM entitlements WHERE id = NEW.entitlement_id;
  IF e.customer_id <> NEW.customer_id THEN
    RAISE EXCEPTION 'ledger row customer does not match entitlement customer' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.entry_type = 'credit' AND NEW.payment_transaction_id IS DISTINCT FROM e.payment_transaction_id THEN
    RAISE EXCEPTION 'credit must reference the entitlement''s own verified payment (or none for a trial)'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER entitlement_ledger_guard BEFORE INSERT ON entitlement_ledger
  FOR EACH ROW EXECUTE FUNCTION entitlement_ledger_guard();

