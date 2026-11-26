# Verification: P2-DEV-02 (database schema, ledger and trial-state contract)

- Date: Thursday 26 November 2026, around 11:50 PM WAT
- Where: development box, `/workspace/xcel-tech-neighbourhood-internet`, branch `main`
- Environment: v24.22.1 (Node), npm 11.21.1. Database: PGlite 0.6.0 (in-memory PostgreSQL, reports server version 19.0). There is no PostgreSQL server on the box (client tools only), so the standard driver path was tested by serving PGlite over the PostgreSQL wire protocol (`@electric-sql/pglite-socket`) and connecting with node-postgres and with `psql`.
- Nothing was deployed, published, purchased or signed up for. No hosted database was used. Nothing was installed on the Dell OptiPlex 3050, and no network was changed.

## Commands run (all exit code 0)

```bash
npm run typecheck
npm test
npm run db:validate
rm -rf .data && npm run db:migrate && npm run db:seed && npm run db:migrate && npm run db:reset && npm run db:status
npm run build
npm run smoke
```

## 1. `npm run typecheck`

```text
> xcel-tech-neighbourhood-internet@0.2.0 typecheck
> tsc --noEmit
```

(No errors.)

## 2. `npm test` (28 tests, 6 suites, each file on a fresh in-memory PostgreSQL)

```text
> xcel-tech-neighbourhood-internet@0.2.0 test
> node --test --test-reporter=spec "tests/**/*.test.ts"
▶ two-device limit
  ✔ accepts two devices and rejects a third, logging the attempt (17.263577ms)
  ✔ the database itself rejects a third active device inserted directly (7.188519ms)
  ✔ frees a slot when a device is removed (replacement policy itself is D5) (9.459974ms)
  ✔ rejects devices for an unverified phone and a MAC already active elsewhere (6.211113ms)
✔ two-device limit (2936.112782ms)
▶ payments, webhooks and reversals
  ✔ takes the amount from the package row, never from the caller (35.411189ms)
  ✔ refuses to take payment for an unpriced (seeded illustrative) package (24.03532ms)
  ✔ rejects a duplicate payment reference (same and different provider) (26.130786ms)
  ✔ an unverified payment cannot credit an entitlement (43.698686ms)
  ✔ a verified payment credits exactly once; duplicate webhooks never double-credit (27.949417ms)
  ✔ a payment never issues a trial (25.155652ms)
  ✔ settled payments are append-only; a reversal is a new row and revokes the remaining allowance (33.499902ms)
  ✔ entitlement crediting is transactional: a failure part-way rolls everything back (9.806744ms)
✔ payments, webhooks and reversals (3120.98031ms)
▶ standard PostgreSQL driver (DATABASE_URL)
  ✔ applies migrations + seed and enforces the same rules through node-postgres (241.28381ms)
✔ standard PostgreSQL driver (DATABASE_URL) (2866.867095ms)
▶ migrations and seed
  ✔ creates exactly the 20 Version 1.1 tables on a fresh database (5.375539ms)
  ✔ records every file and is a no-op when re-run (5.932403ms)
  ✔ seeds only fixture packages that are labelled illustrative, unpriced and not sellable (1.688698ms)
  ✔ refuses to make a fixture package sellable (4.406126ms)
✔ migrations and seed (2575.304461ms)
▶ trial-state contract (pure)
  ✔ derives every trial state from persisted facts (1.259262ms)
  ✔ allows every edge in the spec diagram (0.809206ms)
  ✔ forbids any path to a trial that is not earned by exhausting a paid allowance (0.459041ms)
✔ trial-state contract (pure) (3.790201ms)
▶ trial-state contract (database)
  ✔ runs the full spec journey deterministically (81.360181ms)
  ✔ a MAC change or new device cannot reset trial eligibility (26.194971ms)
  ✔ usage is idempotent per key (24.43747ms)
  ✔ data packages exhaust on data and then make the customer trial-eligible (26.076233ms)
  ✔ D4: stacked paid packages are used earliest-expiry first; the trial comes after the last one (34.97153ms)
  ✔ D6: paying while trial-eligible keeps that trial; it is not duplicated later (44.262496ms)
  ✔ D7: a paid package that expires by validity does not create a trial (21.0427ms)
  ✔ every trial state is persisted on a real customer row (55.662828ms)
✔ trial-state contract (database) (3330.537313ms)
ℹ tests 28
ℹ suites 6
ℹ pass 28
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 3553.286238
```

How the tests map to the acceptance criteria:

