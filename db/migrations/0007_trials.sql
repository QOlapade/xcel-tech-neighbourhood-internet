-- 0007_trials.sql — Trials module: trial_cycles, trial_history.


-- A trial cycle is 60 accumulated connected minutes (3600 s) per the confirmed
-- requirements. Disconnecting does not reset it; there is no daily renewal and no
-- calendar expiry. Cycles are created only for two reasons:
--   'first_registration'       -> exactly once per customer, ever (partial unique index);
--   'paid_allowance_exhausted' -> exactly once per exhausted PAID entitlement
--                                  (UNIQUE triggering_entitlement_id + trigger check).
-- There is deliberately no reason value for "payment succeeded": a payment never
-- issues a trial.
CREATE TABLE trial_cycles (
  id                         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id                uuid NOT NULL REFERENCES customers (id) ON DELETE RESTRICT,
  cycle_number               integer NOT NULL CHECK (cycle_number >= 1),
  issued_reason              text NOT NULL CONSTRAINT trial_cycles_issue_reason CHECK (issued_reason IN ('first_registration', 'paid_allowance_exhausted')),
  triggering_entitlement_id  uuid UNIQUE REFERENCES entitlements (id) ON DELETE RESTRICT,
  allowance_seconds          integer NOT NULL DEFAULT 3600 CHECK (allowance_seconds = 3600),
  used_seconds               integer NOT NULL DEFAULT 0 CHECK (used_seconds >= 0),
  status                     text NOT NULL DEFAULT 'eligible'
                             CHECK (status IN ('eligible', 'active', 'exhausted')),
  issued_at                  timestamptz NOT NULL DEFAULT now(),
  started_at                 timestamptz,
  exhausted_at               timestamptz,
  UNIQUE (customer_id, cycle_number),
  CHECK ((issued_reason = 'first_registration') = (triggering_entitlement_id IS NULL)),
  CHECK ((issued_reason = 'first_registration') = (cycle_number = 1)),
  CHECK (status = 'eligible' OR started_at IS NOT NULL),
  CHECK ((status = 'exhausted') = (exhausted_at IS NOT NULL)),
  CHECK (used_seconds <= allowance_seconds),
  CHECK (status <> 'exhausted' OR used_seconds = allowance_seconds)
);
CREATE UNIQUE INDEX trial_cycles_one_first_trial
  ON trial_cycles (customer_id) WHERE issued_reason = 'first_registration';
-- At most one open (eligible or active) trial per customer at any time.
CREATE UNIQUE INDEX trial_cycles_one_open
  ON trial_cycles (customer_id) WHERE status IN ('eligible', 'active');

-- Later trials require the triggering entitlement to be a PAID entitlement of the same
-- customer that has actually been exhausted (time or data), not expired/reversed.
CREATE OR REPLACE FUNCTION trial_cycles_require_exhausted_paid() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE e entitlements%ROWTYPE;
BEGIN
  IF NEW.issued_reason = 'paid_allowance_exhausted' THEN
    SELECT * INTO e FROM entitlements WHERE id = NEW.triggering_entitlement_id;
    IF e.source_type <> 'paid' OR e.status <> 'exhausted' OR e.customer_id <> NEW.customer_id
       OR e.ended_reason NOT IN ('time_exhausted', 'data_exhausted') THEN
      RAISE EXCEPTION 'a later trial requires an exhausted paid entitlement of the same customer'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trial_cycles_require_exhausted_paid BEFORE INSERT ON trial_cycles
  FOR EACH ROW EXECUTE FUNCTION trial_cycles_require_exhausted_paid();

ALTER TABLE entitlements
  ADD CONSTRAINT entitlements_trial_cycle_fk
  FOREIGN KEY (trial_cycle_id) REFERENCES trial_cycles (id) ON DELETE RESTRICT;

-- A trial entitlement grants exactly the cycle's 60 minutes to the cycle's own customer.
CREATE OR REPLACE FUNCTION entitlements_trial_matches_cycle() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE c trial_cycles%ROWTYPE;
BEGIN
  IF NEW.source_type = 'trial' THEN
    SELECT * INTO c FROM trial_cycles WHERE id = NEW.trial_cycle_id;
    IF c.customer_id <> NEW.customer_id OR NEW.time_allowance_seconds IS DISTINCT FROM c.allowance_seconds::bigint THEN
      RAISE EXCEPTION 'trial entitlement must match its trial cycle (customer and 3600 s allowance)'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER entitlements_trial_matches_cycle BEFORE INSERT ON entitlements
  FOR EACH ROW EXECUTE FUNCTION entitlements_trial_matches_cycle();

-- Append-only trial history (issue, start, usage, exhaustion).
CREATE TABLE trial_history (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  trial_cycle_id     uuid NOT NULL REFERENCES trial_cycles (id) ON DELETE RESTRICT,
  customer_id        uuid NOT NULL REFERENCES customers (id) ON DELETE RESTRICT,
  event_type         text NOT NULL CHECK (event_type IN (
                       'issued', 'started', 'usage_recorded', 'session_stopped', 'exhausted')),
  seconds_delta      integer NOT NULL DEFAULT 0,
  remaining_seconds  integer NOT NULL CHECK (remaining_seconds >= 0),
  details            jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX trial_history_cycle_idx ON trial_history (trial_cycle_id, occurred_at);
CREATE TRIGGER trial_history_append_only BEFORE UPDATE OR DELETE ON trial_history
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

