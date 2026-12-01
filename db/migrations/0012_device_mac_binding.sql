-- 0012_device_mac_binding.sql — One device (MAC address) belongs to ONE account, for good.
--
-- Before this, a MAC could only be ACTIVE on one account at a time, so removing a device from
-- account A let account B register it (and claim another free trial on it). Now the first
-- account to register a MAC owns it: no other account can ever register that MAC, even after
-- it is removed. The owner can remove and re-add it freely.
--
-- Genuine hand-overs (a phone sold or given away) go through an admin: "release" frees the
-- binding (audited, with a reason) and the next account to register the MAC owns it.
--
-- Caveat (see 0003): phones use private / randomised MACs. A MAC is per network and stays
-- stable unless the user resets it or turns on "rotating" addresses, so a determined person
-- can still present a new MAC. This rule stops casual account-hopping, not that.

CREATE TABLE device_mac_bindings (
  mac_address            macaddr PRIMARY KEY,
  customer_id            uuid NOT NULL REFERENCES customers (id) ON DELETE RESTRICT,
  bound_at               timestamptz NOT NULL DEFAULT now(),
  released_at            timestamptz,
  released_by_admin_id   uuid REFERENCES admin_users (id) ON DELETE RESTRICT,
  release_reason         text CHECK (length(release_reason) <= 500),
  CHECK ((released_at IS NULL) = (released_by_admin_id IS NULL)),
  CHECK ((released_at IS NULL) = (release_reason IS NULL))
);
CREATE INDEX device_mac_bindings_customer_idx ON device_mac_bindings (customer_id);

-- Existing devices: the account that registered each MAC first owns it.
INSERT INTO device_mac_bindings (mac_address, customer_id, bound_at)
SELECT DISTINCT ON (mac_address) mac_address, customer_id, registered_at
  FROM registered_devices
 ORDER BY mac_address, registered_at, id;

-- Every registration (or re-activation) checks and records the binding.
CREATE OR REPLACE FUNCTION registered_devices_bind_mac() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE b device_mac_bindings%ROWTYPE;
BEGIN
  IF NEW.status <> 'active' OR (TG_OP = 'UPDATE' AND OLD.status = 'active' AND OLD.mac_address = NEW.mac_address) THEN
    RETURN NEW;
  END IF;
  SELECT * INTO b FROM device_mac_bindings WHERE mac_address = NEW.mac_address FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO device_mac_bindings (mac_address, customer_id) VALUES (NEW.mac_address, NEW.customer_id);
  ELSIF b.customer_id = NEW.customer_id THEN
    NULL; -- the owner re-adding its own device
  ELSIF b.released_at IS NOT NULL THEN
    UPDATE device_mac_bindings
       SET customer_id = NEW.customer_id, bound_at = now(),
           released_at = NULL, released_by_admin_id = NULL, release_reason = NULL
     WHERE mac_address = NEW.mac_address;
  ELSE
    RAISE EXCEPTION 'mac_bound_to_other_account: % belongs to another account', NEW.mac_address
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER registered_devices_bind_mac BEFORE INSERT OR UPDATE ON registered_devices
  FOR EACH ROW EXECUTE FUNCTION registered_devices_bind_mac();

-- Bindings are never deleted; a release is the only way to free one.
CREATE TRIGGER device_mac_bindings_no_delete BEFORE DELETE ON device_mac_bindings
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