| Acceptance criterion | Test(s) |
|---|---|
| Fresh migrations apply cleanly (all 20 tables) | `migrations and seed › creates exactly the 20 Version 1.1 tables…`, `…no-op when re-run`; also through node-postgres in `standard PostgreSQL driver` |
| Fixture packages labelled fictional / non-sellable | `seeds only fixture packages that are labelled illustrative, unpriced and not sellable`, `refuses to make a fixture package sellable`, `refuses to take payment for an unpriced (seeded illustrative) package` |
| Duplicate payment reference rejected | `rejects a duplicate payment reference (same and different provider)`; node-postgres path too |
| Unverified payment cannot credit | `an unverified payment cannot credit an entitlement` (bad signature, failed, amount mismatch, currency mismatch, pending, unknown reference) |
| Duplicate webhook cannot double-credit | `a verified payment credits exactly once; duplicate webhooks never double-credit` |
| Settled payments append-only; reversals append-only | `settled payments are append-only; a reversal is a new row and revokes the remaining allowance` |
| Entitlement changes transactional | `entitlement crediting is transactional: a failure part-way rolls everything back` |
| All trial states represented and transitioned deterministically | `derives every trial state from persisted facts`, `allows every edge in the spec diagram`, `forbids any path to a trial…`, `runs the full spec journey deterministically`, `every trial state is persisted on a real customer row`, D4/D6/D7 tests |
| A payment never issues a trial (later trial only after paid exhaustion) | `a payment never issues a trial`, `runs the full spec journey…`, `data packages exhaust on data…`, `D4…`, `D7…` |
| Third registered device rejected | `accepts two devices and rejects a third, logging the attempt`, `the database itself rejects a third active device inserted directly`; node-postgres path too |

## 3. `npm run db:validate` (raw SQL against the schema, bypassing the TypeScript contract)

```text
> xcel-tech-neighbourhood-internet@0.2.0 db:validate
> node scripts/validate-sql.ts
PGlite in-memory PostgreSQL 19.0
applied migrations/0001_foundation.sql
applied migrations/0002_customers.sql
applied migrations/0003_devices.sql
applied migrations/0004_packages.sql
applied migrations/0005_payments.sql
applied migrations/0006_entitlements.sql
applied migrations/0007_trials.sql
applied migrations/0008_radius.sql
applied migrations/0009_network_monitoring.sql
applied migrations/0010_admin_audit.sql
applied seeds/001_illustrative_fixtures.sql
tables: 20/20 Version 1.1 tables present
ok    third active device (trigger: device_limit_reached) -> rejected: device_limit_reached: customer 00000000-0000-0000-0000-000000000001 already has 2 active devices
ok    device slot 3 -> rejected: device_limit_reached: customer 00000000-0000-0000-0000-000000000001 already has 2 active devices
ok    duplicate payment reference -> rejected: duplicate key value violates unique constraint "payment_transactions_reference_global"
ok    payment success without matching server verification -> rejected: new row for relation "payment_transactions" violates check constraint "payment_transactions_success_requires_verification"
ok    payment success with a verified amount mismatch -> rejected: new row for relation "payment_transactions" violates check constraint "payment_transactions_success_requires_verification"
ok    paid entitlement from an unverified payment -> rejected: paid entitlement requires a verified successful charge for the same customer and package
ok    second first-registration trial -> rejected: duplicate key value violates unique constraint "trial_cycles_customer_id_cycle_number_key"
ok    trial issued for a payment (no such reason exists) -> rejected: new row for relation "trial_cycles" violates check constraint "trial_cycles_check"
ok    verified payment with exact amount/currency accepted
ok    edit a settled payment -> rejected: settled payment DEV-REF-0001 is append-only; record a reversal instead
ok    delete a settled payment -> rejected: payment_transactions rows are never deleted
ok    reversal larger than the charge -> rejected: a reversal must reference a settled successful charge of the same customer and currency, and not exceed it
ok    trial entitlement linked to a payment -> rejected: new row for relation "entitlements" violates check constraint "entitlements_paid_xor_trial"
ok    paid entitlement + single ledger credit from the verified payment accepted
ok    second ledger credit for the same payment -> rejected: duplicate key value violates unique constraint "entitlement_ledger_single_credit_per_payment"
ok    usage beyond the allowance -> rejected: new row for relation "entitlements" violates check constraint "entitlements_time_within_allowance"
ok    edit a ledger row -> rejected: table entitlement_ledger is append-only: UPDATE is not allowed (write a reversal entry instead)
ok    delete a ledger row -> rejected: table entitlement_ledger is append-only: DELETE is not allowed (write a reversal entry instead)
ok    first webhook delivery credited
ok    second credited delivery for the same idempotency key -> rejected: duplicate key value violates unique constraint "payment_webhooks_single_credit"
ok    later trial while the paid allowance is still active -> rejected: a later trial requires an exhausted paid entitlement of the same customer
ok    fixture package marked sellable -> rejected: new row for relation "packages" violates check constraint "packages_only_approved_priced_sellable"
ok    later trial accepted only after the paid allowance was exhausted
seed: 6 fixture packages, 6 labelled illustrative / unpriced / not sellable
SQL validation passed
```

