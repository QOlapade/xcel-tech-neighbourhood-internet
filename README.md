# Xcel Tech Neighbourhood Internet

Xcel Tech Neighbourhood Internet is a self-hosted neighbourhood Wi-Fi hotspot platform under the **Xcel Tech** brand, operated by **Excel Palace Global Concept**.

This repository is in local development. It contains:

- the written architecture (P2-DEV-01)
- the **Version 1.1 PostgreSQL schema (20 tables), typed database / ledger / trial-state contract and its test suite (P2-DEV-02)**
- a hardware discovery checklist
- a local Next.js + TypeScript placeholder app with a Node.js health API

> **Private local development only.** Nothing here is deployed or published. The app does not collect phone numbers, take payments or control network access. Package data is labelled **ILLUSTRATIVE FIXTURES ONLY**: these are not approved tariffs and carry no prices. The header is a labelled placeholder, not the Xcel Tech brand kit. Nothing has been installed on the Dell OptiPlex 3050.

## Contents

| Path | What it is |
|---|---|
| `docs/ARCHITECTURE.md` | Architecture for sign-off: customer journey, requirements, data model, trial state machine, payments, Omada/FreeRADIUS split, Proxmox layout, VLANs, gates, env vars, open decisions |
| `docs/SCHEMA-P2-DEV-02.md` | **Schema reference**: every column of all 20 tables, constraints and triggers, the trial-state contract, and the D1–D8 defaults used |
| `docs/VERIFICATION-P2-DEV-02.md` | P2-DEV-02 verification output |
| `docs/HARDWARE-DISCOVERY-CHECKLIST.md` | Read-only discovery commands (from the share, plus labelled extras) and a blank capture table |
| `db/migrations/0001…0010_*.sql` | PostgreSQL migrations for the Version 1.1 modules (20 tables) |
| `db/seeds/001_illustrative_fixtures.sql` | Illustrative fixture packages, not sellable and unpriced, plus the existing EAP110 Outdoor record |
| `src/db/` | Typed contract: row types, SQL executor (PGlite / PostgreSQL), migration runner, devices, payments, entitlements, trial state |
| `tests/` | `npm test` suite (Node's built-in test runner, fresh in-memory PostgreSQL per file) |
| `scripts/db.ts` | `db:migrate`, `db:seed`, `db:reset`, `db:status` |
| `scripts/validate-sql.ts` | `db:validate`: raw-SQL invariant checks on a throwaway in-memory database |
| `scripts/smoke.sh` | Starts the built app, checks HTTP 200 on every route, then stops it |
| `src/app/` | Placeholder screens (`/`, `/portal`, `/dashboard`, `/packages`, `/admin`) and `GET /api/health` |
| `.env.example` | Environment variable **names only** |

## Setup

Requirements: Node.js 22.18 or later (TypeScript scripts and tests run with Node's built-in type stripping; tested with v24.22.1) and npm. No database server, keys or network services are needed.

```bash
cd /workspace/xcel-tech-neighbourhood-internet
npm ci                 # or: npm install
npm run typecheck      # tsc --noEmit
npm test               # schema + contract tests (in-memory PostgreSQL)
npm run db:validate    # raw-SQL invariant checks
npm run build          # next build
npm run start          # http://localhost:3000  (Ctrl+C to stop)
# or, for development with reload:
npm run dev            # http://localhost:3000
```

Automated check (build first). This starts the server, checks every route returns HTTP 200, and stops the server again:

```bash
npm run build && npm run smoke
```

Health endpoint:

```bash
curl -s http://localhost:3000/api/health
# {"status":"ok","service":"Xcel Tech Neighbourhood Internet", ..., "job":"P2-DEV-02", "dataModel":{"version":"1.1","moduleGroups":10,"tableCount":20,...}}
```

## Database

Full reference: **[`docs/SCHEMA-P2-DEV-02.md`](docs/SCHEMA-P2-DEV-02.md)**. It lists every column of all 20 tables, the constraints and triggers, the trial-state contract, and the D1–D8 defaults that Quadri can revise.

### Where the database lives

| Setting | Target |
|---|---|
| no `DATABASE_URL` (default) | **PGlite**, PostgreSQL compiled to WASM, stored in `.data/pglite` (git-ignored; override with `PGLITE_DATA_DIR`). No install needed |
| `DATABASE_URL=postgres://USER@localhost:5432/xcel_dev` | A **local PostgreSQL 13+** through node-postgres. Hosted databases are behind Quadri's spend/account gate (D3) |

### Migrate, seed, reset

```bash
npm run db:migrate     # apply db/migrations in order; each file in its own transaction, recorded in schema_migrations
npm run db:seed        # apply db/seeds once (ILLUSTRATIVE FIXTURES ONLY: unpriced, not sellable)
npm run db:status      # list applied files
npm run db:reset       # drop everything in schema public, then migrate + seed
```

- Re-running `db:migrate` / `db:seed` is a no-op. If a file that was already applied has been edited, the runner refuses it: write a new migration instead.
- `db:reset` is for development databases only. It refuses any `DATABASE_URL` host other than localhost / 127.0.0.1 / ::1. **Never point it at a production or shared database.**
- Local PostgreSQL without npm:

  ```bash
  createdb xcel_dev
  for f in db/migrations/*.sql db/seeds/*.sql; do psql -1 -v ON_ERROR_STOP=1 -d xcel_dev -f "$f"; done
  # reset: dropdb xcel_dev && createdb xcel_dev, then run the loop again
  ```

### Tests

```bash
npm test               # 28 tests; every file starts from a fresh in-memory database
npm run db:validate    # schema-level checks with raw SQL (bypassing the TypeScript contract)
```

The suite covers: clean migrations (all 20 tables); fixture labelling; duplicate payment reference rejected; unverified payments cannot credit; duplicate webhooks cannot double-credit; settled payments append-only and reversals as new rows; transactional rollback of crediting; every trial state represented and transitioned deterministically; payments never issue a trial (a later trial only after a paid allowance is exhausted); third device rejected; and the node-postgres (`DATABASE_URL`) path over the PostgreSQL wire protocol.

### Migration files

| File | Module and tables |
|---|---|
| `0001_foundation.sql` | Helpers: `set_updated_at()`, `forbid_mutation()` (append-only guard) |
| `0002_customers.sql` | `customers` (persistent `trial_status`, `trial_cycle_count`), `phone_verifications` |
| `0003_devices.sql` | `registered_devices` (max 2 active: trigger + slot index), `device_events` |
| `0004_packages.sql` | `packages` (prices in data), `package_rules` |
| `0005_payments.sql` | `payment_transactions` (unique reference, verified-success check, settled rows immutable, reversal guard), `payment_webhooks` (single credit per idempotency key) |
| `0006_entitlements.sql` | `entitlements` (paid xor trial, usage within allowance), `entitlement_ledger` (append-only, one credit per payment, credit guard) |
| `0007_trials.sql` | `trial_cycles` (first trial once; later trial only after an exhausted paid entitlement), `trial_history` |
| `0008_radius.sql` | `radius_users`, `radius_sessions` |
| `0009_network_monitoring.sql` | `access_points`, `network_events`, `usage_records`, `service_health` |
| `0010_admin_audit.sql` | `admin_users`, `audit_logs` |

## Environment variables

`.env.example` lists the names. **Every value is blank and is pending Quadri's account or spend approval.** The placeholder app needs none of them. Copy the file to `.env.local` for local work; `.gitignore` excludes every `.env*` file except `.env.example`.

| Group | Variables |
|---|---|
| Database | `DATABASE_URL` |
| Payments (Paystack test mode only) | `PAYMENT_PROVIDER`, `PAYSTACK_SECRET_KEY`, `PAYSTACK_PUBLIC_KEY`, `PAYSTACK_CALLBACK_URL` |
| OTP (provider TBD) | `OTP_PROVIDER`, `OTP_PROVIDER_API_KEY`, `OTP_SENDER_ID` |
| Domain | `PUBLIC_PORTAL_URL`, `ADMIN_PORTAL_URL` |
| RADIUS / Controller | `RADIUS_SHARED_SECRET`, `RADIUS_DYNAUTH_PORT`, `OMADA_CONTROLLER_URL`, `OMADA_CONTROLLER_CLIENT_ID`, `OMADA_CONTROLLER_CLIENT_SECRET` |
| Jobs | `REDIS_URL` |
| Sessions / admin | `ADMIN_SESSION_SECRET`, `CUSTOMER_SESSION_SECRET` |

## Hardware discovery commands (from the share)

Run these on the Dell's existing Debian terminal. They are read-only. The full checklist and capture table are in `docs/HARDWARE-DISCOVERY-CHECKLIST.md`.

```bash
lsblk -o NAME,SIZE,MODEL,ROTA,TYPE,FSTYPE,MOUNTPOINTS
cat /etc/os-release
free -h
lscpu
ip -br addr
ip route
which smartctl
```

Also record whether the Omada Controller is installed on this Dell, on another computer, or not at all.

## Rules for this repo

- Do not commit secrets. Only `.env.example` is tracked.
- Do not present fixture packages as real offers, and do not add prices until Quadri approves them.
- Do not grant access from a browser redirect. Payments are verified on the server only.
- A payment never issues a trial.
- Do not apply the brand kit or a logo here until Tola provides it for this service.
