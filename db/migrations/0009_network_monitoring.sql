-- 0009_network_monitoring.sql — Network + Monitoring modules:
-- access_points, network_events, usage_records, service_health. DRAFT.

BEGIN;

-- Inventory of Omada access points. Hardware revision and firmware stay NULL until
-- recorded during hardware discovery; nothing is assumed. Known from the share:
-- EAP110 Outdoor (existing); no indoor AP installed (indoor AP is a spend decision).
CREATE TABLE access_points (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name               text NOT NULL UNIQUE,
  model              text NOT NULL,
  hardware_revision  text,
  firmware_version   text,
  mac_address        macaddr UNIQUE,
  management_ip      inet,
  placement          text NOT NULL CHECK (placement IN ('outdoor', 'indoor')),
  status             text NOT NULL DEFAULT 'planned'
                     CHECK (status IN ('planned', 'discovered', 'adopted', 'retired')),
  notes              text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER access_points_updated_at BEFORE UPDATE ON access_points
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE radius_sessions
  ADD CONSTRAINT radius_sessions_access_point_fk
  FOREIGN KEY (access_point_id) REFERENCES access_points (id) ON DELETE RESTRICT;

-- Append-only network events: WAN failover (Airtel <-> Starlink), AP up/down,
-- Controller restarts, Disconnect/CoA attempts and replies.
CREATE TABLE network_events (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_type       text NOT NULL CHECK (event_type IN (
                     'wan_failover', 'wan_restored', 'ap_offline', 'ap_online',
                     'controller_restart', 'disconnect_request_sent', 'coa_request_sent',
                     'dynauth_ack', 'dynauth_nak', 'dynauth_timeout')),
  wan_label        text CHECK (wan_label IN ('airtel', 'starlink')),
  access_point_id  uuid REFERENCES access_points (id) ON DELETE RESTRICT,
  radius_session_id uuid REFERENCES radius_sessions (id) ON DELETE RESTRICT,
  details          jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX network_events_time_idx ON network_events (occurred_at DESC);
CREATE TRIGGER network_events_append_only BEFORE UPDATE OR DELETE ON network_events
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Usage intervals derived from RADIUS accounting. Idempotent per session + interval.
-- account_connected_seconds is the de-duplicated account-level time for the interval
-- (counted once while >= 1 device is connected); octets are per device and summed.
-- Usage is independent of which WAN carried the traffic, so failover cannot lose balance.
CREATE TABLE usage_records (
  id                         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id                uuid NOT NULL REFERENCES customers (id) ON DELETE RESTRICT,
  entitlement_id             uuid REFERENCES entitlements (id) ON DELETE RESTRICT,
  radius_session_id          uuid REFERENCES radius_sessions (id) ON DELETE RESTRICT,
  device_id                  uuid REFERENCES registered_devices (id) ON DELETE RESTRICT,
  source                     text NOT NULL CHECK (source IN ('radius_interim', 'radius_stop', 'admin_adjustment')),
  period_start               timestamptz NOT NULL,
  period_end                 timestamptz NOT NULL,
  account_connected_seconds  integer NOT NULL DEFAULT 0 CHECK (account_connected_seconds >= 0),
  input_octets               bigint NOT NULL DEFAULT 0 CHECK (input_octets >= 0),
  output_octets              bigint NOT NULL DEFAULT 0 CHECK (output_octets >= 0),
  recorded_at                timestamptz NOT NULL DEFAULT now(),
  CHECK (period_end >= period_start),
  UNIQUE (radius_session_id, source, period_end)
);
CREATE INDEX usage_records_customer_idx ON usage_records (customer_id, period_end DESC);

ALTER TABLE entitlement_ledger
  ADD CONSTRAINT entitlement_ledger_usage_record_fk
  FOREIGN KEY (usage_record_id) REFERENCES usage_records (id) ON DELETE RESTRICT;

-- Health checks for the services the platform depends on.
CREATE TABLE service_health (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  service     text NOT NULL CHECK (service IN (
                'app', 'postgresql', 'freeradius', 'redis', 'omada_controller',
                'payment_provider', 'otp_provider', 'wan_airtel', 'wan_starlink')),
  status      text NOT NULL CHECK (status IN ('ok', 'degraded', 'down', 'unknown')),
  detail      text,
  checked_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX service_health_latest_idx ON service_health (service, checked_at DESC);

COMMIT;