## 4. Migrate / seed / reset / status on a persistent local PGlite database

```text
> xcel-tech-neighbourhood-internet@0.2.0 db:migrate
> node scripts/db.ts migrate
target: PGlite at .data/pglite
applied         migrations/0001_foundation.sql
applied         migrations/0002_customers.sql
applied         migrations/0003_devices.sql
applied         migrations/0004_packages.sql
applied         migrations/0005_payments.sql
applied         migrations/0006_entitlements.sql
applied         migrations/0007_trials.sql
applied         migrations/0008_radius.sql
applied         migrations/0009_network_monitoring.sql
applied         migrations/0010_admin_audit.sql
> xcel-tech-neighbourhood-internet@0.2.0 db:seed
> node scripts/db.ts seed
target: PGlite at .data/pglite
applied         seeds/001_illustrative_fixtures.sql
> xcel-tech-neighbourhood-internet@0.2.0 db:migrate
> node scripts/db.ts migrate
target: PGlite at .data/pglite
already_applied migrations/0001_foundation.sql
already_applied migrations/0002_customers.sql
already_applied migrations/0003_devices.sql
already_applied migrations/0004_packages.sql
already_applied migrations/0005_payments.sql
already_applied migrations/0006_entitlements.sql
already_applied migrations/0007_trials.sql
already_applied migrations/0008_radius.sql
already_applied migrations/0009_network_monitoring.sql
already_applied migrations/0010_admin_audit.sql
> xcel-tech-neighbourhood-internet@0.2.0 db:reset
> node scripts/db.ts reset
target: PGlite at .data/pglite
dropped schema public
applied         migrations/0001_foundation.sql
applied         migrations/0002_customers.sql
applied         migrations/0003_devices.sql
applied         migrations/0004_packages.sql
applied         migrations/0005_payments.sql
applied         migrations/0006_entitlements.sql
applied         migrations/0007_trials.sql
applied         migrations/0008_radius.sql
applied         migrations/0009_network_monitoring.sql
applied         migrations/0010_admin_audit.sql
applied         seeds/001_illustrative_fixtures.sql
> xcel-tech-neighbourhood-internet@0.2.0 db:status
> node scripts/db.ts status
target: PGlite at .data/pglite
2026-11-26T22:49:53.223Z  migrations/0001_foundation.sql
2026-11-26T22:49:53.238Z  migrations/0002_customers.sql
2026-11-26T22:49:53.253Z  migrations/0003_devices.sql
2026-11-26T22:49:53.267Z  migrations/0004_packages.sql
2026-11-26T22:49:53.278Z  migrations/0005_payments.sql
2026-11-26T22:49:53.294Z  migrations/0006_entitlements.sql
2026-11-26T22:49:53.311Z  migrations/0007_trials.sql
2026-11-26T22:49:53.345Z  migrations/0008_radius.sql
2026-11-26T22:49:53.356Z  migrations/0009_network_monitoring.sql
2026-11-26T22:49:53.382Z  migrations/0010_admin_audit.sql
2026-11-26T22:49:53.395Z  seeds/001_illustrative_fixtures.sql
```

The reset guard refuses non-local hosts:

```text
$ DATABASE_URL=postgres://u@db.example.com/x npm run -s db:reset
target: PostgreSQL db.example.com:5432/x
refusing to reset non-local database host "db.example.com"
(exit 1)
```

## 5. Plain `psql -1` application (README instructions for a local PostgreSQL)

```text
psql (PostgreSQL) 17.12 (Debian 17.12-0+deb13u1)
server: PGlite served over the PostgreSQL wire protocol at 127.0.0.1:55432
psql -1 -v ON_ERROR_STOP=1 -f db/migrations/0001_foundation.sql  -> ok
psql -1 -v ON_ERROR_STOP=1 -f db/migrations/0002_customers.sql  -> ok
psql -1 -v ON_ERROR_STOP=1 -f db/migrations/0003_devices.sql  -> ok
psql -1 -v ON_ERROR_STOP=1 -f db/migrations/0004_packages.sql  -> ok
psql -1 -v ON_ERROR_STOP=1 -f db/migrations/0005_payments.sql  -> ok
psql -1 -v ON_ERROR_STOP=1 -f db/migrations/0006_entitlements.sql  -> ok
psql -1 -v ON_ERROR_STOP=1 -f db/migrations/0007_trials.sql  -> ok
psql -1 -v ON_ERROR_STOP=1 -f db/migrations/0008_radius.sql  -> ok
psql -1 -v ON_ERROR_STOP=1 -f db/migrations/0009_network_monitoring.sql  -> ok
psql -1 -v ON_ERROR_STOP=1 -f db/migrations/0010_admin_audit.sql  -> ok
psql -1 -v ON_ERROR_STOP=1 -f db/seeds/001_illustrative_fixtures.sql  -> ok
$ select count(*) ... public tables
20
$ select code, approval_status, is_sellable, price_minor from packages
         code         | approval_status | is_sellable | price_minor 
----------------------+-----------------+-------------+-------------
 FIXTURE-COMBINED     | fixture         | f           |            
 FIXTURE-DAILY        | fixture         | f           |            
 FIXTURE-DATA-PLUS    | fixture         | f           |            
 FIXTURE-DATA-STARTER | fixture         | f           |            
 FIXTURE-EXTENDED     | fixture         | f           |            
 FIXTURE-STARTER      | fixture         | f           |            
(6 rows)
```

