# Xcel Tech Neighbourhood Internet

Xcel Tech Neighbourhood Internet is a self-hosted neighbourhood Wi-Fi hotspot platform under the **Xcel Tech** brand, operated by **Excel Palace Global Concept**.

This repository is in local development. It contains:

- the written architecture (P2-DEV-01)
- the **Version 1.1 PostgreSQL schema (20 tables), typed database / ledger / trial-state contract and its test suite (P2-DEV-02)**
- **the customer portal at `/portal` (P2-DEV-03): Xcel Tech branded, mobile-first registration with phone OTP through a development stub, a two-device limit with logged third-device rejection, and the trial-eligibility display**
- a hardware discovery checklist
- **the customer dashboard at `/dashboard` and the package catalogue at `/packages` (P2-DEV-04): the same Xcel Tech customer shell as `/portal`, backed by the database read models, with a LOCAL DEVELOPMENT FIXTURE VIEWER for a trial-exhausted and a paid fixture account, every tariff badged `ILLUSTRATIVE FIXTURE — NOT LIVE`, and checkout closed**
- **the billing and trial entitlement engine in `src/engine/` (P2-DEV-05): deterministic integer accounting of time, decimal data and combined packages; connected time counted once per account across two devices; stacked packages, validity expiry, refunds and WAN / session interruptions; the full trial lifecycle. Library + tests + walkthrough only: it is not wired to RADIUS, Omada or a payment provider**
- **the payment management service in `src/payments/` (P2-DEV-06): provider-independent, TEST MODE only (zero-network local test double by default, Paystack Test Mode adapter for `sk_test_` keys; any live key fails closed with `live_payments_closed`). Server-priced initialisation from the package row, HMAC-SHA512 webhook signature check, independent server-side verification of status / reference / currency / exact amount, exactly-once crediting through the P2-DEV-02 ledger, a read-only browser callback, and a logged no-op `authoriseAccess` hook for P2-DEV-08**
- **the private administrator console at `/admin` and `/api/admin/*` (P2-DEV-07): scrypt-hashed admin accounts, an isolated signed `xt_admin_session` cookie (HttpOnly, SameSite=Strict), every admin route guarded and audited, an MFA hook (method still an open decision), and overview / customers / packages / payments / bandwidth / reports / audit tabs computed only from recorded rows. Customer disconnect is a logged stub; bandwidth settings are persisted config only (no Omada / RADIUS push); revenue is test / fixture payments only**
- **the FreeRADIUS lab and RADIUS session worker in `src/radius/` + `infra/freeradius/` (P2-DEV-08), LOOPBACK ONLY: a real RFC 2865 / 2866 / 5176 packet codec, an authorizer that decides Access-Accept / Reject strictly from recorded DB entitlements (Session-Timeout, Acct-Interim-Interval, decimal D8 octet caps with gigawords), an accounting worker that feeds the P2-DEV-05 engine and sends RFC 5176 Disconnect-Requests when an allowance runs out, lab implementations of the P2-DEV-06 `authoriseAccess` (CoA) and P2-DEV-07 `disconnectCustomer` hooks, an internal `rlm_rest` bridge (`/api/internal/radius/*`, token-guarded), and FreeRADIUS 3.2 lab config. Off by default (`RADIUS_MODE` unset = zero network); no live NAS, Omada Controller or guest SSID is touched**
- a local Next.js + TypeScript app with a Node.js health API (`/` is still a labelled placeholder)

> **Private local development only.** Nothing here is deployed or published. **No SMS is ever sent:** the only OTP provider is a local development stub that shows its code on screen. The app takes no real payments (the P2-DEV-06 payment layer is test mode only and every seeded package is refused as `package_not_sellable`) and controls no network access (registering a device does not switch on internet or start the trial clock; the P2-DEV-08 RADIUS lab is loopback-only and off by default). Portal text marked **[Draft placeholder copy]** waits for Bola's sign-off. Package data is labelled **ILLUSTRATIVE FIXTURES ONLY**: these are not approved tariffs, carry no prices and cannot be bought (checkout is disabled; `POST /api/packages/checkout` always answers 403 `live_payments_closed`). Nothing has been installed on the Dell OptiPlex 3050.

## Contents

