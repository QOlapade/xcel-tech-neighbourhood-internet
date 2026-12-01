-- 0011_email_auth_bank_transfer.sql — Email + password customer accounts, and manual bank
-- transfers confirmed by an admin (interim payment method until Paystack is approved).
--
-- Customers:
--  * An account is identified by an e-mail address + password (scrypt hash, same format as
--    admin_users.password_hash). The phone number becomes OPTIONAL contact data; the legacy
--    phone + OTP flow still works (PHONE_OTP_ENABLED=1) and old rows are untouched.
--  * identity_verified_at is a GENERATED column: the moment the account got a usable identity
--    (verified phone OR password set). Everything that used to require phone_verified_at
--    (sessions, devices, payments, the trial-state check) now reads this column instead.
--
-- Bank transfers:
--  * provider 'bank_transfer', provider_mode 'live' (real money moves outside the app).
--  * The customer creates a pending charge priced from the packages row (same server-priced
--    rule as Paystack) and is shown the reference to put in the transfer narration.
--  * Only an admin can settle it, by recording a decision in bank_transfer_confirmations.
--    A bank-transfer charge can never reach 'success' without a 'confirmed' row (trigger).

-- ---- customers ---------------------------------------------------------------------------
ALTER TABLE customers ALTER COLUMN phone_e164 DROP NOT NULL;
ALTER TABLE customers
  ADD COLUMN email           text UNIQUE
                             CHECK (email = lower(email) AND email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
                                    AND length(email) <= 254),
  ADD COLUMN password_hash   text,
  ADD COLUMN password_set_at timestamptz,
  ADD CONSTRAINT customers_has_identity CHECK (phone_e164 IS NOT NULL OR email IS NOT NULL),
  ADD CONSTRAINT customers_password_pair CHECK (
    (password_hash IS NULL) = (password_set_at IS NULL) AND (password_hash IS NULL OR email IS NOT NULL));
ALTER TABLE customers
  ADD COLUMN identity_verified_at timestamptz
    GENERATED ALWAYS AS (COALESCE(phone_verified_at, password_set_at)) STORED;

ALTER TABLE customers DROP CONSTRAINT customers_verified_before_access;
ALTER TABLE customers ADD CONSTRAINT customers_verified_before_access
  CHECK (trial_status = 'new_customer' OR phone_verified_at IS NOT NULL OR password_set_at IS NOT NULL);

-- ---- payments ----------------------------------------------------------------------------
ALTER TABLE payment_transactions DROP CONSTRAINT payment_transactions_provider_check;
ALTER TABLE payment_transactions ADD CONSTRAINT payment_transactions_provider_check
  CHECK (provider IN ('paystack', 'test_stub', 'bank_transfer'));
ALTER TABLE payment_transactions ADD CONSTRAINT payment_transactions_bank_transfer_live
  CHECK (provider <> 'bank_transfer' OR provider_mode = 'live');

-- One row per bank-transfer charge: what the customer told us, and the admin's decision.
CREATE TABLE bank_transfer_confirmations (
  payment_transaction_id  uuid PRIMARY KEY REFERENCES payment_transactions (id) ON DELETE RESTRICT,
  payer_name              text CHECK (length(payer_name) <= 120),
  customer_note           text CHECK (length(customer_note) <= 500),
  decision                text CHECK (decision IN ('confirmed', 'rejected')),
  decided_by_admin_id     uuid REFERENCES admin_users (id) ON DELETE RESTRICT,
  decided_at              timestamptz,
  admin_note              text CHECK (length(admin_note) <= 500),
  created_at              timestamptz NOT NULL DEFAULT now(),
  CHECK ((decision IS NULL) = (decided_at IS NULL)),
  CHECK ((decision IS NULL) = (decided_by_admin_id IS NULL)),
  CHECK (decision IS NULL OR admin_note IS NOT NULL)
);

-- A decision is final: once decided, the row is frozen (corrections are reversals).
CREATE OR REPLACE FUNCTION bank_transfer_confirmations_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'bank_transfer_confirmations rows are never deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.decision IS NOT NULL THEN
    RAISE EXCEPTION 'bank transfer % is already %', OLD.payment_transaction_id, OLD.decision
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.payment_transaction_id <> OLD.payment_transaction_id THEN
    RAISE EXCEPTION 'payment_transaction_id is fixed' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER bank_transfer_confirmations_guard BEFORE UPDATE OR DELETE ON bank_transfer_confirmations
  FOR EACH ROW EXECUTE FUNCTION bank_transfer_confirmations_guard();

-- A bank-transfer charge reaches 'success' only after an admin recorded 'confirmed'.
CREATE OR REPLACE FUNCTION payment_transactions_bank_transfer_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.provider = 'bank_transfer' AND NEW.kind = 'charge' AND NEW.status = 'success' THEN
    IF NOT EXISTS (SELECT 1 FROM bank_transfer_confirmations
                    WHERE payment_transaction_id = NEW.id AND decision = 'confirmed') THEN
      RAISE EXCEPTION 'bank transfer % needs an admin confirmation before it can succeed', NEW.provider_reference
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER payment_transactions_bank_transfer_guard BEFORE INSERT OR UPDATE ON payment_transactions
  FOR EACH ROW EXECUTE FUNCTION payment_transactions_bank_transfer_guard();