## 6. `npm run build`

```text
> xcel-tech-neighbourhood-internet@0.2.0 build
> next build
▲ Next.js 16.4.6 (Turbopack)
✓ Running next.config.ts took 32ms
  Creating an optimized production build ...
✓ Compiled successfully in 119ms
  Running TypeScript ...
  Finished TypeScript in 1128ms ...
  Collecting page data using 7 workers ...
  Generating static pages using 7 workers (0/7) ...
  Generating static pages using 7 workers (1/7) 
  Generating static pages using 7 workers (3/7) 
  Generating static pages using 7 workers (5/7) 
✓ Generating static pages using 7 workers (7/7) in 149ms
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
```

## 7. `npm run smoke` (built app: every route returns HTTP 200)

```text
> xcel-tech-neighbourhood-internet@0.2.0 smoke
> bash scripts/smoke.sh
GET / -> 200
GET /portal -> 200
GET /dashboard -> 200
GET /packages -> 200
GET /admin -> 200
GET /api/health -> 200
--- /api/health ---
{"status":"ok","service":"Xcel Tech Neighbourhood Internet","brand":"Xcel Tech","operator":"Excel Palace Global Concept","job":"P2-DEV-02","stage":"local development: database schema, ledger and trial-state contract (not deployed, no live payments, no network access control)","appVersion":"0.2.0","dataModel":{"version":"1.1","moduleGroups":10,"tableCount":20,"tables":["customers","phone_verifications","registered_devices","device_events","packages","package_rules","payment_transactions","payment_webhooks","entitlements","entitlement_ledger","trial_cycles","trial_history","radius_users","radius_sessions","access_points","network_events","usage_records","service_health","admin_users","audit_logs"]},"integrations":{"database":"schema + typed contract in src/db (local PGlite/PostgreSQL); not wired to these screens yet","payments":"not connected (Paystack test mode pending Quadri)","otp":"not connected (provider pending Quadri)","radius":"not connected (lab job later)","omadaController":"not connected"},"time":"2026-11-26T22:49:57.577Z"}
```

## 8. No secrets committed

```text
$ git ls-files | grep -i env
.env.example
$ grep for secret-like values in tracked files
(no matches)
$ non-blank values in .env.example
(none: every value blank)
```

`.gitignore` excludes every `.env*` file except `.env.example`, and also `.data/` (the local PGlite database), `.next/` and `node_modules/`.

## Files

- Migrations: `db/migrations/0001_foundation.sql` … `0010_admin_audit.sql`
- Seed: `db/seeds/001_illustrative_fixtures.sql`
- Contract: `src/db/types.ts`, `client.ts`, `migrate.ts`, `common.ts`, `trial-state.ts`, `devices.ts`, `payments.ts`, `entitlements.ts`, `index.ts`
- Scripts: `scripts/db.ts`, `scripts/validate-sql.ts`, `scripts/smoke.sh`
- Tests: `tests/schema.test.ts`, `devices.test.ts`, `payments.test.ts`, `trial-state.test.ts`, `postgres-driver.test.ts`, `helpers.ts`
- Docs: `docs/SCHEMA-P2-DEV-02.md` (column reference, constraints, trial-state contract, D1–D8 defaults) and `README.md` (migrate / seed / reset / test)

## Not in this job (by instruction)

- No portal registration UI or OTP flow (P2-DEV-03), no Paystack API or signature verification (P2-DEV-06), no live RADIUS (P2-DEV-08). The full usage engine (merging overlapping two-device sessions, carrying overflow into the next entitlement, and a validity sweeper) is P2-DEV-05.
- Tooling: this job was built on the development box. Quadri's `XcelTech` computer was offline at the time, so Antigravity and ChatGPT on that machine could not be used.
