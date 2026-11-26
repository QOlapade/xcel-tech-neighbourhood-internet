-- 0002_customers.sql — Customer management module: customers, phone_verifications. DRAFT.

BEGIN;

-- One verified mobile number per account. The account (not the MAC address) is the
-- primary identity, so changing a MAC, reinstalling a browser or registering a
-- different device cannot reset trial eligibility.
--
-- trial_status is the persistent per-customer state of the trial/entitlement state
-- machine (spec: "persistent trial_cycle_count and trial_status for each customer").
-- It lives in PostgreSQL, never in the browser or on the device.
CREATE TABLE customers (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_e164         text NOT NULL UNIQUE
                     CHECK (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  phone_verified_at  timestamptz,
  display_name       text,
  account_status     text NOT NULL DEFAULT 'active'
                     CHECK (account_status IN ('active', 'suspended', 'closed')),
  trial_status       text NOT NULL DEFAULT 'new_customer'
                     CHECK (trial_status IN (
                       'new_customer',      -- registered, no trial started yet
                       'free_trial',        -- a 60-minute trial cycle is active
                       'payment_required',  -- trial exhausted, no paid allowance
                       'paid_access',       -- a verified paid entitlement is active
                       'trial_eligible'     -- paid allowance exhausted, next trial may start
                     )),
  trial_cycle_count  integer NOT NULL DEFAULT 0 CHECK (trial_cycle_count >= 0),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  -- A customer cannot leave 'new_customer' without a verified phone.
  CONSTRAINT customers_verified_before_access
    CHECK (trial_status = 'new_customer' OR phone_verified_at IS NOT NULL)
);
CREATE TRIGGER customers_updated_at BEFORE UPDATE ON customers
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- OTP attempts. Codes are stored only as hashes. The SMS provider is NOT chosen yet
-- (open decision / spend gate); provider is free text so a dev stub can be recorded.
CREATE TABLE phone_verifications (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id    uuid REFERENCES customers (id) ON DELETE RESTRICT,
  phone_e164     text NOT NULL CHECK (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  code_hash      text NOT NULL,
  provider       text NOT NULL,             -- e.g. 'dev_stub' until a provider is approved
  status         text NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'verified', 'expired', 'failed')),
  attempt_count  integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  expires_at     timestamptz NOT NULL,
  verified_at    timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'verified') = (verified_at IS NOT NULL))
);
CREATE INDEX phone_verifications_phone_idx ON phone_verifications (phone_e164, created_at DESC);

COMMIT;
