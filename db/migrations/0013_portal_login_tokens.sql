-- 0013_portal_login_tokens.sql — One-time logins for the Omada external portal.
--
-- Flow (Omada "External RADIUS Server" + "External Web Portal"):
--   1. Omada redirects a guest to /portal with the phone's MAC (clientMac) and AP details.
--   2. The customer signs in; the app registers that MAC as one of their two devices.
--   3. The app mints a short-lived username + password bound to THAT device and has the
--      guest's browser submit them to the controller (/portal/radius/browserauth).
--   4. The controller sends Access-Request to FreeRADIUS -> app bridge. In RADIUS_MODE=omada_live
--      the authorizer accepts only a valid, unexpired token whose device MAC equals the
--      Calling-Station-Id, so knowing (or spoofing) a MAC alone never gets anyone online.
--
-- Only a SHA-256 hash of the random password is stored. Tokens live 10 minutes and are kept
-- for audit (expired rows are harmless).
CREATE TABLE portal_login_tokens (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id   uuid NOT NULL REFERENCES customers (id) ON DELETE RESTRICT,
  device_id     uuid NOT NULL REFERENCES registered_devices (id) ON DELETE RESTRICT,
  username      text NOT NULL UNIQUE CHECK (username ~ '^xt-[0-9a-f]{16}$'),
  password_hash text NOT NULL CHECK (password_hash ~ '^[0-9a-f]{64}$'),
  client_ip     inet,
  ap_mac        macaddr,
  ssid_name     text CHECK (length(ssid_name) <= 64),
  expires_at    timestamptz NOT NULL,
  first_used_at timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at)
);
CREATE INDEX portal_login_tokens_device_idx ON portal_login_tokens (device_id, created_at DESC);
