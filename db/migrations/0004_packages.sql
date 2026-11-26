-- 0004_packages.sql — Packages module: packages, package_rules.


-- Package prices live in DATA, never in application code. The browser never supplies
-- an amount; the server reads price_minor from this table when initialising a payment.
--
-- Allowance (minutes/bytes purchased) is separate from validity (how long the package
-- stays usable). Combined packages terminate on whichever limit is reached first.
--
-- approval_status = 'fixture' marks ILLUSTRATIVE FIXTURES ONLY (not approved tariffs).
-- Only 'approved' packages (set by Quadri) may be sold, and they must carry a price.
CREATE TABLE packages (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code                    text NOT NULL UNIQUE,
  name                    text NOT NULL,
  package_type            text NOT NULL CHECK (package_type IN ('time', 'data', 'combined')),
  time_allowance_seconds  bigint CHECK (time_allowance_seconds > 0),
  data_allowance_bytes    bigint CHECK (data_allowance_bytes > 0),
  validity_seconds        bigint NOT NULL CHECK (validity_seconds > 0),
  price_minor             bigint CHECK (price_minor > 0),   -- kobo for NGN
  currency                char(3) NOT NULL DEFAULT 'NGN',
  approval_status         text NOT NULL DEFAULT 'draft'
                          CHECK (approval_status IN ('fixture', 'draft', 'approved', 'retired')),
  is_sellable             boolean NOT NULL DEFAULT false,
  notes                   text,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (package_type = 'time'     AND time_allowance_seconds IS NOT NULL AND data_allowance_bytes IS NULL) OR
    (package_type = 'data'     AND data_allowance_bytes   IS NOT NULL AND time_allowance_seconds IS NULL) OR
    (package_type = 'combined' AND time_allowance_seconds IS NOT NULL AND data_allowance_bytes IS NOT NULL)
  ),
  -- Fixtures and drafts can never be sold; sellable packages need an approved price.
  CONSTRAINT packages_only_approved_priced_sellable CHECK (NOT is_sellable OR (approval_status = 'approved' AND price_minor IS NOT NULL))
);
CREATE TRIGGER packages_updated_at BEFORE UPDATE ON packages
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Per-package policy such as bandwidth limits. Values are configuration data; any
-- example values (e.g. the share's 5 Mbps / 2 Mbps) are illustrative, not policy.
CREATE TABLE package_rules (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  package_id  uuid NOT NULL REFERENCES packages (id) ON DELETE CASCADE,
  rule_key    text NOT NULL CHECK (rule_key IN (
                'bandwidth_down_kbps', 'bandwidth_up_kbps', 'max_devices', 'other')),
  rule_value  jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (package_id, rule_key)
);

