-- 0003_devices.sql — Device management module: registered_devices, device_events.


-- Maximum two registered devices per account, enforced by the database:
-- slot must be 1 or 2, and only one ACTIVE device may hold each slot.
-- A third device therefore cannot be registered while two are active.
-- MAC addresses are what the AP observes; private MAC randomisation means a MAC is
-- NOT a permanent hardware identity, so replacement is modelled explicitly
-- (status 'replaced' + replaced_by_device_id). The replacement POLICY (how often,
-- who approves) is an open decision for Quadri and is not encoded here.
CREATE TABLE registered_devices (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id            uuid NOT NULL REFERENCES customers (id) ON DELETE RESTRICT,
  slot                   smallint NOT NULL CHECK (slot IN (1, 2)),
  mac_address            macaddr NOT NULL,
  label                  text,
  status                 text NOT NULL DEFAULT 'active'
                         CHECK (status IN ('active', 'removed', 'replaced')),
  replaced_by_device_id  uuid REFERENCES registered_devices (id),
  registered_at          timestamptz NOT NULL DEFAULT now(),
  removed_at             timestamptz,
  CHECK ((status = 'active') = (removed_at IS NULL)),
  CHECK (status <> 'replaced' OR replaced_by_device_id IS NOT NULL)
);
CREATE UNIQUE INDEX registered_devices_one_active_per_slot
  ON registered_devices (customer_id, slot) WHERE status = 'active';
-- A MAC can be active on only one account at a time.
CREATE UNIQUE INDEX registered_devices_active_mac
  ON registered_devices (mac_address) WHERE status = 'active';

-- Hard limit: at most 2 ACTIVE devices per customer. Raised with a stable message so the
-- application can map it to "third device rejected". The partial unique index above is
-- the concurrency backstop if two inserts race.
CREATE OR REPLACE FUNCTION registered_devices_enforce_limit() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'active' AND (TG_OP = 'INSERT' OR OLD.status <> 'active') THEN
    IF (SELECT count(*) FROM registered_devices
         WHERE customer_id = NEW.customer_id AND status = 'active' AND id <> NEW.id) >= 2 THEN
      RAISE EXCEPTION 'device_limit_reached: customer % already has 2 active devices', NEW.customer_id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER registered_devices_enforce_limit BEFORE INSERT OR UPDATE ON registered_devices
  FOR EACH ROW EXECUTE FUNCTION registered_devices_enforce_limit();

-- Append-only device history, including rejected third-device attempts.
CREATE TABLE device_events (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id  uuid NOT NULL REFERENCES customers (id) ON DELETE RESTRICT,
  device_id    uuid REFERENCES registered_devices (id) ON DELETE RESTRICT,
  event_type   text NOT NULL CHECK (event_type IN (
                 'registered', 'authenticated', 'removed', 'replacement_requested',
                 'replaced', 'third_device_rejected', 'mac_changed')),
  observed_mac macaddr,
  details      jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX device_events_customer_idx ON device_events (customer_id, occurred_at DESC);
CREATE TRIGGER device_events_append_only BEFORE UPDATE OR DELETE ON device_events
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