| Path | What it is |
|---|---|
| `docs/ARCHITECTURE.md` | Architecture for sign-off: customer journey, requirements, data model, trial state machine, payments, Omada/FreeRADIUS split, Proxmox layout, VLANs, gates, env vars, open decisions |
| `docs/SCHEMA-P2-DEV-02.md` | **Schema reference**: every column of all 20 tables, constraints and triggers, the trial-state contract, and the D1–D8 defaults used |
| `docs/VERIFICATION-P2-DEV-02.md` | P2-DEV-02 verification output |
| `docs/PORTAL-P2-DEV-03.md` | **Portal reference**: flow, API routes, OTP interface and stub, phone/MAC rules, two-device limit, D5 replacement hook, defaults to confirm, screenshot steps |
| `docs/VERIFICATION-P2-DEV-03.md` | P2-DEV-03 verification output |
| `docs/VERIFICATION-P2-DEV-04.md` | **Dashboard and catalogue reference + P2-DEV-04 verification output**: routes, fixture accounts, price-source rule, placeholders, screenshot URLs |
| `src/engine/` | **P2-DEV-05 billing and trial entitlement engine**: `units.ts` (decimal units, safe-integer guards), `options.ts` (server clock, clock-skew and open-outage tolerances), `intervals.ts` (interval union), `allocation.ts` (grant order + spill), `lifecycle.ts` (7-phase state machine + edges), `engine.ts` (transactional session start, accounting ticks, interruptions, validity sweep, balance read model) |
| `docs/VERIFICATION-P2-DEV-05.md` | **Engine reference + P2-DEV-05 verification**: design, rules, acceptance-table traceability to test names, command output |
| `src/admin/`, `src/app/admin/`, `src/app/api/admin/` | **P2-DEV-07 private admin console**: auth (`password.ts`, `session.ts`, `auth.ts`, `mfa-hook.ts`), figures and reports (`figures.ts`), customer / package / payment / bandwidth controls, the disconnect stub (`disconnect-hook.ts`), local console fixtures (`dev-seed.ts`) |
| `docs/VERIFICATION-P2-DEV-07.md` | **Admin console reference + P2-DEV-07 verification**: auth design, network-isolation requirement, env vars, API, decisions for Quadri, screenshot steps |
| `scripts/walkthrough-p2-dev-05.ts` | `npm run walkthrough:p2dev05`: trial -> payments -> two devices -> WAN outage -> combined limit -> later trial -> stacking (D4) -> kept trial (D6) -> expiry / refund (D7) -> SWE review fixes |
| `src/radius/`, `infra/freeradius/`, `src/app/api/internal/radius/` | **P2-DEV-08 RADIUS lab** (server only, loopback only): `packet.ts` (RFC 2865/2866/5176/3579 codec + VSAs), `config.ts` (`RADIUS_MODE`, loopback guard), `authorizer.ts`, `limits.ts`, `accounting.ts` (session worker), `coa.ts` (Disconnect / CoA client + mock NAS), `dynauth.ts` (recorded trail), `hooks.ts` (lab hooks + factories), `lab-server.ts`, `bridge.ts` (rlm_rest), FreeRADIUS `clients.conf.example`, `mods-available/rest.example`, `sites-available/xcel-lab`, `radiusd.lab.conf` |
| `docs/VERIFICATION-P2-DEV-08.md`, `docs/OMADA-RADIUS-INTEGRATION.md` | **RADIUS lab verification** (row -> test map, command output, real FreeRADIUS proof) and the **intended Omada external-portal integration** with the limitations that still need real firmware (P2-DEV-14) |
| `src/payments/` | **P2-DEV-06 payment layer** (server only): `config.ts` (env, live-key refusal), `provider.ts` (interface), `local-test-double.ts`, `paystack-test.ts`, `signature.ts` (HMAC-SHA512), `access-hook.ts` (no-op `authoriseAccess` for P2-DEV-08), `service.ts` (`PaymentService`), `handlers.ts` + `context.ts` (HTTP) |
| `src/app/api/payments/` | `POST initialize`, `POST webhook`, `GET callback` (read-only), `GET [reference]` (owner status) |
| `docs/VERIFICATION-P2-DEV-06.md` | **Payment reference + P2-DEV-06 verification**: env vars, architecture, safety invariants, access hook, test traceability, command output, decisions for Quadri |
| `scripts/walkthrough-p2-dev-06.ts` | `npm run walkthrough:p2dev06`: initialize -> redirect stays pending -> invalid signatures -> amount / currency mismatch -> failed -> valid webhook credits once -> duplicates -> no trial -> hook logged -> live keys refused |
| `src/customer/` | P2-DEV-04 dashboard and package catalogue read models, HTTP handlers, illustrative fixture accounts, dev-fixture gate, formatting (WAT, decimal MB/GB) |
| `src/app/(customer)/` | Shared Xcel Tech customer shell (`layout.tsx`, `customer-nav.tsx`, `portal.css`) and the `/portal`, `/dashboard`, `/packages` pages |
| `src/app/api/dashboard/`, `src/app/api/packages/` | `GET /api/dashboard`, `GET /api/packages`, `POST /api/packages/checkout` (always 403) |
| `scripts/walkthrough-p2-dev-04.ts` | `npm run walkthrough:p2dev04`: catalogue -> closed checkout -> trial-exhausted fixture -> paid fixture -> signed-in customer -> brand kit |
| `src/otp/` | Provider-independent OTP interface, `DevStubOtpProvider`, DB-backed hashed OTP issue / verify |
| `src/portal/` | Portal HTTP handlers, phone / MAC normalisation, session cookie, trial-eligibility read model, D5 replacement hook (not activated), server DB singleton |
| `src/app/(customer)/portal/`, `src/app/api/portal/` | `/portal` page (client) and route handlers `register`, `verify-otp`, `status`, `devices`, `session` |
| `public/brand/xceltech/` | Unchanged copies of Tola's kit files used by the portal (logo SVGs, fonts + OFL, favicons) with `SHA256SUMS` |
| `scripts/walkthrough-p2-dev-03.ts` | `npm run walkthrough:p2dev03`: scripted register -> verify -> device 1 -> device 2 -> reject device 3 |
| `docs/HARDWARE-DISCOVERY-CHECKLIST.md` | Read-only discovery commands (from the share, plus labelled extras) and a blank capture table |
| `db/migrations/0001…0010_*.sql` | PostgreSQL migrations for the Version 1.1 modules (20 tables) |
| `db/seeds/001_illustrative_fixtures.sql` | Illustrative fixture packages, not sellable and unpriced, plus the existing EAP110 Outdoor record |
| `src/db/` | Typed contract: row types, SQL executor (PGlite / PostgreSQL), migration runner, devices, payments, entitlements, trial state |
| `tests/` | `npm test` suite (Node's built-in test runner, fresh in-memory PostgreSQL per file) |
| `scripts/db.ts` | `db:migrate`, `db:seed`, `db:reset`, `db:status` |
| `scripts/validate-sql.ts` | `db:validate`: raw-SQL invariant checks on a throwaway in-memory database |
| `scripts/smoke.sh` | Starts the built app, checks HTTP 200 on every route, checks the rendered fixture / closed-payment labels, checks the payment routes refuse unauthenticated / unsigned calls and `.next/static` has no secrets, runs both walkthroughs over real HTTP, then stops it |
| `src/app/(placeholder)/` | Placeholder screens (`/`, `/admin`) with neutral developer chrome |
| `.env.example` | Environment variable **names only** |

## Setup

Requirements: Node.js 22.18 or later (TypeScript scripts and tests run with Node's built-in type stripping; tested with v24.22.1) and npm. No database server, keys or network services are needed.

```bash
cd /workspace/xcel-tech-neighbourhood-internet
npm ci                 # or: npm install
npm run typecheck      # tsc --noEmit
npm test               # schema, contract, portal, dashboard and catalogue tests (in-memory PostgreSQL)
npm run db:validate    # raw-SQL invariant checks
npm run walkthrough:p2dev03   # scripted portal walkthrough on a fresh in-memory database
npm run walkthrough:p2dev04   # scripted dashboard + catalogue walkthrough on a fresh in-memory database
npm run walkthrough:p2dev05   # scripted entitlement-engine walkthrough on a fresh in-memory database (ends ALL CHECKS PASSED)
npm run build          # next build
npm run start          # http://localhost:3000  (Ctrl+C to stop)
# or, for development with reload:
npm run dev            # http://localhost:3000
```

Automated check (build first). This starts the server on a throwaway database, checks every route returns HTTP 200, checks the rendered `/dashboard` and `/packages` HTML for the fixture and closed-payment labels, runs both walkthroughs over HTTP, and stops the server again:

```bash
npm run build && npm run smoke
```

Health endpoint:

```bash
curl -s http://localhost:3000/api/health
# {"status":"ok","service":"Xcel Tech Neighbourhood Internet", ..., "job":"P2-DEV-08", "dataModel":{"version":"1.1","moduleGroups":10,"tableCount":20,...}}
```

## E-mail accounts and bank-transfer payments (current)

These replace phone + OTP sign-up and hold payments open until Paystack approves the account.

- **Accounts.** Customers sign up on `/portal` with an **e-mail address and a password** (8+ characters; phone number optional, for contact only). Passwords are scrypt-hashed like admin passwords. Five wrong passwords for one e-mail within 15 minutes lock sign-in for that e-mail (429). Forgotten password: an admin opens the customer in **/admin → Customers** and clicks **Reset password**, which shows a one-time temporary password to pass on (no e-mail is sent). Customers change their password with `POST /api/portal/password`. The old phone + OTP routes answer `410 phone_otp_disabled` unless `PHONE_OTP_ENABLED=1`. Migration `0011_email_auth_bank_transfer.sql` makes `customers.phone_e164` optional and adds `email`, `password_hash`, `password_set_at` and the generated `identity_verified_at`; existing phone accounts keep working.
- **Prices.** Only the **owner** admin account can approve a package and put it on sale: **/admin → Packages**, set a price, choose *Approved* and *On sale: Yes*. Other admins can still create and price drafts. Real customers (production, `DEV_FIXTURE_VIEWER` unset) see only packages that are on sale.
- **Bank transfer.** Set `BANK_TRANSFER_BANK_NAME`, `BANK_TRANSFER_ACCOUNT_NUMBER` and `BANK_TRANSFER_ACCOUNT_NAME` (optionally `BANK_TRANSFER_INSTRUCTIONS`). On `/packages` a signed-in customer clicks **Pay by bank transfer** and gets the bank details, the exact amount (from the package row) and a reference like `XT-7KQ4MZ` to put in the narration. At most 3 transfers can wait at once per customer.
- **Confirming.** **/admin → Payments → Bank transfers waiting for you.** Check your bank app, then **Confirm** (type the amount you received; it must equal the price) or **Reject** (the customer sees your reason). Confirming credits the package through the same ledger path as a verified Paystack payment and calls the access hook (RADIUS CoA once wired). Decisions are final and audited. The database refuses to mark a transfer successful without a confirmation row. A mistaken confirmation is undone with **Record reversal**, which revokes what is left of the package; refund the money yourself.
- **API.** `POST /api/portal/signup`, `POST /api/portal/login`, `POST /api/portal/password`, `GET|POST /api/payments/bank-transfer`, `POST /api/admin/payments/:id/confirm-transfer`, `POST /api/admin/payments/:id/reject-transfer`, `POST /api/admin/customers/:id/reset-password`.
- **Tests.** `tests/email-auth-bank-transfer.test.ts`.

- **One device, one account (0012).** A device's MAC address belongs for good to the **first** account that registers it. No other account can ever add it, even after it is removed (the owner can remove and re-add it). Another account trying gets `409 mac_bound_to_other_account` without being told whose it is, and the attempt is listed in **/admin → Customers → Device ownership**. For a phone that was sold or given away: remove it from the old customer, then **Release MAC** there (audited); the next account to register it owns it. The database enforces this too (`device_mac_bindings`).

> **Trial abuse.** E-mail addresses are free, but a new account cannot reuse a device that another account has already registered, so it cannot take a second free trial on that device. Phones use private (randomised) Wi-Fi MAC addresses: the address is fixed per network unless the user resets it or turns on rotating addresses, so a determined person can still show up with a "new" device. Watch the attempts list.

## Going live on Omada (external portal + RADIUS)

`RADIUS_MODE=omada_live` + `OMADA_PORTAL_AUTH_URL` connect the app to the real Omada controller: guests on the hotspot SSID are redirected to `/portal`, sign in, tap **Connect to the internet**, and the app registers that phone and hands the controller a one-time login that FreeRADIUS checks with the app (token + device MAC + balance). Customers can remove one of their own devices on `/portal` to make room for a new one. Full setup (FreeRADIUS installer, Omada settings, DNS / Caddy, first test): **[`docs/OMADA-LIVE-SETUP.md`](docs/OMADA-LIVE-SETUP.md)**. Tests: `tests/omada-live.test.ts`.

## Running on your server behind Caddy

1. Install Node 22.18+, clone to `/opt/xcel/app`, then `npm ci && npm run build` (see Setup).
2. Put settings in `/etc/xcel/xcel.env` (mode 640, owner root:xcel): `NODE_ENV=production`, `DATABASE_URL` (or nothing for PGlite), `CUSTOMER_SESSION_SECRET` and `ADMIN_SESSION_SECRET` (two different `openssl rand -hex 32` values), `ADMIN_BOOTSTRAP_EMAIL` / `ADMIN_BOOTSTRAP_PASSWORD` (12+ characters; this becomes the **owner**), and the three `BANK_TRANSFER_*` values. Behind Caddy with HTTPS, leave the `*_INSECURE_COOKIES`, `OTP_DEV_STUB_EXPOSE_CODE`, `DEV_FIXTURE_VIEWER` and `ADMIN_LOCAL_DEV_SEED` lines out.
3. `set -a; . /etc/xcel/xcel.env; set +a; npm run db:migrate` (as the `xcel` user, app stopped).
4. systemd unit with `EnvironmentFile=/etc/xcel/xcel.env` and `ExecStart=/usr/bin/npx next start -p 3000 -H 127.0.0.1` so only Caddy can reach the app.
5. Caddy: copy the two sites from `infra/caddy/Caddyfile.example`. The customer site never serves `/admin`, `/api/admin` or `/api/internal`; the admin site only answers your LAN.

The Omada external portal + RADIUS hookup is the next step (`docs/OMADA-RADIUS-INTEGRATION.md`); `RADIUS_MODE` stays unset until then, so confirming a transfer records the credit but does not yet switch anyone's Wi-Fi on.

## Customer portal (P2-DEV-03)

Full reference: **[`docs/PORTAL-P2-DEV-03.md`](docs/PORTAL-P2-DEV-03.md)**.

```bash
npm run dev            # then open http://localhost:3000/portal (narrow viewport, e.g. 390x844)
```

1. Enter a mobile number (Nigerian `0803 123 4567` / `+234…`, or another `+` E.164 number). Use a fictional test number such as `0800 000 0001`.
2. **DEV STUB OTP:** no SMS is sent. The 6-digit code is shown on screen in a dark "DEV STUB" box and printed in the server log (`[otp:dev_stub] NO SMS SENT…`).
3. After verification the account is created (or signed in, if that number already has one) and the first 60-minute trial eligibility is shown. The trial does not start and no internet is switched on.
4. Add device 1 and device 2 (a random test MAC is pre-filled). The third device is refused with **"Maximum 2 devices reached"** (HTTP 409) and logged in `device_events` as `third_device_rejected`.

State persists across requests and restarts in `.data/pglite` (or `DATABASE_URL`). PGlite is single-process: **stop the dev server before `npm run db:reset`**, and use `npm run db:reset` or `rm -rf .data` to start the walkthrough from an empty database. `Sign out (restart walkthrough)` on the page clears only the session cookie.

Under `npm run start` (NODE_ENV=production) the OTP stub is disabled unless `OTP_DEV_STUB_EXPOSE_CODE=1`, and `CUSTOMER_SESSION_SECRET` must be set. For a LOCAL production-mode run only:

```bash
OTP_DEV_STUB_EXPOSE_CODE=1 PORTAL_INSECURE_COOKIES=1 \
CUSTOMER_SESSION_SECRET="$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')" npm run start
```

## Customer dashboard and package catalogue (P2-DEV-04)

Full reference and verification: **[`docs/VERIFICATION-P2-DEV-04.md`](docs/VERIFICATION-P2-DEV-04.md)**.

```bash
npm run dev            # then open (narrow viewport, e.g. 390x844):
#   http://localhost:3000/dashboard?fixture=trial-exhausted   ILLUSTRATIVE FIXTURE DATA: trial used, 0 min / 0 MB
#   http://localhost:3000/dashboard?fixture=paid-active       ILLUSTRATIVE FIXTURE DATA: active fixture package
#   http://localhost:3000/packages                            illustrative catalogue, checkout closed
#   http://localhost:3000/dashboard                           your own account after verifying on /portal
```

- `/portal`, `/dashboard` and `/packages` share one Xcel Tech shell: Signet logo, kit fonts and palette, the local-development banner and the Account / Dashboard / Packages nav.
- The fixture viewer and the automatic seeding of the illustrative catalogue run under `npm run dev`. Under `npm run start` (NODE_ENV=production) they are off unless `DEV_FIXTURE_VIEWER=1` (local runs and smoke only). The two fixture accounts are fictional (`+234 000 999 000x`, which the portal refuses as a login number) and are built idempotently through the real P2-DEV-02 contract on first view.
- Every tariff carries a price-source badge: `ILLUSTRATIVE FIXTURE — NOT LIVE` (all seeded rows), `DRAFT — NOT APPROVED`, or `APPROVED` (only `approval_status = 'approved'`, sellable and priced). No price is approved (D9), so no naira amount is shown.
- Network status, support contact and terms are **DRAFT PLACEHOLDER COPY** sections until Bola's copy and Quadri's details are signed off.

## Billing and trial entitlement engine (P2-DEV-05)

`src/engine/` is the deterministic engine behind the trial and payment rules. It is a library with tests and a walkthrough. Nothing calls it from a live network yet: FreeRADIUS accounting and Disconnect/CoA are P2-DEV-08, and Paystack test mode is P2-DEV-06.

- **State machine.** `deriveLifecyclePhase` names seven phases: `new_customer`, `trial_active`, `trial_exhausted`, `paid_active`, `post_paid_trial_eligible`, `post_paid_trial_active` and `post_paid_trial_exhausted`. Each phase maps onto the persisted `customers.trial_status`, whose CHECK constraint is unchanged. Every engine mutation checks its move against `LIFECYCLE_EDGES` and against the P2-DEV-02 `TRIAL_EDGES`.
- **Accounting.** `startDeviceSession` starts a session, and `recordAccountingTick` handles Interim and Stop records with the NAS's cumulative octets. A device interval is charged only for the seconds that no other accounted interval of the same account already covers and that fall outside any recorded service-interrupting WAN window, so time counts once per account while at least one device is connected. Data is the octet delta, summed across both devices in decimal bytes (1 GB = 1,000,000,000 bytes). A repeated or stale tick has no effect. A Stop that is older than the last interim update closes the session at that last update. A timestamp later than server time plus `maxClockSkewSeconds` (300 s by default) is rejected and recorded in `audit_logs`.
- **Grants.** Paid grants are used first, earliest validity first, then the trial (D4, D6). Within a tick, usage is spread evenly over time. When a grant runs out partway through a tick, it takes its share of both time and data up to that point, and everything after that point moves to the next grant. A tick that crosses a grant's `valid_until` is split there, so no second after expiry is charged to the expired grant. A combined grant ends on whichever limit it reaches first. A later trial is issued only when the last paid grant runs out through usage. That decision is made before any kept trial is charged, so one long tick and several short ticks give the same result. `evaluateExpiries(now)` ends grants whose validity has passed, and refunds revoke what is left; neither ever issues a trial (D7).
- **Options.** `src/engine/options.ts` holds the server clock and the tolerances. Every entry point also takes per-call options, and `configureEngine` changes the defaults for synthetic test timelines. Real calls use the wall clock.
- **Interruptions.** `recordSessionInterruption` closes a session at its last accounted point, and the engine then ignores late packets for that session. `recordWanInterruption` and `recordWanRestored` record outage windows in `network_events`. A window with no recorded restore stops excluding time after `maxOpenInterruptionSeconds` (1 h by default). Neither step needs a schema change: the 20 tables and 10 migrations are untouched.

Full rules, design notes and the acceptance traceability table are in `docs/VERIFICATION-P2-DEV-05.md`.

## Payment management service (P2-DEV-06)

`src/payments/` is the provider-independent payment layer. It is **test mode only**: the live-payments gate is closed and no live key is accepted anywhere.

- **Providers.** With no key configured the server uses `LocalTestDoublePaymentProvider` (zero network calls). With `PAYMENT_PROVIDER=paystack_test` (or a blank provider and an `sk_test_` key) it uses `PaystackTestModeProvider` against `https://api.paystack.co`. Any `sk_live_` / `pk_live_` value, a non-`sk_test_` secret, or any other provider name fails closed with `live_payments_closed`.
- **Initialise.** `POST /api/payments/initialize` (signed-in customer, body `{ "packageId": ... }` only). Amount and currency come from the `packages` row; a body carrying `amount` / `currency` / `price` is refused (400 `caller_amount_rejected`). Only approved, sellable, priced NGN packages can be paid for, so every seeded illustrative package is refused (403 `package_not_sellable`) until Quadri sets prices (D9).
- **Webhook.** `POST /api/payments/webhook` checks `x-paystack-signature` (HMAC-SHA512 of the exact raw body, constant-time) before parsing anything, then asks the provider directly (`verifyTransaction`) and credits only when status, reference, currency and exact amount all match the payment row. Crediting happens in one transaction, exactly once (duplicates are idempotent), and never issues a trial. Then the `authoriseAccess` hook runs; in this build it only writes an `access.authorise_hook_noop` audit row.
- **Callback.** `GET /api/payments/callback` (browser return) and `GET /api/payments/[reference]` are read-only: they never settle, credit or authorise access.
- `/packages` is unchanged: checkout stays closed and `POST /api/packages/checkout` still answers 403 `live_payments_closed`.

Env vars, architecture, invariants and verification are in `docs/VERIFICATION-P2-DEV-06.md`. Walkthrough: `npm run walkthrough:p2dev06`.

## Private admin console (P2-DEV-07)

`/admin` is the operator console. **It is private and local only: `/admin` and `/api/admin/*` must never be reachable from the guest Wi-Fi network or the public portal hostname** (see the network-isolation section of `docs/VERIFICATION-P2-DEV-07.md`).

- **Sign-in.** Admin accounts live in `admin_users` with an scrypt hash (`N=16384, r=8, p=1`, random salt). The first owner account is created once from `ADMIN_BOOTSTRAP_EMAIL` / `ADMIN_BOOTSTRAP_PASSWORD` (12+ characters, set in `.env.local`; never committed). Sessions use their own cookie `xt_admin_session` (8 h, HttpOnly, SameSite=Strict, Secure under production) signed with `ADMIN_SESSION_SECRET`, which must differ from `CUSTOMER_SESSION_SECRET`. A customer portal cookie never opens an admin route. Five failed sign-ins for one account within 15 minutes lock that account's sign-in (429) for the rest of the window. Login, logout, failed login and lockout are all written to `audit_logs`. MFA is a hook only: the method (TOTP or WebAuthn) is an open decision for Quadri.
- **Tabs.** Overview (today's WAT revenue labelled `TEST / FIXTURE PAYMENTS ONLY — LIVE PAYMENTS CLOSED`, customers, devices, data and time consumed, open payment flags), Customers (inspect, suspend / unsuspend, remove a device, disconnect **stub**), Packages (create / edit drafts; admins cannot approve tariffs or make anything sellable until Quadri sets prices, D9), Payments (reconcile flagged rows without editing them; test-mode reversals as new ledger rows, no provider refund), Bandwidth (`PERSISTED CONFIG ONLY — NO LIVE OMADA / RADIUS PUSH`), Reports (usage by date range), Audit log.
- **Every figure is computed from recorded rows.** No totals are invented. Every mutation needs a reason and writes an audit row.
- **Local fixtures.** Under `npm run dev` (or `ADMIN_LOCAL_DEV_SEED=1`), the first authenticated visit seeds fictional fixture customers, one open fixture session and one flagged test payment so the console has something to show.

```bash
# .env.local (local only):  ADMIN_BOOTSTRAP_EMAIL=you@example.local  ADMIN_BOOTSTRAP_PASSWORD=<12+ chars>
npm run dev            # then open http://localhost:3000/admin
npm run walkthrough:p2dev07
```

## FreeRADIUS lab and session worker (P2-DEV-08)

Loopback only, off by default. With `RADIUS_MODE` unset nothing opens a socket: the P2-DEV-06 / P2-DEV-07 hooks stay logged no-ops and `/api/internal/radius/*` answers 503. `RADIUS_MODE=lab_udp` enables the lab hooks (RFC 5176 Disconnect-Request / CoA-Request to a **loopback** NAS only; any non-loopback target is refused).

```bash
npm run walkthrough:p2dev08     # loopback UDP: authorise -> Start/Interim/Stop -> exhaustion Disconnect -> refusal -> payment CoA -> admin disconnect -> clock skew
npm run lab:freeradius:p2dev08  # optional: real FreeRADIUS 3.2 (-X, unprivileged, temp raddb) + radclient against the rlm_rest bridge; SKIPs if not installed
```

Design, env vars and verification: `docs/VERIFICATION-P2-DEV-08.md`. Omada plan and unproven firmware behaviour: `docs/OMADA-RADIUS-INTEGRATION.md`.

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
npm test               # 150 tests (28 P2-DEV-02 + 26 P2-DEV-03 + 20 P2-DEV-04 + 52 P2-DEV-05 + 24 P2-DEV-06); fresh in-memory databases
npm run db:validate    # schema-level checks with raw SQL (bypassing the TypeScript contract)
```

The suite covers: clean migrations (all 20 tables); fixture labelling; duplicate payment reference rejected; unverified payments cannot credit; duplicate webhooks cannot double-credit; settled payments append-only and reversals as new rows; transactional rollback of crediting; every trial state represented and transitioned deterministically; payments never issue a trial (a later trial only after a paid allowance is exhausted); third device rejected; and the node-postgres (`DATABASE_URL`) path over the PostgreSQL wire protocol. P2-DEV-03 adds: phone and MAC normalisation; OTP provider selection (only the dev stub, refused under production without opt-in); hashed OTP storage, expiry, attempt lock-out, resend cooldown; the portal HTTP walkthrough (register -> verify -> device 1 -> device 2 -> device 3 rejected with 409 and a `device_events` row -> trial eligibility); one verified number per account; session cookie tamper checks; the unactivated D5 hook; and byte-identical brand assets. `fetch` is trapped during portal tests so any network call fails the suite. P2-DEV-04 adds: the trial-exhausted fixture dashboard (0 min, 0 MB, no package, 2 / 2 devices, fixture history, three draft placeholders); the paid fixture dashboard (225 min, 1.25 GB, future WAT expiry, test-stub payment shown without an amount); idempotent fixture re-seeding; the signed-in customer's own dashboard; viewer gating under production; the catalogue (six non-sellable fixtures, every one badged and unpriced, ₦100 / ₦300 / ₦500 examples never shown as offers, empty-catalogue seeding only in local dev); checkout refused with no rows written; and the brand kit hashes. P2-DEV-05 adds `tests/entitlement-engine-p2-dev-05.test.ts`: every row of the spec's acceptance table that needs no live radio (A01–A14), two-device time de-duplication (exact, partial, staggered, out-of-order, concurrent), aggregated decimal data, idempotent / stale / concurrent accounting ticks, time-only, data-only and combined (both orders) exhaustion, validity expiry and refunds without a trial (D7), stacking with spill (D4), kept trials (D6), WAN outage windows and abrupt interruptions, plus the pure interval, allocation (10,000 seeded cases) and lifecycle functions, and the SWE review regressions (`E-SWE1`–`E-SWE5`). P2-DEV-06 adds `tests/payments-p2-dev-06.test.ts` (fetch trapped; Paystack adapter driven by a mock fetch): live-key refusal in config, adapter and webhook secret; the happy path with exactly-once credit, no trial and the audited no-op access hook; failed and abandoned payments; replayed and concurrent duplicate webhooks; missing / malformed / wrong-secret / tampered signatures; amount (low, high), currency and reference mismatches; redirect without verification; non-sellable, draft and non-NGN packages and caller-supplied amounts refused; the HTTP handlers; the Paystack test-mode adapter (Bearer `sk_test_`, initialize payload, verify endpoint, status mapping, live-domain refusal); and no secrets in client code or `.next/static`.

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

`.env.example` lists the names. **Every value is blank and is pending Quadri's account or spend approval.** `npm run dev` needs none of them. Copy the file to `.env.local` for local work; `.gitignore` excludes every `.env*` file except `.env.example`.

| Group | Variables |
|---|---|
| Database | `DATABASE_URL`, `PGLITE_DATA_DIR` |
| Payments (Paystack test mode only; live keys refused) | `PAYMENT_PROVIDER` (blank / `local_test_double` / `paystack_test`), `PAYSTACK_SECRET_KEY` (`sk_test_` only), `PAYSTACK_PUBLIC_KEY` (`pk_test_` only), `PAYSTACK_WEBHOOK_SECRET` (blank = secret key), `PAYMENT_CALLBACK_BASE_URL`, `PAYSTACK_API_BASE_URL` (https only) — see `docs/VERIFICATION-P2-DEV-06.md` |
| OTP (provider TBD) | `OTP_PROVIDER` (blank = `dev_stub`, the only implementation), `OTP_DEV_STUB_EXPOSE_CODE` (local production-mode runs only), `OTP_PROVIDER_API_KEY`, `OTP_SENDER_ID` (unused until a provider is approved) |
| Domain | `PUBLIC_PORTAL_URL`, `ADMIN_PORTAL_URL` |
| RADIUS lab (P2-DEV-08, loopback only) | `RADIUS_MODE` (blank = `disabled_stub`; `lab_udp`), `RADIUS_SHARED_SECRET`, `RADIUS_COA_SECRET`, `RADIUS_COA_HOST`, `RADIUS_COA_PORT` (alias `RADIUS_DYNAUTH_PORT`), `RADIUS_ACCT_INTERIM_INTERVAL_SECONDS`, `RADIUS_BRIDGE_TOKEN`, `RADIUS_BIND_HOST`, `RADIUS_AUTH_PORT`, `RADIUS_ACCT_PORT`, `RADIUS_BRIDGE_URL` — see `docs/VERIFICATION-P2-DEV-08.md` |
| Omada Controller (unused until P2-DEV-14) | `OMADA_CONTROLLER_URL`, `OMADA_CONTROLLER_CLIENT_ID`, `OMADA_CONTROLLER_CLIENT_SECRET` |
| Jobs | `REDIS_URL` |
| Sessions | `ADMIN_SESSION_SECRET`, `CUSTOMER_SESSION_SECRET` (required under production, must differ; random per process in dev), `PORTAL_INSECURE_COOKIES` (plain-http LAN testing only) |
| Admin console (P2-DEV-07) | `ADMIN_BOOTSTRAP_EMAIL`, `ADMIN_BOOTSTRAP_PASSWORD`, `ADMIN_BOOTSTRAP_DISPLAY_NAME` (first owner account, created once), `ADMIN_LOCAL_DEV_SEED` (1 = console fixtures under NODE_ENV=production, local only), `ADMIN_INSECURE_COOKIES` (plain-http LAN testing only) |
| Local fixtures | `DEV_FIXTURE_VIEWER` (1 = dashboard fixture viewer + illustrative catalogue auto-seed under NODE_ENV=production; local runs only) |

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
- Use Tola's Xcel Tech kit files unchanged (`public/brand/xceltech/`, checked by `SHA256SUMS` and `npm test`). Do not redraw, recolour or re-letter the logo.
- Do not add a real SMS provider, or send SMS, without Quadri's spend approval. No device-replacement policy (D5) until Quadri approves one.
