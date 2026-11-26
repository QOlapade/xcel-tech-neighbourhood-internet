-- 001_illustrative_fixtures.sql
--
-- ==========================================================================
--  ILLUSTRATIVE FIXTURES ONLY — NOT APPROVED COMMERCIAL TARIFFS OR OFFERS.
-- ==========================================================================
-- Package names, allowances and validity periods are copied from the illustrative
-- table in the ChatGPT share (Version 1.1, section 5), which itself says:
-- "These are illustrative packages, not final prices or approved commercial offers."
--
-- price_minor is deliberately NULL: official naira prices are an open decision for
-- Quadri. (The share's earlier ₦100 / ₦300 / ₦500 examples are also illustrative and
-- are NOT seeded as prices.) Every row is approval_status = 'fixture' and
-- is_sellable = false, so the schema itself refuses to sell them.
-- The 5 Mbps down / 2 Mbps up rule is the share's illustrative speed example, not policy.
-- Development databases only. Never load into a database that serves real customers.
-- No BEGIN/COMMIT: `npm run db:seed` applies this file in one transaction and records it
-- in schema_migrations so it is applied at most once.


INSERT INTO packages
  (code, name, package_type, time_allowance_seconds, data_allowance_bytes, validity_seconds,
   price_minor, currency, approval_status, is_sellable, notes)
VALUES
  ('FIXTURE-STARTER',      'Starter (illustrative fixture)',      'time',     3600,   NULL,        86400,   NULL, 'NGN', 'fixture', false, 'ILLUSTRATIVE FIXTURE: 1 hour, 24 hours validity. Price not set.'),
  ('FIXTURE-DAILY',        'Daily (illustrative fixture)',        'time',     10800,  NULL,        86400,   NULL, 'NGN', 'fixture', false, 'ILLUSTRATIVE FIXTURE: 3 hours, 24 hours validity. Price not set.'),
  ('FIXTURE-EXTENDED',     'Extended (illustrative fixture)',     'time',     21600,  NULL,        604800,  NULL, 'NGN', 'fixture', false, 'ILLUSTRATIVE FIXTURE: 6 hours, 7 days validity. Price not set.'),
  ('FIXTURE-DATA-STARTER', 'Data Starter (illustrative fixture)', 'data',     NULL,   500000000,   604800,  NULL, 'NGN', 'fixture', false, 'ILLUSTRATIVE FIXTURE: 500 MB (decimal), 7 days validity. Price not set.'),
  ('FIXTURE-DATA-PLUS',    'Data Plus (illustrative fixture)',    'data',     NULL,   1000000000,  604800,  NULL, 'NGN', 'fixture', false, 'ILLUSTRATIVE FIXTURE: 1 GB (decimal), 7 days validity. Price not set.'),
  ('FIXTURE-COMBINED',     'Combined (illustrative fixture)',     'combined', 21600,  2000000000,  604800,  NULL, 'NGN', 'fixture', false, 'ILLUSTRATIVE FIXTURE: 6 hours + 2 GB (decimal), whichever first, 7 days validity. Price not set.');

INSERT INTO package_rules (package_id, rule_key, rule_value)
SELECT id, 'bandwidth_down_kbps', '{"value": 5000, "illustrative": true}'::jsonb FROM packages WHERE approval_status = 'fixture'
UNION ALL
SELECT id, 'bandwidth_up_kbps',   '{"value": 2000, "illustrative": true}'::jsonb FROM packages WHERE approval_status = 'fixture';

-- The one access point the share confirms exists. Revision, firmware, MAC and IP are
-- unknown until hardware discovery, so they are left NULL.
INSERT INTO access_points (name, model, placement, status, notes)
VALUES ('EAP110 Outdoor (existing)', 'EAP110 Outdoor', 'outdoor', 'planned',
        'Hardware revision and firmware to be recorded during hardware discovery (P2-DEV-09).');

