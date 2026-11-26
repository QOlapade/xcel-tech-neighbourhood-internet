# Xcel Tech Neighbourhood Internet

Xcel Tech Neighbourhood Internet is a self-hosted neighbourhood Wi-Fi hotspot platform under the **Xcel Tech** brand, operated by **Excel Palace Global Concept**.

This repository is the **P2-DEV-01 bootstrap**. It contains:

- the written architecture
- draft PostgreSQL migrations for the 20 Version 1.1 tables
- a hardware discovery checklist
- a local Next.js + TypeScript placeholder app with a Node.js health API

> **Private local development only.** Nothing here is deployed or published. The app does not collect phone numbers, take payments or control network access. Package data is labelled **ILLUSTRATIVE FIXTURES ONLY**: these are not approved tariffs and carry no prices. The header is a labelled placeholder, not the Xcel Tech brand kit. Nothing has been installed on the Dell OptiPlex 3050.

## Contents

| Path | What it is |
|---|---|
| `docs/ARCHITECTURE.md` | Architecture for sign-off: customer journey, requirements, data model, trial state machine, payments, Omada/FreeRADIUS split, Proxmox layout, VLANs, gates, env vars, open decisions |
| `docs/HARDWARE-DISCOVERY-CHECKLIST.md` | Read-only discovery commands (from the share, plus labelled extras) and a blank capture table |
| `db/migrations/0001…0010_*.sql` | Draft schema for the Version 1.1 modules (20 tables) |
| `db/seeds/001_illustrative_fixtures.sql` | Illustrative fixture packages, not sellable and unpriced, plus the existing EAP110 Outdoor record |
| `scripts/validate-sql.mjs` | Applies migrations and seed to a throwaway in-memory PostgreSQL (PGlite) and checks key constraints |
| `scripts/smoke.sh` | Starts the built app, checks HTTP 200 on every route, then stops it |
| `src/app/` | Placeholder screens (`/`, `/portal`, `/dashboard`, `/packages`, `/admin`) and `GET /api/health` |
| `.env.example` | Environment variable **names only** |

## Setup

Requirements: Node.js 20 or later (tested with v24.22.1) and npm. No database, keys or network services are needed.

```bash
cd /workspace/xcel-tech-neighbourhood-internet
npm ci                 # or: npm install
npm run typecheck      # tsc --noEmit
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
# {"status":"ok","service":"Xcel Tech Neighbourhood Internet", ..., "dataModel":{"version":"1.1","moduleGroups":10,"tableCount":20,...}}
```

## Database (draft)

The migrations are plain SQL, applied in filename order. Each file runs in its own transaction.

| File | Module and tables |
|---|---|
| `0001_foundation.sql` | Helpers: `set_updated_at()`, `forbid_mutation()` (append-only guard) |
| `0002_customers.sql` | `customers`, `phone_verifications` |
| `0003_devices.sql` | `registered_devices` (max 2 active), `device_events` |
| `0004_packages.sql` | `packages` (prices in data), `package_rules` |
| `0005_payments.sql` | `payment_transactions` (unique reference, verified-amount check, settled rows immutable), `payment_webhooks` (single credit per idempotency key) |
| `0006_entitlements.sql` | `entitlements` (paid xor trial), `entitlement_ledger` (append-only, one credit per payment) |
| `0007_trials.sql` | `trial_cycles` (first trial once; later trial only after an exhausted paid entitlement), `trial_history` |
| `0008_radius.sql` | `radius_users`, `radius_sessions` |
| `0009_network_monitoring.sql` | `access_points`, `network_events`, `usage_records`, `service_health` |
| `0010_admin_audit.sql` | `admin_users`, `audit_logs` |

Validate the SQL without a database server. This uses PGlite, which is PostgreSQL compiled to WASM, runs in memory, and persists nothing:

```bash
npm run db:validate
```

Apply to a local PostgreSQL (13 or later) on a development machine. **Never apply to a production or shared database.**

```bash
createdb xcel_dev
for f in db/migrations/*.sql db/seeds/*.sql; do psql -v ON_ERROR_STOP=1 -d xcel_dev -f "$f"; done
```

Reset: `dropdb xcel_dev && createdb xcel_dev`, then apply again. Proper migration tooling, schema tests and the seed/reset docs come in P2-DEV-02.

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
