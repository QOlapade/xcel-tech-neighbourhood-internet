# P2-DEV-01 verification log

Run on the development box, Thursday 26 November 2026, about 11:22 PM WAT (the health `time` field below is UTC). Node v24.22.1, npm 11.21.1. Nothing deployed. The server was stopped after the checks.

Command: `rm -rf .next node_modules && npm ci && npm run typecheck && npm run build && npm run db:validate && npm run smoke`

```text
## npm ci

found 0 vulnerabilities
## npm run typecheck

> xcel-tech-neighbourhood-internet@0.1.0 typecheck
> tsc --noEmit

exit=0
## npm run build

> xcel-tech-neighbourhood-internet@0.1.0 build
> next build

▲ Next.js 16.4.6 (Turbopack)
✓ Running next.config.ts took 21ms

  Creating an optimized production build ...
✓ Compiled successfully in 1563ms
  Running TypeScript ...
  Finished TypeScript in 1344ms ...
  Collecting page data using 7 workers ...
  Finalizing page optimization ...

Route (app)
┌ ○ /
├ ○ /_not-found
├ ○ /admin
├ ƒ /api/health
├ ○ /dashboard
├ ○ /packages
└ ○ /portal


○  (Static)   prerendered as static content
ƒ  (Dynamic)  server-rendered on demand

## npm run db:validate

> xcel-tech-neighbourhood-internet@0.1.0 db:validate
> node scripts/validate-sql.mjs

PGlite in-memory PostgreSQL 19.0
applied db/migrations/0001_foundation.sql
applied db/migrations/0002_customers.sql
applied db/migrations/0003_devices.sql
applied db/migrations/0004_packages.sql
applied db/migrations/0005_payments.sql
applied db/migrations/0006_entitlements.sql
applied db/migrations/0007_trials.sql
applied db/migrations/0008_radius.sql
applied db/migrations/0009_network_monitoring.sql
applied db/migrations/0010_admin_audit.sql
applied db/seeds/001_illustrative_fixtures.sql
tables: 20/20 Version 1.1 modules present
ok    third active device for one account -> rejected: new row for relation "registered_devices" violates check constraint "registered_devices_slot_check"
ok    third active device reusing an occupied slot -> rejected: duplicate key value violates unique constraint "registered_devices_one_active_per_slot"
ok    duplicate payment reference -> rejected: duplicate key value violates unique constraint "payment_transactions_reference_unique"
ok    mark payment success without matching server verification -> rejected: new row for relation "payment_transactions" violates check constraint "payment_transactions_check2"
ok    paid entitlement from an unverified payment -> rejected: paid entitlement requires a verified successful charge for the same customer and package
ok    second first-registration trial for the same customer -> rejected: duplicate key value violates unique constraint "trial_cycles_customer_id_cycle_number_key"
ok    verified payment with exact amount/currency accepted
ok    edit a settled payment -> rejected: settled payment DEV-REF-0001 is append-only; record a reversal instead
ok    delete a settled payment -> rejected: payment_transactions rows are never deleted
ok    trial entitlement linked to a payment (payment never issues a trial) -> rejected: new row for relation "entitlements" violates check constraint "entitlements_check1"
ok    paid entitlement + single ledger credit from verified payment accepted
ok    second ledger credit for the same payment (duplicate webhook) -> rejected: duplicate key value violates unique constraint "entitlement_ledger_single_credit_per_payment"
ok    edit a ledger row -> rejected: table entitlement_ledger is append-only: UPDATE is not allowed (write a reversal entry instead)
ok    later trial while the paid allowance is still active -> rejected: a later trial requires an exhausted paid entitlement of the same customer
ok    fixture package marked sellable -> rejected: new row for relation "packages" violates check constraint "packages_check1"
ok    later trial accepted only after the paid allowance was exhausted
seed: 6 illustrative fixture packages (unpriced, not sellable)
SQL validation passed
exit=0
## npm run smoke

> xcel-tech-neighbourhood-internet@0.1.0 smoke
> bash scripts/smoke.sh

GET / -> 200
GET /portal -> 200
GET /dashboard -> 200
GET /packages -> 200
GET /admin -> 200
GET /api/health -> 200
--- /api/health ---
{"status":"ok","service":"Xcel Tech Neighbourhood Internet","brand":"Xcel Tech","operator":"Excel Palace Global Concept","job":"P2-DEV-01","stage":"local placeholder bootstrap (not deployed, no live payments, no network access control)","appVersion":"0.1.0","dataModel":{"version":"1.1","moduleGroups":10,"tableCount":20,"tables":["customers","phone_verifications","registered_devices","device_events","packages","package_rules","payment_transactions","payment_webhooks","entitlements","entitlement_ledger","trial_cycles","trial_history","radius_users","radius_sessions","access_points","network_events","usage_records","service_health","admin_users","audit_logs"]},"integrations":{"database":"not connected (draft SQL only)","payments":"not connected (Paystack test mode pending Quadri)","otp":"not connected (provider pending Quadri)","radius":"not connected (lab job later)","omadaController":"not connected"},"time":"2026-11-26T22:22:19.533Z"}
--- server log ---
▲ Next.js 16.4.6
- Local:         http://localhost:3000
- Network:       http://172.30.0.2:3000
✓ Ready in 83ms
✓ Running next.config.ts took 21ms
exit=0
```
