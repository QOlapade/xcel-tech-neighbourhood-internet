-- 0008_radius.sql — Authentication module: radius_users, radius_sessions. DRAFT.
--
-- These are APPLICATION-side records that FreeRADIUS integration reads/writes through
-- the Node.js service. The exact FreeRADIUS schema (radcheck/radreply/radacct or a
-- REST/SQL module) and the Omada external-portal handshake are decided in the RADIUS
-- job, after lab testing on the real Controller / EAP firmware. Nothing here assumes
-- specific Omada firmware behaviour.

BEGIN;

-- One RADIUS identity per registered device; the account balance is shared.
CREATE TABLE radius_users (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id      uuid NOT NULL REFERENCES customers (id) ON DELETE RESTRICT,
  device_id        uuid NOT NULL UNIQUE REFERENCES registered_devices (id) ON DELETE RESTRICT,
  username         text NOT NULL UNIQUE,
  credential_hash  text,                    -- never plaintext; method decided in RADIUS job
  auth_method      text NOT NULL DEFAULT 'undecided'
                   CHECK (auth_method IN ('undecided', 'mac_auth', 'portal_token', 'pap')),
  status           text NOT NULL DEFAULT 'disabled' CHECK (status IN ('enabled', 'disabled')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER radius_users_updated_at BEFORE UPDATE ON radius_users
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- One row per accounting session (Acct-Start .. Acct-Stop), updated by Interim-Update.
-- Disconnect / CoA (RFC 5176) outcomes are recorded, not assumed to succeed.
CREATE TABLE radius_sessions (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  acct_unique_id       text NOT NULL UNIQUE,
  acct_session_id      text NOT NULL,
  radius_user_id       uuid NOT NULL REFERENCES radius_users (id) ON DELETE RESTRICT,
  customer_id          uuid NOT NULL REFERENCES customers (id) ON DELETE RESTRICT,
  device_id            uuid NOT NULL REFERENCES registered_devices (id) ON DELETE RESTRICT,
  entitlement_id       uuid REFERENCES entitlements (id) ON DELETE RESTRICT,
  access_point_id      uuid,                -- FK added in 0009
  nas_ip_address       inet,
  nas_identifier       text,
  calling_station_id   text,                -- client MAC as reported by the NAS
  framed_ip_address    inet,
  started_at           timestamptz NOT NULL,
  last_interim_at      timestamptz,
  stopped_at           timestamptz,
  session_time_seconds bigint NOT NULL DEFAULT 0 CHECK (session_time_seconds >= 0),
  input_octets         bigint NOT NULL DEFAULT 0 CHECK (input_octets >= 0),
  output_octets        bigint NOT NULL DEFAULT 0 CHECK (output_octets >= 0),
  terminate_cause      text,
  status               text NOT NULL DEFAULT 'active' CHECK (status IN (
                         'active', 'disconnect_requested', 'stopped')),
  disconnect_result    text CHECK (disconnect_result IN ('ack', 'nak', 'timeout', 'not_supported')),
  CHECK ((status = 'stopped') = (stopped_at IS NOT NULL))
);
CREATE INDEX radius_sessions_customer_active_idx ON radius_sessions (customer_id) WHERE status <> 'stopped';

COMMIT;
