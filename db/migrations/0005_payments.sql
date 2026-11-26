-- 0005_payments.sql — Payments module: payment_transactions, payment_webhooks.


-- Provider-independent payment records (Paystack first, test mode only until the
-- live-payments gate is opened by Quadri).
--
-- Rules encoded here:
--  * provider_reference is UNIQUE, so one reference can be fulfilled at most once.
--  * amount_minor / currency are copied from packages by the SERVER at initialisation.
--  * verified_* columns hold what the server independently confirmed with the
--    provider (status, reference, currency, exact amount). A browser redirect never
--    sets them.
--  * Once settled (success / failed / abandoned) a row is immutable (trigger below).
--    Corrections are new rows with kind = 'reversal' pointing at the original.
CREATE TABLE payment_transactions (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id              uuid NOT NULL REFERENCES customers (id) ON DELETE RESTRICT,
  package_id               uuid REFERENCES packages (id) ON DELETE RESTRICT,
  kind                     text NOT NULL DEFAULT 'charge' CHECK (kind IN ('charge', 'reversal')),
  reverses_transaction_id  uuid REFERENCES payment_transactions (id) ON DELETE RESTRICT,
  provider                 text NOT NULL CHECK (provider IN ('paystack', 'test_stub')),
  provider_mode            text NOT NULL DEFAULT 'test' CHECK (provider_mode IN ('test', 'live')),
  provider_reference       text NOT NULL,
  amount_minor             bigint NOT NULL CHECK (amount_minor > 0),
  currency                 char(3) NOT NULL,
  status                   text NOT NULL DEFAULT 'initialized'
                           CHECK (status IN ('initialized', 'pending', 'success', 'failed', 'abandoned')),
  verified_status          text,
  verified_amount_minor    bigint,
  verified_currency        char(3),
  verified_at              timestamptz,
  settled_at               timestamptz,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payment_transactions_reference_unique UNIQUE (provider, provider_reference),
  CHECK ((kind = 'reversal') = (reverses_transaction_id IS NOT NULL)),
  CHECK (kind = 'reversal' OR package_id IS NOT NULL),
  -- 'success' is only reachable with a server-side verification that matched exactly.
  CONSTRAINT payment_transactions_success_requires_verification CHECK (status <> 'success' OR (
           verified_at IS NOT NULL
           AND verified_status = 'success'
           AND verified_amount_minor = amount_minor
           AND verified_currency = currency)),
  CONSTRAINT payment_transactions_settled_at CHECK ((status IN ('success', 'failed', 'abandoned')) = (settled_at IS NOT NULL))
);
-- Also unique across providers, matching the spec's "unique database constraint".
CREATE UNIQUE INDEX payment_transactions_reference_global ON payment_transactions (provider_reference);
CREATE INDEX payment_transactions_customer_idx ON payment_transactions (customer_id, created_at DESC);

CREATE OR REPLACE FUNCTION payment_transactions_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payment_transactions rows are never deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.settled_at IS NOT NULL THEN
    RAISE EXCEPTION 'settled payment % is append-only; record a reversal instead', OLD.provider_reference
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.amount_minor <> OLD.amount_minor OR NEW.currency <> OLD.currency
     OR NEW.provider_reference <> OLD.provider_reference OR NEW.customer_id <> OLD.customer_id
     OR NEW.package_id IS DISTINCT FROM OLD.package_id THEN
    RAISE EXCEPTION 'amount, currency, reference, customer and package are fixed at initialisation'
      USING ERRCODE = 'restrict_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER payment_transactions_guard BEFORE UPDATE OR DELETE ON payment_transactions
  FOR EACH ROW EXECUTE FUNCTION payment_transactions_guard();

-- Reversals (refunds / corrections) are new rows. A reversal must point at a settled
-- successful CHARGE of the same customer and currency, and may not exceed it. Default
-- policy: at most one reversal per charge (full reversal). The refund policy itself is
-- an open decision; this keeps the ledger simple until Quadri sets it.
CREATE UNIQUE INDEX payment_transactions_one_reversal_per_charge
  ON payment_transactions (reverses_transaction_id) WHERE kind = 'reversal';

CREATE OR REPLACE FUNCTION payment_transactions_reversal_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE o payment_transactions%ROWTYPE;
BEGIN
  IF NEW.kind = 'reversal' THEN
    SELECT * INTO o FROM payment_transactions WHERE id = NEW.reverses_transaction_id;
    IF o.kind <> 'charge' OR o.status <> 'success' OR o.customer_id <> NEW.customer_id
       OR o.currency <> NEW.currency OR NEW.amount_minor > o.amount_minor THEN
      RAISE EXCEPTION 'a reversal must reference a settled successful charge of the same customer and currency, and not exceed it'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER payment_transactions_reversal_guard BEFORE INSERT ON payment_transactions
  FOR EACH ROW EXECUTE FUNCTION payment_transactions_reversal_guard();

-- Every webhook delivery is stored (duplicates included, for audit). idempotency_key is
-- computed by the server (e.g. provider + event + reference). At most ONE delivery per
-- key can ever reach processing_result = 'credited' (partial unique index), so a
-- duplicated webhook cannot credit twice even if processed concurrently.
CREATE TABLE payment_webhooks (
  id                      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider                text NOT NULL CHECK (provider IN ('paystack', 'test_stub')),
  event_type              text NOT NULL,
  provider_reference      text,
  idempotency_key         text NOT NULL,
  signature_valid         boolean NOT NULL,
  payload                 jsonb NOT NULL,
  payload_sha256          text NOT NULL,
  payment_transaction_id  uuid REFERENCES payment_transactions (id) ON DELETE RESTRICT,
  processing_result       text NOT NULL DEFAULT 'received' CHECK (processing_result IN (
                            'received', 'credited', 'duplicate_ignored', 'rejected_signature',
                            'rejected_verification', 'no_matching_transaction', 'error')),
  received_at             timestamptz NOT NULL DEFAULT now(),
  processed_at            timestamptz,
  CHECK (processing_result <> 'credited' OR (signature_valid AND payment_transaction_id IS NOT NULL))
);
CREATE UNIQUE INDEX payment_webhooks_single_credit
  ON payment_webhooks (provider, idempotency_key) WHERE processing_result = 'credited';
CREATE INDEX payment_webhooks_reference_idx ON payment_webhooks (provider_reference);

