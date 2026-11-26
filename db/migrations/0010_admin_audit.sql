-- 0010_admin_audit.sql — Administration module: admin_users, audit_logs. DRAFT.

BEGIN;

-- Private admin accounts. MFA is required before any real use (method is an open
-- decision). Passwords are stored only as hashes.
CREATE TABLE admin_users (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email          text NOT NULL UNIQUE,
  display_name   text NOT NULL,
  role           text NOT NULL CHECK (role IN ('owner', 'admin', 'support', 'viewer')),
  password_hash  text NOT NULL,
  mfa_method     text CHECK (mfa_method IN ('totp', 'webauthn')),
  mfa_enabled    boolean NOT NULL DEFAULT false,
  status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  last_login_at  timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT mfa_enabled OR mfa_method IS NOT NULL)
);
CREATE TRIGGER admin_users_updated_at BEFORE UPDATE ON admin_users
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE entitlement_ledger
  ADD CONSTRAINT entitlement_ledger_admin_fk
  FOREIGN KEY (created_by_admin_id) REFERENCES admin_users (id) ON DELETE RESTRICT;

-- Append-only administrative and financial audit trail.
CREATE TABLE audit_logs (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_type     text NOT NULL CHECK (actor_type IN ('admin', 'system', 'customer', 'payment_webhook', 'radius')),
  admin_user_id  uuid REFERENCES admin_users (id) ON DELETE RESTRICT,
  action         text NOT NULL,
  entity_type    text NOT NULL,
  entity_id      text,
  before_state   jsonb,
  after_state    jsonb,
  source_ip      inet,
  occurred_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (actor_type <> 'admin' OR admin_user_id IS NOT NULL)
);
CREATE INDEX audit_logs_entity_idx ON audit_logs (entity_type, entity_id, occurred_at DESC);
CREATE TRIGGER audit_logs_append_only BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

COMMIT;
